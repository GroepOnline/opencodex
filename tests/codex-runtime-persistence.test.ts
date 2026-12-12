import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACCOUNT_RUNTIME_HEALTH_FILENAME,
  installRuntimeHealthPersistence,
  uninstallRuntimeHealthPersistence,
} from "../src/accounts/runtime-health";
import {
  clearCodexAccountCooldown,
  clearCodexUpstreamHealth,
  clearThreadAccountMap,
  getCodexAccountCooldownUntil,
  getCodexAccountHealthSnapshot,
  getCodexQuotaHealthSnapshot,
  recordCodexUpstreamOutcome,
  tryAcquireCodexQuotaProbeLease,
  tryAcquireCodexQuotaScopeProbeLease,
  CODEX_QUOTA_PROBE_INTERVAL_MS,
} from "../src/codex/routing";
import {
  clearAccountNeedsReauth,
  isAccountNeedsReauth,
} from "../src/codex/account-runtime-state";
import { handleCodexAuthAPI } from "../src/codex/auth-api";
import type { OcxConfig } from "../src/types";

let home = "";
let statePath = "";
let previousOpencodexHome: string | undefined;

function makeConfig(): OcxConfig {
  return {
    providers: {},
    codexAccounts: [
      { id: "account-a", email: "a@test", isMain: false },
      { id: "account-b", email: "b@test", isMain: false },
    ],
    activeCodexAccountId: "unrelated-active",
    upstreamFailoverThreshold: 3,
  } as OcxConfig;
}

function resetInMemoryCodexRuntime(): void {
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearAccountNeedsReauth("account-a");
  clearAccountNeedsReauth("account-b");
}

function simulateRestart(): void {
  uninstallRuntimeHealthPersistence();
  resetInMemoryCodexRuntime();
  installRuntimeHealthPersistence(statePath);
}

