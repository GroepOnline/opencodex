import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearPoolRotationState } from "../src/codex/pool-rotation";
import {
  canRefreshAnthropicPoolAccount,
  clearAnthropicAccountPoolState,
  getEligibleAnthropicAccounts,
  resolveAnthropicAccountForSession,
  rotateAnthropicAccountOn429,
} from "../src/oauth/anthropic-routing";
import {
  clearCursorAccountPoolState,
  getEligibleCursorAccounts,
  resolveCursorAccountForSession,
  rotateCursorAccountOnQuota,
} from "../src/oauth/cursor-routing";
import {
  clearGoogleAntigravityAccountPoolState,
  getEligibleGoogleAntigravityAccounts,
  resolveGoogleAntigravityAccountForSession,
  rotateGoogleAntigravityAccountOn429,
} from "../src/oauth/google-antigravity-routing";
import { getAuthStorePath, loadAuthStore } from "../src/oauth/store";
import {
  clearAccountQuotaCache,
  setCachedProviderAccountQuotaForTests,
} from "../src/providers/quota";
import type { OcxAccountPoolRotationStrategy, OcxConfig } from "../src/types";

const STRATEGIES: OcxAccountPoolRotationStrategy[] = [
  "quota",
  "round-robin",
  "fill-first",
];
const originalHome = process.env.OPENCODEX_HOME;
const tempHomes: string[] = [];

function createTempHome(prefix = "ocx-oauth-snap-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempHomes.push(dir);
  return dir;
}

function seedPooledAuthFile(dir: string, count: number, now: number) {
  const anthropicAccounts = Array.from({ length: count }, (_, i) => {
    const id = `anth-${String(i).padStart(2, "0")}`;
    // Mix oauth, active local-cli, valid background local-cli, and expired background local-cli
    const isLocalCli = i === 0 || i % 3 === 0;
    const isExpiredBgLocalCli = i > 0 && i % 6 === 0;
    return {
      id,
      credential: {
        access: `access-${id}`,
        refresh: `refresh-${id}`,
        expires: isExpiredBgLocalCli ? now - 10_000 : now + 3_600_000,
        email: `${id}@example.test`,
        accountId: `uid-${id}`,
        ...(isLocalCli
          ? { source: "local-cli" as const }
          : { source: "oauth" as const }),
      },
    };
  });

  const cursorAccounts = Array.from({ length: count }, (_, i) => {
    const id = `cur-${String(i).padStart(2, "0")}`;
    return {
      id,
      credential: {
        access: `access-${id}`,
        refresh: `refresh-${id}`,
        expires: now + 3_600_000,
        email: `${id}@example.test`,
        accountId: `uid-${id}`,
      },
    };
  });

  const antigravityAccounts = Array.from({ length: count }, (_, i) => {
    const id = `ag-${String(i).padStart(2, "0")}`;
    return {
      id,
      credential: {
        access: `access-${id}`,
        refresh: `refresh-${id}`,
        expires: now + 3_600_000,
        email: `${id}@example.test`,
        accountId: `uid-${id}`,
        projectId: `proj-${id}`,
      },
    };
  });

  const store = {
    anthropic: {
      activeAccountId: anthropicAccounts[0]!.id,
      accounts: anthropicAccounts,
    },
    cursor: {
      activeAccountId: cursorAccounts[0]!.id,
      accounts: cursorAccounts,
    },
    "google-antigravity": {
      activeAccountId: antigravityAccounts[0]!.id,
      accounts: antigravityAccounts,
    },
  };
  const authPath = join(dir, "auth.json");
  writeFileSync(authPath, JSON.stringify(store), { mode: 0o600 });
  return { authPath, store };
}

function makeConfig(strategy: OcxAccountPoolRotationStrategy): OcxConfig {
  return {
    port: 0,
    defaultProvider: "anthropic",
    providers: {
      anthropic: {
        adapter: "anthropic",
        baseUrl: "https://api.anthropic.com",
        authMode: "oauth",
      },
      cursor: {
        adapter: "cursor",
        baseUrl: "https://api2.cursor.sh",
        authMode: "oauth",
      },
      "google-antigravity": {
        adapter: "google-antigravity",
        baseUrl: "https://cloudcode-pa.googleapis.com",
        authMode: "oauth",
      },
    },
    anthropicAccountPool: { enabled: true, autoSwitchThreshold: 80, strategy },
    cursorAccountPool: { enabled: true, autoSwitchThreshold: 80, strategy },
    googleAntigravityAccountPool: {
      enabled: true,
      autoSwitchThreshold: 80,
      strategy,
    },
  } as OcxConfig;
}

function countAuthReads(
  spy: ReturnType<typeof spyOn>,
  authPath: string,
): number {
  return spy.mock.calls.filter(
    (args: unknown[]) => String(args[0]) === authPath,
  ).length;
}

