import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearPoolRotationState } from "../src/codex/pool-rotation";
import {
  createOAuthAccountPoolRouter,
  OAUTH_POOL_AFFINITY_IDLE_TTL_MS,
  OAUTH_POOL_MAX_AFFINITY_ENTRIES,
  OAUTH_POOL_MAX_COOLDOWN_MS,
  parseRetryAfterMs,
  type OAuthAccountPoolConfig,
  type OAuthAccountPoolRouter,
} from "../src/oauth/pool-routing";
import {
  getAccountSet,
  saveCredential,
  setActiveAccount,
} from "../src/oauth/store";
import type { OcxConfig } from "../src/types";

const originalHome = process.env.OPENCODEX_HOME;
let home = "";

function makeConfig(
  provider: string,
  pool: OAuthAccountPoolConfig = { enabled: true },
): OcxConfig {
  return {
    port: 0,
    defaultProvider: provider,
    providers: {
      [provider]: {
        adapter: "anthropic",
        baseUrl: "https://api.example.test",
        authMode: "oauth",
      },
    },
    anthropicAccountPool: pool,
  };
}

function makeRouter(
  provider: string,
  overrides: Partial<Parameters<typeof createOAuthAccountPoolRouter>[0]> = {},
): OAuthAccountPoolRouter {
  return createOAuthAccountPoolRouter({
    provider,
    poolKey: `test-pool-${provider}`,
    logPrefix: `${provider}-pool`,
    rotationEventLabel: "429",
    registerHydrator: false,
    getPoolConfig: (config) => config.anthropicAccountPool,
    readUsagePercent: () => undefined,
    isCredentialUsable: () => true,
    ...overrides,
  });
}

async function seedProviderAccounts(
  provider: string,
  labels: string[],
  activeIndex = 0,
): Promise<string[]> {
  for (const label of labels) {
    await saveCredential(provider, {
      access: `access-${label}`,
      refresh: `refresh-${label}`,
      expires: Date.now() + 3_600_000,
      accountId: `acct-${label}`,
      email: `${label}@example.test`,
    });
  }
  const set = getAccountSet(provider)!;
  const ids = set.accounts.map((a) => a.id);
  if (activeIndex >= 0 && ids[activeIndex]) {
    await setActiveAccount(provider, ids[activeIndex]!);
  }
  return ids;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-pool-routing-"));
  process.env.OPENCODEX_HOME = home;
  clearPoolRotationState();
});

