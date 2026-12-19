import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredential } from "../src/oauth/store";
import type { OcxConfig } from "../src/types";
import {
  clearAccountQuotaCache,
  clearProviderQuotaCache,
  fetchProviderAccountQuotas,
  fetchProviderQuotaReports,
  supportsPerAccountQuota,
} from "../src/providers/quota";

const originalFetch = globalThis.fetch;
const previousOpencodexHome = process.env.OPENCODEX_HOME;
let opencodexHome: string;

const FIRST = { accountId: "acct-first", email: "first@example.com" };
const SECOND = { accountId: "acct-second", email: "second@example.com" };

/** Two logged-in Claude accounts, each with its own (non-expired) bearer token. */
async function seedTwoAccounts(): Promise<void> {
  const expires = Date.now() + 60 * 60_000;
  await saveCredential("anthropic", {
    access: "token-first",
    refresh: "refresh-first",
    expires,
    ...FIRST,
  });
  await saveCredential("anthropic", {
    access: "token-second",
    refresh: "refresh-second",
    expires,
    ...SECOND,
  });
}

function usageBody(fiveHour: number, sevenDay: number): string {
  return JSON.stringify({
    five_hour: { utilization: fiveHour, resets_at: "2026-07-05T12:00:00Z" },
    seven_day: { utilization: sevenDay, resets_at: "2026-07-08T12:00:00Z" },
  });
}

beforeEach(() => {
  opencodexHome = mkdtempSync(join(tmpdir(), "ocx-account-quota-"));
  process.env.OPENCODEX_HOME = opencodexHome;
  clearAccountQuotaCache();
  clearProviderQuotaCache();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
  rmSync(opencodexHome, { recursive: true, force: true });
  clearAccountQuotaCache();
  clearProviderQuotaCache();
});