beforeEach(() => {
  previousOpencodexHome = process.env.OPENCODEX_HOME;
  home = join(
    tmpdir(),
    `ocx-codex-runtime-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  mkdirSync(home, { recursive: true });
  process.env.OPENCODEX_HOME = home;
  statePath = join(home, ACCOUNT_RUNTIME_HEALTH_FILENAME);
  uninstallRuntimeHealthPersistence();
  resetInMemoryCodexRuntime();
  installRuntimeHealthPersistence(statePath);
});

afterEach(() => {
  uninstallRuntimeHealthPersistence();
  resetInMemoryCodexRuntime();
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
  rmSync(home, { recursive: true, force: true });
});

describe("codex runtime health persistence", () => {
  test("account-wide retry-after cooldown survives a process restart", () => {
    const now = Date.now();
    recordCodexUpstreamOutcome(makeConfig(), "account-a", 429, {
      retryAfter: "120",
      now,
    });
    expect(getCodexAccountCooldownUntil("account-a", now)).toBe(now + 120_000);

    simulateRestart();

    expect(getCodexAccountHealthSnapshot("account-a", now + 1_000)).toEqual({
      cooldownUntil: now + 120_000,
      cooldownSource: "retry-after",
    });
  });

  test("reset-derived scoped cooldown survives restart without poisoning another scope", () => {
    const now = Date.now();
    const resetAt = Math.floor((now + 10 * 60_000) / 1000);
    recordCodexUpstreamOutcome(makeConfig(), "account-a", 429, {
      resetAt,
      modelId: "gpt-5.3-codex-spark",
      now,
    });

    simulateRestart();

    expect(
      getCodexQuotaHealthSnapshot("account-a", "spark", now + 1_000),
    ).toEqual({
      cooldownUntil: resetAt * 1000,
      cooldownSource: "reset-derived",
      quotaScope: "spark",
    });
    expect(
      getCodexQuotaHealthSnapshot("account-a", "shared", now + 1_000),
    ).toBeNull();
  });

  test("manual cooldown clear removes persisted account and scoped restrictions", () => {
    const now = Date.now();
    recordCodexUpstreamOutcome(makeConfig(), "account-a", 429, {
      retryAfter: "120",
      now,
    });
    recordCodexUpstreamOutcome(makeConfig(), "account-a", 429, {
      resetAt: Math.floor((now + 10 * 60_000) / 1000),
      modelId: "gpt-5.3-codex-spark",
      now,
    });
    expect(existsSync(statePath)).toBe(true);

    expect(clearCodexAccountCooldown("account-a", now + 1_000)).toBe(true);
    simulateRestart();

    expect(getCodexAccountHealthSnapshot("account-a", now + 2_000)).toBeNull();
    expect(
      getCodexQuotaHealthSnapshot("account-a", "spark", now + 2_000),
    ).toBeNull();
  });

  test("manual cooldown clear route reports persistence failure", async () => {
    const now = Date.now();
    recordCodexUpstreamOutcome(makeConfig(), "account-a", 429, {
      retryAfter: "120",
      now,
    });
    const blocker = join(home, "runtime-health-blocker");
    writeFileSync(blocker, "not a directory");
    uninstallRuntimeHealthPersistence();
    installRuntimeHealthPersistence(
      join(blocker, ACCOUNT_RUNTIME_HEALTH_FILENAME),
    );

    const req = new Request(
      "http://localhost/api/codex-auth/accounts/clear-cooldown",
      {
        method: "POST",
        body: JSON.stringify({ id: "account-a" }),
      },
    );
    const res = (await handleCodexAuthAPI(
      req,
      new URL(req.url),
      makeConfig(),
    ))!;

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      ok: false,
      id: "account-a",
      cleared: true,
      persistenceApplied: false,
      error:
        "cooldown cleared in memory but persisted runtime health could not be updated",
    });
    expect(getCodexAccountHealthSnapshot("account-a", now + 1_000)).toBeNull();
  });

  test("credential failure quarantine survives restart and successful reauth clears it", () => {
    const now = Date.now();
    recordCodexUpstreamOutcome(makeConfig(), "account-a", 401, { now });
    expect(isAccountNeedsReauth("account-a")).toBe(true);

    simulateRestart();
    expect(isAccountNeedsReauth("account-a")).toBe(true);

    clearAccountNeedsReauth("account-a");
    simulateRestart();
    expect(isAccountNeedsReauth("account-a")).toBe(false);
  });

  test("leased account-wide probe recovery removes the persisted cooldown", () => {
    const now = Date.now();
    recordCodexUpstreamOutcome(makeConfig(), "account-a", 429, {
      resetAt: Math.floor((now + 10 * 60_000) / 1000),
      now,
    });
    const probeAt = now + CODEX_QUOTA_PROBE_INTERVAL_MS;
    const probeLeaseId = tryAcquireCodexQuotaProbeLease("account-a", probeAt);
    expect(probeLeaseId).toBeTruthy();

    recordCodexUpstreamOutcome(makeConfig(), "account-a", 200, {
      now: probeAt + 500,
      probeLeaseId: probeLeaseId!,
    });
    simulateRestart();

    expect(
      getCodexAccountHealthSnapshot("account-a", probeAt + 501),
    ).toBeNull();
  });

  test("leased scoped probe recovery removes only that persisted scope", () => {
    const now = Date.now();
    recordCodexUpstreamOutcome(makeConfig(), "account-a", 429, {
      resetAt: Math.floor((now + 10 * 60_000) / 1000),
      modelId: "gpt-5.3-codex-spark",
      now,
    });
    const probeAt = now + CODEX_QUOTA_PROBE_INTERVAL_MS;
    const probeLeaseId = tryAcquireCodexQuotaScopeProbeLease(
      "account-a",
      "spark",
      probeAt,
    );
    expect(probeLeaseId).toBeTruthy();

    recordCodexUpstreamOutcome(makeConfig(), "account-a", 200, {
      now: probeAt + 500,
      probeLeaseId: probeLeaseId!,
      probeQuotaScope: "spark",
    });
    simulateRestart();

    expect(
      getCodexQuotaHealthSnapshot("account-a", "spark", probeAt + 501),
    ).toBeNull();
  });

  test("credential failure supersedes persisted quota restrictions", () => {
    const now = Date.now();
    recordCodexUpstreamOutcome(makeConfig(), "account-a", 429, {
      resetAt: Math.floor((now + 10 * 60_000) / 1000),
      modelId: "gpt-5.3-codex-spark",
      now,
    });
    recordCodexUpstreamOutcome(makeConfig(), "account-a", 401, {
      now: now + 1_000,
    });

    simulateRestart();

    expect(isAccountNeedsReauth("account-a")).toBe(true);
    expect(
      getCodexQuotaHealthSnapshot("account-a", "spark", now + 2_000),
    ).toBeNull();
  });

  test("expired cooldowns are ignored on install", () => {
    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        records: {
          "codex\0account-a\0cooldown": {
            provider: "codex",
            accountId: "account-a",
            kind: "cooldown",
            until: Date.now() - 1,
            cooldownSource: "default",
            updatedAt: Date.now() - 2_000,
          },
        },
      }),
    );

    simulateRestart();

    expect(getCodexAccountHealthSnapshot("account-a")).toBeNull();
  });

  test("persisted runtime health contains no credential material", () => {
    recordCodexUpstreamOutcome(makeConfig(), "account-a", 429, {
      retryAfter: "120",
      now: Date.now(),
    });
    recordCodexUpstreamOutcome(makeConfig(), "account-a", 401, {
      now: Date.now(),
    });

    const raw = readFileSync(statePath, "utf8");
    expect(raw).toContain("account-a");
    expect(raw).not.toContain("access-");
    expect(raw).not.toContain("refresh-");
    expect(raw).not.toContain("a@test");
    expect(raw).not.toContain("chatgpt-account-id");
  });
});