afterEach(() => {
  clearPoolRotationState();
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

describe("parseRetryAfterMs", () => {
  const now = Date.UTC(2026, 5, 1, 12, 0, 0);

  test("returns undefined for empty, invalid, zero, or negative values", () => {
    expect(parseRetryAfterMs(undefined, now)).toBeUndefined();
    expect(parseRetryAfterMs(null, now)).toBeUndefined();
    expect(parseRetryAfterMs("", now)).toBeUndefined();
    expect(parseRetryAfterMs("   ", now)).toBeUndefined();
    expect(parseRetryAfterMs("0", now)).toBeUndefined();
    expect(parseRetryAfterMs("-5", now)).toBeUndefined();
    expect(parseRetryAfterMs("not-a-date", now)).toBeUndefined();
  });

  test("parses numeric seconds with minimum 1ms and maximum cooldown cap", () => {
    expect(parseRetryAfterMs("0.0001", now)).toBe(1);
    expect(parseRetryAfterMs("1.2", now)).toBe(1_200);
    expect(parseRetryAfterMs(" 45 ", now)).toBe(45_000);
    expect(parseRetryAfterMs("999999", now)).toBe(OAUTH_POOL_MAX_COOLDOWN_MS);
  });

  test("parses HTTP-date values, rejecting past dates and capping future dates", () => {
    const past = new Date(now - 5_000).toUTCString();
    const soon = new Date(now + 12_000).toUTCString();
    const farFuture = new Date(now + 24 * 60 * 60_000).toUTCString();

    expect(parseRetryAfterMs(past, now)).toBeUndefined();
    expect(parseRetryAfterMs(soon, now)).toBe(12_000);
    expect(parseRetryAfterMs(farFuture, now)).toBe(OAUTH_POOL_MAX_COOLDOWN_MS);
  });
});

describe("createOAuthAccountPoolRouter", () => {
  test("isolates upstreamHealth and sessionAffinity state across router instances", async () => {
    const now = 1_700_000_000_000;
    const routerA = makeRouter("provider-a");
    const routerB = makeRouter("provider-b");

    routerA.hydrateAccountHealth(
      "shared-account-id",
      { cooldownUntil: now + 60_000, cooldownSource: "retry-after" },
      now,
    );
    routerA.bindSessionAffinity("session-1", "shared-account-id", now);

    routerB.hydrateAccountHealth(
      "shared-account-id",
      { cooldownUntil: now + 120_000, cooldownSource: "default" },
      now,
    );
    routerB.bindSessionAffinity("session-1", "other-account-id", now + 500);

    expect(routerA.getAccountHealthSnapshot("shared-account-id", now)).toEqual({
      cooldownUntil: now + 60_000,
      cooldownSource: "retry-after",
    });
    expect(routerB.getAccountHealthSnapshot("shared-account-id", now)).toEqual({
      cooldownUntil: now + 120_000,
      cooldownSource: "default",
    });
    expect(routerA.getAccountLastUsedAt("shared-account-id")).toBe(now);
    expect(routerB.getAccountLastUsedAt("other-account-id")).toBe(now + 500);

    // Clearing routerA must not affect routerB
    routerA.clearPoolState();
    expect(
      routerA.getAccountHealthSnapshot("shared-account-id", now),
    ).toBeNull();
    expect(routerA.getAccountLastUsedAt("shared-account-id")).toBeUndefined();

    expect(routerB.getAccountHealthSnapshot("shared-account-id", now)).toEqual({
      cooldownUntil: now + 120_000,
      cooldownSource: "default",
    });
    expect(routerB.getAccountLastUsedAt("other-account-id")).toBe(now + 500);
  });

  test("prunes affinity entries past idle TTL", async () => {
    const provider = "ttl-provider";
    const [firstId, secondId] = await seedProviderAccounts(provider, [
      "a",
      "b",
    ]);
    const router = makeRouter(provider);
    const cfg = makeConfig(provider, { enabled: true });
    const baseNow = 1_700_000_000_000;

    router.bindSessionAffinity("sess-expired", secondId!, baseNow);
    router.bindSessionAffinity("sess-fresh", secondId!, baseNow + 10_000);

    // Exactly at TTL boundary: still valid
    const atBoundary = baseNow + OAUTH_POOL_AFFINITY_IDLE_TTL_MS;
    expect(
      router.resolveAccountForSession("sess-expired", cfg, atBoundary),
    ).toEqual({
      accountId: secondId,
      reason: "affinity",
    });

    // Past TTL for sess-fresh (not refreshed above), falls back to active
    const pastTtl = baseNow + 10_000 + OAUTH_POOL_AFFINITY_IDLE_TTL_MS + 1;
    expect(router.resolveAccountForSession("sess-fresh", cfg, pastTtl)).toEqual(
      {
        accountId: firstId,
        reason: "active",
      },
    );
  });

  test("evicts least-recently-used affinity entries beyond MAX_AFFINITY_ENTRIES", async () => {
    const provider = "lru-provider";
    const [firstId, secondId] = await seedProviderAccounts(provider, [
      "a",
      "b",
    ]);
    const router = makeRouter(provider);
    const cfg = makeConfig(provider, { enabled: true });
    const baseNow = 1_700_000_000_000;

    // Bind MAX_AFFINITY_ENTRIES + 5 sessions with ascending timestamps
    const total = OAUTH_POOL_MAX_AFFINITY_ENTRIES + 5;
    for (let i = 0; i < total; i++) {
      router.bindSessionAffinity(`session-${i}`, secondId!, baseNow + i);
    }

    const checkNow = baseNow + total + 10;
    // Oldest 5 entries (0..4) should have been evicted and fall back to active (firstId)
    expect(router.resolveAccountForSession("session-0", cfg, checkNow)).toEqual(
      {
        accountId: firstId,
        reason: "active",
      },
    );
    expect(router.resolveAccountForSession("session-4", cfg, checkNow)).toEqual(
      {
        accountId: firstId,
        reason: "active",
      },
    );

    // Newest entry should still be pinned to secondId via affinity
    expect(
      router.resolveAccountForSession(`session-${total - 1}`, cfg, checkNow),
    ).toEqual({
      accountId: secondId,
      reason: "affinity",
    });
  });

  test("releaseSessionAffinity only removes matching session and account binding", async () => {
    const provider = "release-provider";
    const [firstId, secondId] = await seedProviderAccounts(provider, [
      "a",
      "b",
    ]);
    const router = makeRouter(provider);
    const cfg = makeConfig(provider, { enabled: true });
    const now = 1_700_000_000_000;

    router.bindSessionAffinity("sess-a", secondId!, now);
    router.bindSessionAffinity("sess-b", secondId!, now);

    // Mismatched accountId leaves binding intact
    router.releaseSessionAffinity("sess-a", firstId!);
    expect(router.resolveAccountForSession("sess-a", cfg, now)).toEqual({
      accountId: secondId,
      reason: "affinity",
    });

    // Matching accountId releases sess-a without affecting sess-b
    router.releaseSessionAffinity("sess-a", secondId!);
    expect(router.resolveAccountForSession("sess-a", cfg, now)).toEqual({
      accountId: firstId,
      reason: "active",
    });
    expect(router.resolveAccountForSession("sess-b", cfg, now)).toEqual({
      accountId: secondId,
      reason: "affinity",
    });
  });

  test("respects sortEligibleWhenNoActiveInFillFirst when activeAccountId is unset", () => {
    const provider = "fill-first-order-provider";
    const now = 1_700_000_000_000;
    const makeAccount = (id: string) => ({
      id,
      credential: {
        access: `access-${id}`,
        refresh: `refresh-${id}`,
        expires: now + 3_600_000,
      },
    });
    const fakeSet = {
      activeAccountId: "",
      accounts: [
        makeAccount("z-acct"),
        makeAccount("a-acct"),
        makeAccount("m-acct"),
      ],
    };
    const cfg = makeConfig(provider, { enabled: true, strategy: "fill-first" });

    const sortedRouter = makeRouter(provider, {
      sortEligibleWhenNoActiveInFillFirst: true,
      getAccountSet: () => fakeSet,
    });
    const unsortedRouter = makeRouter(provider, {
      sortEligibleWhenNoActiveInFillFirst: false,
      getAccountSet: () => fakeSet,
    });

    expect(sortedRouter.resolveAccountForSession("s1", cfg, now)).toEqual({
      accountId: "a-acct",
      reason: "fill-first",
    });
    expect(unsortedRouter.resolveAccountForSession("s1", cfg, now)).toEqual({
      accountId: "z-acct",
      reason: "fill-first",
    });
  });

  test("logs allCooledWarningMessage only when configured", async () => {
    const provider = "warn-provider";
    const [onlyId] = await seedProviderAccounts(provider, ["solo"]);
    const cfg = makeConfig(provider, { enabled: true });
    const now = 1_700_000_000_000;

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const silentRouter = makeRouter(provider, {
        allCooledWarningMessage: undefined,
      });
      expect(
        silentRouter.rotateAccountOnFailure(cfg, onlyId!, "30", "s1", now),
      ).toBeNull();
      expect(warnSpy).not.toHaveBeenCalled();

      const noisyRouter = makeRouter(provider, {
        allCooledWarningMessage: "[warn-provider-pool] all cooled",
      });
      expect(
        noisyRouter.rotateAccountOnFailure(cfg, onlyId!, "30", "s1", now),
      ).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith("[warn-provider-pool] all cooled");
    } finally {
      warnSpy.mockRestore();
    }
  });
});