describe("fetchProviderAccountQuotas", () => {
  test("reports each account's own rate limits, keyed by the account's bearer token", async () => {
    await seedTwoAccounts();
    const seenTokens: string[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      expect(String(input)).toBe("https://api.anthropic.com/api/oauth/usage");
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      seenTokens.push(auth);
      // Distinct upstream numbers per credential — the whole point of a per-account probe.
      const body = auth.endsWith("token-first")
        ? usageBody(70, 15)
        : usageBody(3, 21);
      return new Response(body, { status: 200 });
    }) as typeof fetch;

    const rows = await fetchProviderAccountQuotas("anthropic");
    const byId = Object.fromEntries(rows.map((row) => [row.accountId, row]));
    const ids = Object.keys(byId);
    expect(ids.length).toBe(2);

    const values = rows
      .map((row) => `${row.quota?.fiveHourPercent}/${row.quota?.weeklyPercent}`)
      .sort();
    expect(values).toEqual(["3/21", "70/15"]);
    expect(seenTokens.sort()).toEqual([
      "Bearer token-first",
      "Bearer token-second",
    ]);
    // The 5-hour window lands in the canonical fields, not in customWindows.
    for (const row of rows) expect(row.quota?.customWindows).toBeUndefined();
  });

  test("a cached row is reused instead of re-probing upstream", async () => {
    await seedTwoAccounts();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(usageBody(50, 10), { status: 200 });
    }) as typeof fetch;

    await fetchProviderAccountQuotas("anthropic");
    expect(calls).toBe(2);
    await fetchProviderAccountQuotas("anthropic");
    expect(calls).toBe(2);

    // A forced refresh bypasses the TTL.
    await fetchProviderAccountQuotas("anthropic", true);
    expect(calls).toBe(4);
  });

  test("a failing probe is flagged unavailable without dropping the other account", async () => {
    await seedTwoAccounts();
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      // Anthropic rate-limits this endpoint; one 429 must not blank the sibling account.
      if (auth.endsWith("token-first"))
        return new Response("rate limited", { status: 429 });
      return new Response(usageBody(3, 21), { status: 200 });
    }) as typeof fetch;

    const rows = await fetchProviderAccountQuotas("anthropic");
    const failed = rows.find((row) => row.quota === null);
    const ok = rows.find((row) => row.quota !== null);
    expect(failed?.unavailable).toBe(true);
    expect(ok?.quota?.fiveHourPercent).toBe(3);
  });

  test("success-then-fail preserves last-good quota and keeps unavailable", async () => {
    await seedTwoAccounts();
    let calls = 0;
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      calls += 1;
      if (calls <= 2) {
        const body = auth.endsWith("token-first")
          ? usageBody(70, 15)
          : usageBody(3, 21);
        return new Response(body, { status: 200 });
      }
      return new Response("rate limited", { status: 429 });
    }) as typeof fetch;

    const first = await fetchProviderAccountQuotas("anthropic");
    expect(first.every((row) => row.quota && !row.unavailable)).toBe(true);
    expect(calls).toBe(2);
    const firstByValues = Object.fromEntries(
      first.map((row) => [
        `${row.quota?.fiveHourPercent}/${row.quota?.weeklyPercent}`,
        row.accountId,
      ]),
    );

    const second = await fetchProviderAccountQuotas("anthropic", true);
    expect(calls).toBe(4);
    for (const row of second) {
      expect(row.unavailable).toBe(true);
      expect(row.quota).not.toBeNull();
    }
    const byId = Object.fromEntries(second.map((row) => [row.accountId, row]));
    expect(byId[firstByValues["70/15"]!]?.quota?.fiveHourPercent).toBe(70);
    expect(byId[firstByValues["3/21"]!]?.quota?.fiveHourPercent).toBe(3);
  });

  test("failed probes negative-cache for the account TTL instead of re-probing", async () => {
    await seedTwoAccounts();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("rate limited", { status: 429 });
    }) as typeof fetch;

    const first = await fetchProviderAccountQuotas("anthropic");
    expect(first.every((row) => row.unavailable && row.quota === null)).toBe(
      true,
    );
    expect(calls).toBe(2);

    const second = await fetchProviderAccountQuotas("anthropic");
    expect(second.every((row) => row.unavailable && row.quota === null)).toBe(
      true,
    );
    expect(calls).toBe(2);
  });

  test("expired background accounts skip CLI-adopting refresh for quota probes", async () => {
    const expires = Date.now() - 60_000;
    await saveCredential("anthropic", {
      access: "token-active",
      refresh: "refresh-active",
      expires: Date.now() + 60 * 60_000,
      accountId: "acct-active",
      email: "active@example.com",
    });
    await saveCredential("anthropic", {
      access: "token-bg",
      refresh: "refresh-bg",
      expires,
      accountId: "acct-bg",
      email: "bg@example.com",
      source: "local-cli",
    });
    const { getAccountSet, setActiveAccount } =
      await import("../src/oauth/store");
    const set = getAccountSet("anthropic");
    const active = set?.accounts.find(
      (a) => a.credential.email === "active@example.com",
    );
    const background = set?.accounts.find(
      (a) => a.credential.email === "bg@example.com",
    );
    expect(active && background).toBeTruthy();
    await setActiveAccount("anthropic", active!.id);

    let calls = 0;
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls += 1;
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      expect(auth).toBe("Bearer token-active");
      return new Response(usageBody(11, 22), { status: 200 });
    }) as typeof fetch;

    const rows = await fetchProviderAccountQuotas("anthropic");
    const byId = Object.fromEntries(rows.map((row) => [row.accountId, row]));
    expect(byId[active!.id]?.quota?.fiveHourPercent).toBe(11);
    expect(byId[active!.id]?.unavailable).toBeUndefined();
    expect(byId[background!.id]?.quota).toBeNull();
    expect(byId[background!.id]?.unavailable).toBe(true);
    // Only the active credential was probed; background expired slot failed closed.
    expect(calls).toBe(1);
    // Credential integrity: the expired local-cli background slot must not have
    // been overwritten with the active (or any other) disk/CLI identity.
    const after = getAccountSet("anthropic")?.accounts.find(
      (a) => a.id === background!.id,
    );
    expect(after?.credential.access).toBe("token-bg");
    expect(after?.credential.email).toBe("bg@example.com");
    expect(after?.credential.source).toBe("local-cli");
  });

  test("providers without a per-account usage API are skipped", async () => {
    expect(supportsPerAccountQuota("anthropic")).toBe(true);
    expect(supportsPerAccountQuota("google-antigravity")).toBe(true);
    expect(supportsPerAccountQuota("cursor")).toBe(true);
    expect(supportsPerAccountQuota("kiro")).toBe(false);
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    expect(await fetchProviderAccountQuotas("kiro")).toEqual([]);
    expect(called).toBe(false);
  });

  test("a provider with no logged-in accounts yields no rows and no upstream calls", async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    expect(await fetchProviderAccountQuotas("anthropic")).toEqual([]);
    expect(called).toBe(false);
  });

  test("provider-report probe seeds the active account cache for per-account reads", async () => {
    await seedTwoAccounts();
    const { getAccountSet, setActiveAccount } =
      await import("../src/oauth/store");
    const set = getAccountSet("anthropic");
    const first = set?.accounts.find(
      (a) => a.credential.email === "first@example.com",
    );
    expect(first).toBeTruthy();
    await setActiveAccount("anthropic", first!.id);
    let calls = 0;
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls += 1;
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const body = auth.endsWith("token-first")
        ? usageBody(70, 15)
        : usageBody(3, 21);
      return new Response(body, { status: 200 });
    }) as typeof fetch;

    const config: OcxConfig = {
      port: 1455,
      defaultProvider: "anthropic",
      providers: {
        anthropic: {
          adapter: "anthropic",
          authMode: "oauth",
          baseUrl: "https://api.anthropic.com/v1",
        },
      },
    };
    await fetchProviderQuotaReports(config, true);
    expect(calls).toBe(1);

    const rows = await fetchProviderAccountQuotas("anthropic");
    const byId = Object.fromEntries(rows.map((row) => [row.accountId, row]));
    // Active account reused the provider-report probe; only the sibling was hit again.
    expect(calls).toBe(2);
    expect(byId[first!.id]?.quota?.fiveHourPercent).toBe(70);
    const sibling = rows.find((row) => row.accountId !== first!.id);
    expect(sibling?.quota?.fiveHourPercent).toBe(3);
  });

  test("empty Anthropic usage payloads are treated as probe failures", async () => {
    await seedTwoAccounts();
    globalThis.fetch = (async () =>
      new Response("{}", { status: 200 })) as typeof fetch;
    const rows = await fetchProviderAccountQuotas("anthropic");
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.unavailable && row.quota === null)).toBe(
      true,
    );
  });

  test("expired ordinary OAuth background accounts still refresh for quota probes", async () => {
    const expires = Date.now() - 60_000;
    await saveCredential("anthropic", {
      access: "token-active",
      refresh: "refresh-active",
      expires: Date.now() + 60 * 60_000,
      accountId: "acct-active",
      email: "active@example.com",
      source: "oauth",
    });
    await saveCredential("anthropic", {
      access: "token-bg",
      refresh: "refresh-bg",
      expires,
      accountId: "acct-bg",
      email: "bg@example.com",
      source: "oauth",
    });
    const { getAccountSet, setActiveAccount } =
      await import("../src/oauth/store");
    const set = getAccountSet("anthropic");
    const active = set?.accounts.find(
      (a) => a.credential.email === "active@example.com",
    );
    const background = set?.accounts.find(
      (a) => a.credential.email === "bg@example.com",
    );
    expect(active && background).toBeTruthy();
    await setActiveAccount("anthropic", active!.id);

    let refreshCalls = 0;
    let usageForBg = 0;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.includes("/v1/oauth/token")) {
        refreshCalls += 1;
        return new Response(
          JSON.stringify({
            access_token: "token-bg-fresh",
            refresh_token: "refresh-bg",
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (auth.endsWith("token-bg-fresh")) {
        usageForBg += 1;
        return new Response(usageBody(44, 55), { status: 200 });
      }
      return new Response(usageBody(11, 22), { status: 200 });
    }) as typeof fetch;

    const rows = await fetchProviderAccountQuotas("anthropic");
    const byId = Object.fromEntries(rows.map((row) => [row.accountId, row]));
    expect(refreshCalls).toBeGreaterThanOrEqual(1);
    expect(usageForBg).toBe(1);
    expect(byId[background!.id]?.quota?.fiveHourPercent).toBe(44);
    expect(byId[background!.id]?.unavailable).toBeUndefined();
  });

  test("clearing account quota cache after failure allows a fresh probe", async () => {
    await seedTwoAccounts();
    globalThis.fetch = (async () =>
      new Response("rate limited", { status: 429 })) as typeof fetch;
    const failed = await fetchProviderAccountQuotas("anthropic");
    expect(failed.every((row) => row.unavailable)).toBe(true);

    // runLogin / reauth clears this cache after credentials are replaced.
    clearAccountQuotaCache("anthropic");
    globalThis.fetch = (async () =>
      new Response(usageBody(9, 8), { status: 200 })) as typeof fetch;
    const after = await fetchProviderAccountQuotas("anthropic");
    expect(after.every((row) => row.quota && !row.unavailable)).toBe(true);
  });

  test("provider-report seeding binds to the probed account across an active switch", async () => {
    await seedTwoAccounts();
    const { getAccountSet, setActiveAccount } =
      await import("../src/oauth/store");
    const set = getAccountSet("anthropic");
    const first = set?.accounts.find(
      (a) => a.credential.email === "first@example.com",
    );
    const second = set?.accounts.find(
      (a) => a.credential.email === "second@example.com",
    );
    expect(first && second).toBeTruthy();
    await setActiveAccount("anthropic", first!.id);

    let releaseUsage!: () => void;
    const usageGate = new Promise<void>((resolve) => {
      releaseUsage = resolve;
    });
    let usageCalls = 0;
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (auth.endsWith("token-first")) {
        usageCalls += 1;
        await usageGate;
        return new Response(usageBody(70, 15), { status: 200 });
      }
      return new Response(usageBody(3, 21), { status: 200 });
    }) as typeof fetch;

    const config: OcxConfig = {
      port: 1455,
      defaultProvider: "anthropic",
      providers: {
        anthropic: {
          adapter: "anthropic",
          authMode: "oauth",
          baseUrl: "https://api.anthropic.com/v1",
        },
      },
    };
    const reportPromise = fetchProviderQuotaReports(config, true);
    // Switch active mid-flight before Anthropic responds.
    await setActiveAccount("anthropic", second!.id);
    releaseUsage();
    await reportPromise;

    // First account still owns token-first — seed must land on first, not second.
    clearProviderQuotaCache();
    let calls = 0;
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls += 1;
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const body = auth.endsWith("token-first")
        ? usageBody(70, 15)
        : usageBody(3, 21);
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const rows = await fetchProviderAccountQuotas("anthropic");
    const byId = Object.fromEntries(rows.map((row) => [row.accountId, row]));
    // First was seeded (no re-probe); only second needs a fresh probe after the switch.
    expect(usageCalls).toBe(1);
    expect(byId[first!.id]?.quota?.fiveHourPercent).toBe(70);
    expect(byId[second!.id]?.quota?.fiveHourPercent).toBe(3);
    expect(calls).toBe(1);
  });
});