describe("OAuth account snapshot reuse and once-per-inode hardening", () => {
  let home: string;
  let readSpy: ReturnType<typeof spyOn> | undefined;
  let chmodSpy: ReturnType<typeof spyOn> | undefined;

  beforeEach(() => {
    home = createTempHome();
    process.env.OPENCODEX_HOME = home;
    clearAnthropicAccountPoolState();
    clearCursorAccountPoolState();
    clearGoogleAntigravityAccountPoolState();
    clearPoolRotationState();
    clearAccountQuotaCache("anthropic");
    clearAccountQuotaCache("cursor");
    clearAccountQuotaCache("google-antigravity");
  });

  afterEach(() => {
    readSpy?.mockRestore();
    readSpy = undefined;
    chmodSpy?.mockRestore();
    chmodSpy = undefined;
    clearAnthropicAccountPoolState();
    clearCursorAccountPoolState();
    clearGoogleAntigravityAccountPoolState();
    clearPoolRotationState();
    clearAccountQuotaCache("anthropic");
    clearAccountQuotaCache("cursor");
    clearAccountQuotaCache("google-antigravity");
    if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = originalHome;
    while (tempHomes.length > 0) {
      const dir = tempHomes.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("getEligible*Accounts with 25 accounts performs exactly 1 readFileSync on auth.json", () => {
    const now = Date.now();
    const { authPath } = seedPooledAuthFile(home, 25, now);
    readSpy = spyOn(fs, "readFileSync");

    readSpy.mockClear();
    const anthEligible = getEligibleAnthropicAccounts(now);
    // 25 accounts total; indices 6, 12, 18, 24 are expired background local-cli (4 excluded)
    expect(anthEligible).toHaveLength(21);
    expect(anthEligible).toContain("anth-00"); // active local-cli is refreshable
    expect(anthEligible).not.toContain("anth-06"); // expired background local-cli excluded
    expect(countAuthReads(readSpy, authPath)).toBe(1);

    readSpy.mockClear();
    const curEligible = getEligibleCursorAccounts(now);
    expect(curEligible).toHaveLength(25);
    expect(countAuthReads(readSpy, authPath)).toBe(1);

    readSpy.mockClear();
    const agEligible = getEligibleGoogleAntigravityAccounts(now);
    expect(agEligible).toHaveLength(25);
    expect(countAuthReads(readSpy, authPath)).toBe(1);
  });

  test("resolve*AccountForSession performs exactly 1 readFileSync across all strategies with 25 accounts", () => {
    const now = Date.now();
    const { authPath, store } = seedPooledAuthFile(home, 25, now);

    // Push active accounts above threshold so quota and fill-first scan the full pool
    setCachedProviderAccountQuotaForTests(
      "anthropic",
      store.anthropic.activeAccountId,
      { fiveHourPercent: 95 },
    );
    setCachedProviderAccountQuotaForTests(
      "cursor",
      store.cursor.activeAccountId,
      { monthlyPercent: 95 },
    );
    setCachedProviderAccountQuotaForTests(
      "google-antigravity",
      store["google-antigravity"].activeAccountId,
      {
        fiveHourPercent: 95,
      },
    );

    readSpy = spyOn(fs, "readFileSync");

    for (const strategy of STRATEGIES) {
      const config = makeConfig(strategy);

      readSpy.mockClear();
      const anth = resolveAnthropicAccountForSession(
        `sess-anth-${strategy}`,
        config,
        now,
      );
      expect(anth.accountId).not.toBeNull();
      expect(countAuthReads(readSpy, authPath)).toBe(1);

      readSpy.mockClear();
      const cur = resolveCursorAccountForSession(
        `sess-cur-${strategy}`,
        config,
        now,
      );
      expect(cur.accountId).not.toBeNull();
      expect(countAuthReads(readSpy, authPath)).toBe(1);

      readSpy.mockClear();
      const ag = resolveGoogleAntigravityAccountForSession(
        `sess-ag-${strategy}`,
        config,
        now,
      );
      expect(ag.accountId).not.toBeNull();
      expect(countAuthReads(readSpy, authPath)).toBe(1);
    }
  });

  test("rotate*AccountOn429/OnQuota performs exactly 1 readFileSync across all strategies", () => {
    const now = Date.now();
    const { authPath, store } = seedPooledAuthFile(home, 25, now);
    readSpy = spyOn(fs, "readFileSync");

    for (const strategy of STRATEGIES) {
      clearAnthropicAccountPoolState();
      clearCursorAccountPoolState();
      clearGoogleAntigravityAccountPoolState();
      clearPoolRotationState();
      const config = makeConfig(strategy);

      readSpy.mockClear();
      const nextAnth = rotateAnthropicAccountOn429(
        config,
        store.anthropic.activeAccountId,
        "30",
        `rot-${strategy}`,
        now,
      );
      expect(nextAnth).not.toBeNull();
      expect(nextAnth).not.toBe(store.anthropic.activeAccountId);
      expect(countAuthReads(readSpy, authPath)).toBe(1);

      readSpy.mockClear();
      const nextCur = rotateCursorAccountOnQuota(
        config,
        store.cursor.activeAccountId,
        "30",
        `rot-${strategy}`,
        now,
      );
      expect(nextCur).not.toBeNull();
      expect(nextCur).not.toBe(store.cursor.activeAccountId);
      expect(countAuthReads(readSpy, authPath)).toBe(1);

      readSpy.mockClear();
      const nextAg = rotateGoogleAntigravityAccountOn429(
        config,
        store["google-antigravity"].activeAccountId,
        "30",
        `rot-${strategy}`,
        now,
      );
      expect(nextAg).not.toBeNull();
      expect(nextAg).not.toBe(store["google-antigravity"].activeAccountId);
      expect(countAuthReads(readSpy, authPath)).toBe(1);
    }
  });

  test("canRefreshAnthropicPoolAccount performs 1 readFileSync and preserves local-cli rules", () => {
    const now = Date.now();
    const { authPath } = seedPooledAuthFile(home, 10, now);
    readSpy = spyOn(fs, "readFileSync");

    readSpy.mockClear();
    expect(canRefreshAnthropicPoolAccount("anth-00")).toBe(true); // active local-cli
    expect(countAuthReads(readSpy, authPath)).toBe(1);

    readSpy.mockClear();
    expect(canRefreshAnthropicPoolAccount("anth-03")).toBe(false); // background local-cli
    expect(countAuthReads(readSpy, authPath)).toBe(1);

    readSpy.mockClear();
    expect(canRefreshAnthropicPoolAccount("anth-01")).toBe(true); // background oauth
    expect(countAuthReads(readSpy, authPath)).toBe(1);
  });

  test("loadAuthStore hardens once per inode/dir and re-hardens on inode replacement or OPENCODEX_HOME change", () => {
    const now = Date.now();
    const { authPath, store } = seedPooledAuthFile(home, 3, now);
    const initialIno = statSync(authPath).ino;
    chmodSpy = spyOn(fs, "chmodSync");

    // First read hardens config dir + auth.json
    chmodSpy.mockClear();
    loadAuthStore();
    const firstCalls = chmodSpy.mock.calls.map((args: unknown[]) =>
      String(args[0]),
    );
    expect(firstCalls).toContain(home);
    expect(firstCalls).toContain(authPath);

    // Repeated steady-state reads perform 0 chmodSync syscalls
    chmodSpy.mockClear();
    for (let i = 0; i < 10; i++) {
      loadAuthStore();
    }
    expect(chmodSpy).toHaveBeenCalledTimes(0);

    // Atomic replacement creates a new inode -> triggers hardening on next read
    const tmpPath = join(home, "auth.json.tmp");
    writeFileSync(tmpPath, JSON.stringify(store), { mode: 0o644 });
    renameSync(tmpPath, authPath);
    expect(statSync(authPath).ino).not.toBe(initialIno);

    chmodSpy.mockClear();
    loadAuthStore();
    const replacedCalls = chmodSpy.mock.calls.map((args: unknown[]) =>
      String(args[0]),
    );
    expect(replacedCalls).toContain(authPath);
    expect(replacedCalls).not.toContain(home); // dir inode unchanged

    // Steady-state after re-hardening is 0 chmodSync again
    chmodSpy.mockClear();
    loadAuthStore();
    expect(chmodSpy).toHaveBeenCalledTimes(0);

    // Changing OPENCODEX_HOME triggers hardening for the new dir and auth.json
    const home2 = createTempHome("ocx-oauth-snap-home2-");
    process.env.OPENCODEX_HOME = home2;
    const { authPath: authPath2 } = seedPooledAuthFile(home2, 2, now);
    expect(getAuthStorePath()).toBe(authPath2);

    chmodSpy.mockClear();
    loadAuthStore();
    const home2Calls = chmodSpy.mock.calls.map((args: unknown[]) =>
      String(args[0]),
    );
    expect(home2Calls).toContain(home2);
    expect(home2Calls).toContain(authPath2);

    chmodSpy.mockClear();
    loadAuthStore();
    expect(chmodSpy).toHaveBeenCalledTimes(0);
  });

  test("external updates to auth.json are immediately visible on the next read", () => {
    const now = Date.now();
    const { authPath, store } = seedPooledAuthFile(home, 2, now);

    expect(loadAuthStore().anthropic?.accounts[0]?.credential.access).toBe(
      "access-anth-00",
    );

    // Simulate external `ocx login` or token refresh writing directly to disk
    store.anthropic.accounts[0]!.credential.access = "refreshed-externally";
    const tmpPath = join(home, "auth.json.ext");
    writeFileSync(tmpPath, JSON.stringify(store), { mode: 0o600 });
    renameSync(tmpPath, authPath);

    expect(loadAuthStore().anthropic?.accounts[0]?.credential.access).toBe(
      "refreshed-externally",
    );
  });
});