describe("fetchProviderAccountQuotas (google-antigravity)", () => {
  const AGY_FIRST = {
    accountId: "agy-first",
    email: "first@agy.example.test",
    projectId: "proj-first",
  };
  const AGY_SECOND = {
    accountId: "agy-second",
    email: "second@agy.example.test",
    projectId: "proj-second",
  };
  const AGY_THIRD = {
    accountId: "agy-third",
    email: "third@agy.example.test",
    projectId: "proj-third",
  };

  function antigravityModelsBody(
    gemRemaining: number,
    claRemaining: number,
  ): string {
    return JSON.stringify({
      models: {
        "gemini-3.6-flash": {
          displayName: "Gemini Flash",
          quotaInfo: {
            remainingFraction: gemRemaining,
            resetTime: "2026-07-05T14:00:00Z",
          },
        },
        "claude-sonnet-4.6": {
          displayName: "Claude Sonnet",
          quotaInfo: {
            remainingFraction: claRemaining,
            resetTime: "2026-07-05T15:00:00Z",
          },
        },
      },
    });
  }

  async function seedThreeAntigravityAccounts(): Promise<void> {
    const expires = Date.now() + 60 * 60_000;
    await saveCredential("google-antigravity", {
      access: "token-agy-first",
      refresh: "refresh-agy-first",
      expires,
      ...AGY_FIRST,
    });
    await saveCredential("google-antigravity", {
      access: "token-agy-second",
      refresh: "refresh-agy-second",
      expires,
      ...AGY_SECOND,
    });
    await saveCredential("google-antigravity", {
      access: "token-agy-third",
      refresh: "refresh-agy-third",
      expires,
      ...AGY_THIRD,
    });
  }

  test("probes each account with its own bearer token and project id", async () => {
    await seedThreeAntigravityAccounts();
    const seen: { auth: string; project: string }[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      expect(String(input)).toContain("/v1internal:fetchAvailableModels");
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        project?: string;
      };
      seen.push({ auth, project: body.project ?? "" });
      if (auth.endsWith("token-agy-first"))
        return new Response(antigravityModelsBody(0.64, 0.21), { status: 200 });
      if (auth.endsWith("token-agy-second"))
        return new Response(antigravityModelsBody(0.5, 0.1), { status: 200 });
      return new Response(antigravityModelsBody(0.9, 0.8), { status: 200 });
    }) as typeof fetch;

    const rows = await fetchProviderAccountQuotas("google-antigravity");
    expect(rows).toHaveLength(3);
    const byProject = Object.fromEntries(seen.map((s) => [s.project, s.auth]));
    expect(byProject["proj-first"]).toBe("Bearer token-agy-first");
    expect(byProject["proj-second"]).toBe("Bearer token-agy-second");
    expect(byProject["proj-third"]).toBe("Bearer token-agy-third");

    const values = rows
      .map((row) =>
        row.quota?.customWindows
          ?.map((w) => `${w.label}:${w.percent}`)
          .join(","),
      )
      .sort();
    expect(values).toEqual(["Gem:10,Cla:20", "Gem:36,Cla:79", "Gem:50,Cla:90"]);
  });

  test("cached antigravity rows are reused; forced refresh re-probes through the cache layer", async () => {
    await seedThreeAntigravityAccounts();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(antigravityModelsBody(0.5, 0.5), { status: 200 });
    }) as typeof fetch;

    await fetchProviderAccountQuotas("google-antigravity");
    expect(calls).toBe(3);
    await fetchProviderAccountQuotas("google-antigravity");
    expect(calls).toBe(3);

    await fetchProviderAccountQuotas("google-antigravity", true);
    expect(calls).toBe(6);

    // After a forced refresh the result is cached again — a GUI re-render must not
    // stampede upstream.
    await fetchProviderAccountQuotas("google-antigravity");
    expect(calls).toBe(6);
  });

  test("missing projectId marks the account unavailable without blocking siblings", async () => {
    const expires = Date.now() + 60 * 60_000;
    await saveCredential("google-antigravity", {
      access: "token-agy-first",
      refresh: "refresh-agy-first",
      expires,
      ...AGY_FIRST,
    });
    await saveCredential("google-antigravity", {
      access: "token-agy-noproj",
      refresh: "refresh-agy-noproj",
      expires,
      accountId: "agy-noproj",
      email: "noproj@agy.example.test",
    });
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(antigravityModelsBody(0.5, 0.5), { status: 200 });
    }) as typeof fetch;

    const rows = await fetchProviderAccountQuotas("google-antigravity");
    const byEmail = Object.fromEntries(
      (await import("../src/oauth/store"))
        .getAccountSet("google-antigravity")!
        .accounts.map((a) => [a.id, a.credential.email]),
    );
    const withProject = rows.find(
      (r) => byEmail[r.accountId] === "first@agy.example.test",
    );
    const without = rows.find(
      (r) => byEmail[r.accountId] === "noproj@agy.example.test",
    );
    expect(withProject?.quota?.customWindows?.[0]?.percent).toBe(50);
    expect(without?.unavailable).toBe(true);
    expect(without?.quota).toBeNull();
    expect(calls).toBe(1);
  });

  test("provider-report probe seeds the active antigravity account cache", async () => {
    await seedThreeAntigravityAccounts();
    const { getAccountSet, setActiveAccount } =
      await import("../src/oauth/store");
    const set = getAccountSet("google-antigravity");
    const first = set?.accounts.find(
      (a) => a.credential.email === "first@agy.example.test",
    );
    expect(first).toBeTruthy();
    await setActiveAccount("google-antigravity", first!.id);
    let calls = 0;
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls += 1;
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (auth.endsWith("token-agy-first"))
        return new Response(antigravityModelsBody(0.64, 0.21), { status: 200 });
      if (auth.endsWith("token-agy-second"))
        return new Response(antigravityModelsBody(0.5, 0.1), { status: 200 });
      return new Response(antigravityModelsBody(0.9, 0.8), { status: 200 });
    }) as typeof fetch;

    const config: OcxConfig = {
      port: 1455,
      defaultProvider: "google-antigravity",
      providers: {
        "google-antigravity": {
          adapter: "google",
          authMode: "oauth",
          baseUrl: "https://daily-cloudcode-pa.googleapis.com",
        },
      },
    };
    await fetchProviderQuotaReports(config, true);
    expect(calls).toBe(1);

    const rows = await fetchProviderAccountQuotas("google-antigravity");
    // Active reused; only the two siblings hit upstream again.
    expect(calls).toBe(3);
    const byId = Object.fromEntries(rows.map((row) => [row.accountId, row]));
    expect(byId[first!.id]?.quota?.customWindows).toEqual([
      {
        label: "Gem",
        percent: 36,
        resetAt: Date.parse("2026-07-05T14:00:00Z"),
      },
      {
        label: "Cla",
        percent: 79,
        resetAt: Date.parse("2026-07-05T15:00:00Z"),
      },
    ]);
  });

  async function seedTwoCursorAccounts(): Promise<void> {
    const expires = Date.now() + 60 * 60_000;
    await saveCredential("cursor", {
      access: "cursor-token-first",
      refresh: "cursor-refresh-first",
      expires,
      accountId: "cursor-first",
      email: "first@cursor.test",
    });
    await saveCredential("cursor", {
      access: "cursor-token-second",
      refresh: "cursor-refresh-second",
      expires,
      accountId: "cursor-second",
      email: "second@cursor.test",
    });
  }

  function cursorPeriodBody(totalPercent: number): string {
    return JSON.stringify({
      planUsage: {
        limit: 10000,
        remaining: 7000,
        includedSpend: 3000,
        totalPercentUsed: totalPercent,
      },
      billingCycleEnd: "2026-08-01T00:00:00.000Z",
    });
  }

  test("Cursor reports each account's own period usage, keyed by bearer token", async () => {
    await seedTwoCursorAccounts();
    const seenTokens: string[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      expect(String(input)).toBe(
        "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
      );
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      seenTokens.push(auth);
      const percent = auth.endsWith("cursor-token-first") ? 30 : 71;
      return new Response(cursorPeriodBody(percent), { status: 200 });
    }) as typeof fetch;

    const rows = await fetchProviderAccountQuotas("cursor");
    expect(rows).toHaveLength(2);
    const percents = rows
      .map((row) => row.quota?.monthlyPercent)
      .sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(percents).toEqual([30, 71]);
    expect(seenTokens.sort()).toEqual([
      "Bearer cursor-token-first",
      "Bearer cursor-token-second",
    ]);
  });
});
