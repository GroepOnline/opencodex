import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { testUnless } from "./helpers/conditional-test";
import * as fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canRefreshAnthropicPoolAccount,
  clearAnthropicAccountPoolState,
  getEligibleAnthropicAccounts,
  resolveAnthropicAccountForSession,
  rotateAnthropicAccountOn429,
} from "../src/oauth/anthropic-routing";
import {
  clearCursorAccountPoolState,
  resolveCursorAccountForSession,
  rotateCursorAccountOnQuota,
} from "../src/oauth/cursor-routing";
import {
  clearGoogleAntigravityAccountPoolState,
  resolveGoogleAntigravityAccountForSession,
  rotateGoogleAntigravityAccountOn429,
} from "../src/oauth/google-antigravity-routing";
import {
  getAccountCredential,
  getAccountSet,
  getAuthStorePath,
  getCredential,
  listAccounts,
  loadAuthStore,
  mutateStore,
  peekAuthStore,
  saveAccountCredential,
  saveCredential,
} from "../src/oauth/store";
import type { OcxAccountPoolRotationStrategy, OcxConfig } from "../src/types";

type PoolProvider = "anthropic" | "cursor" | "google-antigravity";

let tempDirs: string[] = [];
let previousOpencodexHome: string | undefined;

function createTempHome(prefix = "ocx-oauth-cache-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePoolAuthStore(
  dir: string,
  provider: PoolProvider,
  count: number,
  now = Date.now(),
): { authPath: string; accountIds: string[] } {
  const authPath = join(dir, "auth.json");
  const accounts = Array.from({ length: count }, (_, idx) => {
    const id = `acct-${String(idx + 1).padStart(2, "0")}`;
    return {
      id,
      credential: {
        access: `access-${provider}-${idx + 1}`,
        refresh: `refresh-${provider}-${idx + 1}`,
        expires: now + 3_600_000,
        email: `user${idx + 1}@example.com`,
        accountId: id,
        ...(provider === "google-antigravity"
          ? { projectId: `proj-${idx + 1}` }
          : {}),
      },
      addedAt: now - idx * 1000,
    };
  });
  writeFileSync(
    authPath,
    JSON.stringify(
      {
        [provider]: {
          activeAccountId: accounts[0]!.id,
          accounts,
        },
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  return { authPath, accountIds: accounts.map((a) => a.id) };
}

function makePoolConfig(strategy: OcxAccountPoolRotationStrategy): OcxConfig {
  return {
    port: 10100,
    providers: {},
    anthropicAccountPool: { enabled: true, strategy },
    cursorAccountPool: { enabled: true, strategy },
    googleAntigravityAccountPool: { enabled: true, strategy },
  } as OcxConfig;
}

function resolveProvider(
  provider: PoolProvider,
  sessionKey: string,
  config: OcxConfig,
  now: number,
) {
  if (provider === "anthropic") {
    return resolveAnthropicAccountForSession(sessionKey, config, now);
  }
  if (provider === "cursor") {
    return resolveCursorAccountForSession(sessionKey, config, now);
  }
  return resolveGoogleAntigravityAccountForSession(sessionKey, config, now);
}

function rotateProvider(
  provider: PoolProvider,
  config: OcxConfig,
  failedAccountId: string,
  sessionKey: string,
  now: number,
): string | null {
  if (provider === "anthropic") {
    return rotateAnthropicAccountOn429(
      config,
      failedAccountId,
      "60",
      sessionKey,
      now,
    );
  }
  if (provider === "cursor") {
    return rotateCursorAccountOnQuota(
      config,
      failedAccountId,
      "60",
      sessionKey,
      now,
    );
  }
  return rotateGoogleAntigravityAccountOn429(
    config,
    failedAccountId,
    "60",
    sessionKey,
    now,
  );
}

describe("OAuth snapshot routing and stat-validated store cache", () => {
  beforeEach(() => {
    previousOpencodexHome = process.env.OPENCODEX_HOME;
    tempDirs = [];
    clearAnthropicAccountPoolState();
    clearCursorAccountPoolState();
    clearGoogleAntigravityAccountPoolState();
  });

  afterEach(() => {
    clearAnthropicAccountPoolState();
    clearCursorAccountPoolState();
    clearGoogleAntigravityAccountPoolState();
    if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousOpencodexHome;
    for (const dir of tempDirs) {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  const providers: PoolProvider[] = [
    "anthropic",
    "cursor",
    "google-antigravity",
  ];
  const strategies: OcxAccountPoolRotationStrategy[] = [
    "quota",
    "round-robin",
    "fill-first",
  ];

  for (const provider of providers) {
    for (const strategy of strategies) {
      test(`${provider} (${strategy}) with 25 accounts: 1 read/1 stat cold, 0 read/0 parse/0 chmod/1 stat steady-state & failover`, () => {
        const home = createTempHome(`ocx-${provider}-${strategy}-`);
        process.env.OPENCODEX_HOME = home;
        const now = Date.now();
        const { authPath } = writePoolAuthStore(home, provider, 25, now);
        const config = makePoolConfig(strategy);

        const readSpy = spyOn(fs, "readFileSync");
        const statSpy = spyOn(fs, "statSync");
        const chmodSpy = spyOn(fs, "chmodSync");
        const parseSpy = spyOn(JSON, "parse");
        const authCalls = (calls: unknown[][]) =>
          calls.filter((args) => args[0] === authPath).length;

        try {
          // 1. Cold-cache call: exactly 1 readFileSync and 1 statSync on auth.json
          const cold = resolveProvider(provider, "session-cold", config, now);
          expect(cold.accountId).toBeTruthy();
          expect(authCalls(readSpy.mock.calls)).toBe(1);
          expect(authCalls(statSpy.mock.calls)).toBe(1);

          // 2. Steady-state call (new unbound session): 0 readFileSync, 0 JSON.parse, 0 chmodSync, 1 statSync
          readSpy.mockClear();
          statSpy.mockClear();
          chmodSpy.mockClear();
          parseSpy.mockClear();

          const steady = resolveProvider(
            provider,
            "session-steady",
            config,
            now,
          );
          expect(steady.accountId).toBeTruthy();
          expect(authCalls(readSpy.mock.calls)).toBe(0);
          expect(parseSpy.mock.calls.length).toBe(0);
          expect(authCalls(chmodSpy.mock.calls)).toBe(0);
          expect(authCalls(statSpy.mock.calls)).toBe(1);

          // 3. Steady-state failover: 0 readFileSync, 0 JSON.parse, 0 chmodSync, 1 statSync
          readSpy.mockClear();
          statSpy.mockClear();
          chmodSpy.mockClear();
          parseSpy.mockClear();

          const next = rotateProvider(
            provider,
            config,
            steady.accountId!,
            "session-steady",
            now,
          );
          expect(next).toBeTruthy();
          expect(next).not.toBe(steady.accountId);
          expect(authCalls(readSpy.mock.calls)).toBe(0);
          expect(parseSpy.mock.calls.length).toBe(0);
          expect(authCalls(chmodSpy.mock.calls)).toBe(0);
          expect(authCalls(statSpy.mock.calls)).toBe(1);
        } finally {
          readSpy.mockRestore();
          statSpy.mockRestore();
          chmodSpy.mockRestore();
          parseSpy.mockRestore();
        }
      });
    }
  }

  test("preserves fail-closed local-cli rules under snapshot routing", () => {
    const home = createTempHome("ocx-local-cli-");
    process.env.OPENCODEX_HOME = home;
    const now = Date.now();
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({
        anthropic: {
          activeAccountId: "cli-active",
          accounts: [
            {
              id: "cli-active",
              credential: {
                access: "a1",
                refresh: "r1",
                expires: now - 10_000,
                source: "local-cli",
              },
            },
            {
              id: "cli-bg-expired",
              credential: {
                access: "a2",
                refresh: "r2",
                expires: now - 10_000,
                source: "local-cli",
              },
            },
            {
              id: "cli-bg-fresh",
              credential: {
                access: "a3",
                refresh: "r3",
                expires: now + 3_600_000,
                source: "local-cli",
              },
            },
            {
              id: "oauth-bg-expired",
              credential: {
                access: "a4",
                refresh: "r4",
                expires: now - 10_000,
                source: "oauth",
              },
            },
          ],
        },
      }),
      { mode: 0o600 },
    );

    expect(canRefreshAnthropicPoolAccount("cli-active")).toBe(true);
    expect(canRefreshAnthropicPoolAccount("cli-bg-expired")).toBe(false);
    expect(canRefreshAnthropicPoolAccount("cli-bg-fresh")).toBe(false);
    expect(canRefreshAnthropicPoolAccount("oauth-bg-expired")).toBe(true);

    const eligible = getEligibleAnthropicAccounts(now);
    expect(eligible).toEqual([
      "cli-active",
      "cli-bg-fresh",
      "oauth-bg-expired",
    ]);
  });

  test("mutating returned store structures does not corrupt cached state", async () => {
    const home = createTempHome("ocx-clone-isolation-");
    process.env.OPENCODEX_HOME = home;
    await saveCredential("kiro", {
      access: "orig-access",
      refresh: "orig-refresh",
      expires: Date.now() + 3_600_000,
      accountId: "kiro-1",
      kiro: { profileArn: "arn:orig", apiRegion: "us-east-1" },
    });

    const store = loadAuthStore();
    store.kiro!.activeAccountId = "mutated-id";
    store.kiro!.accounts[0]!.credential.access = "mutated-access";
    store.kiro!.accounts[0]!.credential.kiro!.apiRegion = "eu-west-1";
    store.kiro!.accounts.push({
      id: "injected",
      credential: { access: "bad", refresh: "bad", expires: 1 },
    });

    const set = getAccountSet("kiro")!;
    expect(set.accounts).toHaveLength(1);
    expect(set.accounts[0]!.credential.access).toBe("orig-access");
    expect(set.accounts[0]!.credential.kiro?.apiRegion).toBe("us-east-1");
    set.accounts[0]!.credential.access = "mutated-again";

    const accounts = listAccounts("kiro");
    expect(accounts[0]!.credential.access).toBe("orig-access");
    accounts[0]!.credential.access = "mutated-list";

    const cred = getAccountCredential("kiro", set.activeAccountId)!;
    expect(cred.access).toBe("orig-access");
    cred.access = "mutated-cred";

    const activeCred = getCredential("kiro")!;
    expect(activeCred.access).toBe("orig-access");
    activeCred.access = "mutated-active";

    expect(getCredential("kiro")?.access).toBe("orig-access");
  });

  test("invalidates cache on OPENCODEX_HOME change, file deletion, and corrupt JSON backup", async () => {
    const homeA = createTempHome("ocx-home-a-");
    const homeB = createTempHome("ocx-home-b-");

    process.env.OPENCODEX_HOME = homeA;
    await saveCredential("anthropic", {
      access: "token-a",
      refresh: "ref-a",
      expires: Date.now() + 3_600_000,
      accountId: "a",
    });
    expect(getCredential("anthropic")?.access).toBe("token-a");

    // Switch OPENCODEX_HOME -> cache must switch cleanly
    process.env.OPENCODEX_HOME = homeB;
    await saveCredential("anthropic", {
      access: "token-b",
      refresh: "ref-b",
      expires: Date.now() + 3_600_000,
      accountId: "b",
    });
    expect(getCredential("anthropic")?.access).toBe("token-b");

    // Delete auth.json -> returns empty store
    rmSync(getAuthStorePath(), { force: true });
    expect(getAccountSet("anthropic")).toBeNull();
    expect(loadAuthStore()).toEqual({});

    // Corrupt JSON -> backs up invalid file and returns empty store
    const authPathB = getAuthStorePath();
    writeFileSync(authPathB, "{not-valid-json", { mode: 0o600 });
    expect(loadAuthStore()).toEqual({});
    const backups = readdirSync(homeB).filter((name) =>
      name.startsWith("auth.json.invalid"),
    );
    expect(backups.length).toBeGreaterThanOrEqual(1);
  });

  testUnless(
    process.platform === "win32",
    "avoids redundant home chmods and repairs permissions after an atomic replacement",
    () => {
      const home = createTempHome();
      process.env.OPENCODEX_HOME = home;
      fs.chmodSync(home, 0o700);
      const chmod = spyOn(fs, "chmodSync");
      try {
        expect(loadAuthStore()).toEqual({});
        expect(loadAuthStore()).toEqual({});
        const { authPath } = writePoolAuthStore(home, "cursor", 1);
        expect(listAccounts("cursor")).toHaveLength(1);
        function replaceStore() {
          const next = join(home, "replacement");
          fs.copyFileSync(authPath, next);
          fs.chmodSync(next, 0o644);
          fs.renameSync(next, authPath);
        }

        replaceStore();
        expect(listAccounts("cursor")).toHaveLength(1);
        expect(fs.statSync(authPath).mode & 0o777).toBe(0o600);
        expect(chmod.mock.calls.filter(([path]) => path === home)).toHaveLength(
          0,
        );

        // The same directory inode can acquire different permissions.
        fs.chmodSync(home, 0o755);
        replaceStore();
        expect(listAccounts("cursor")).toHaveLength(1);
        expect(fs.statSync(home).mode & 0o777).toBe(0o700);
        expect(fs.statSync(authPath).mode & 0o777).toBe(0o600);
      } finally {
        chmod.mockRestore();
      }
    },
  );

  test("a read race is not corrupt JSON and cannot replace a store during mutation", async () => {
    const home = createTempHome();
    process.env.OPENCODEX_HOME = home;
    const { authPath } = writePoolAuthStore(home, "cursor", 2);
    const read = fs.readFileSync;
    const before = read(authPath, "utf8");
    const unavailable = Object.assign(new Error("store unavailable"), {
      code: "ENOENT",
    });
    const failedRead = spyOn(fs, "readFileSync").mockImplementation(((
      ...args: Parameters<typeof read>
    ) => {
      if (args[0] === authPath) throw unavailable;
      return read(...args);
    }) as typeof read);
    try {
      expect(loadAuthStore()).toEqual({});
      expect(
        readdirSync(home).filter((file) =>
          file.startsWith("auth.json.invalid-"),
        ),
      ).toHaveLength(0);
      unavailable.code = "EIO";
      await expect(mutateStore(() => undefined)).rejects.toThrow(
        "Cannot update the OAuth store after a failed read",
      );
    } finally {
      failedRead.mockRestore();
    }
    expect(read(authPath, "utf8")).toBe(before);
    expect(listAccounts("cursor")).toHaveLength(2);
  });

  test("a failed stat also stops a locked mutation before it runs", async () => {
    const home = createTempHome();
    process.env.OPENCODEX_HOME = home;
    const { authPath } = writePoolAuthStore(home, "cursor", 1);
    const stat = fs.statSync;
    const failedStat = spyOn(fs, "statSync").mockImplementation(((
      ...args: Parameters<typeof stat>
    ) => {
      if (args[0] === authPath)
        throw Object.assign(new Error("unavailable"), { code: "EIO" });
      return stat(...args);
    }) as typeof stat);
    let updated = false;
    try {
      await expect(
        mutateStore(() => {
          updated = true;
        }),
      ).rejects.toThrow("Cannot update the OAuth store after a failed read");
    } finally {
      failedStat.mockRestore();
    }
    expect(updated).toBe(false);
    expect(listAccounts("cursor")).toHaveLength(1);
  });

  test("a per-account save updates the warm cache without touching other accounts", async () => {
    const home = createTempHome();
    process.env.OPENCODEX_HOME = home;
    const { authPath, accountIds } = writePoolAuthStore(home, "cursor", 2);
    const previous = getAccountCredential("cursor", accountIds[1]!)!;
    const active = getAccountCredential("cursor", accountIds[0]!);
    await saveAccountCredential("cursor", accountIds[1]!, {
      ...previous,
      access: "updated-fixture",
    });
    const reads = spyOn(fs, "readFileSync");
    try {
      expect(getAccountCredential("cursor", accountIds[1]!)?.access).toBe(
        "updated-fixture",
      );
      expect(getAccountSet("cursor")?.activeAccountId).toBe(accountIds[0]!);
      expect(getAccountCredential("cursor", accountIds[0]!)).toEqual(active);
      expect(
        reads.mock.calls.filter(([path]) => path === authPath),
      ).toHaveLength(0);
    } finally {
      reads.mockRestore();
    }
    expect(peekAuthStore().cursor?.accounts[1]?.credential.access).toBe(
      "updated-fixture",
    );
  });

  test("invalidates cache on external multi-process atomic write and keeps mutateStore fresh", async () => {
    const home = createTempHome("ocx-multiproc-cache-");
    process.env.OPENCODEX_HOME = home;
    await saveCredential("anthropic", {
      access: "initial-token",
      refresh: "initial-refresh",
      expires: Date.now() + 3_600_000,
      accountId: "acct-1",
    });

    // Warm cache
    expect(getCredential("anthropic")?.access).toBe("initial-token");

    // External process updates auth.json via saveCredential (atomic rename)
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { saveCredential } from "./src/oauth/store.ts";
         await saveCredential("anthropic", {
           access: "external-process-token",
           refresh: "external-refresh",
           expires: Date.now() + 3600000,
           accountId: "acct-1",
         });`,
      ],
      {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, OPENCODEX_HOME: home },
      },
    );
    expect(child.exitCode).toBe(0);

    // Next read in parent process must observe the external write immediately
    expect(getCredential("anthropic")?.access).toBe("external-process-token");

    // Subsequent steady-state read hits cache with 0 readFileSync
    const authPath = getAuthStorePath();
    const readSpy = spyOn(fs, "readFileSync");
    const statSpy = spyOn(fs, "statSync");
    try {
      expect(getCredential("anthropic")?.access).toBe("external-process-token");
      expect(readSpy.mock.calls.filter((c) => c[0] === authPath)).toHaveLength(
        0,
      );
      expect(statSpy.mock.calls.filter((c) => c[0] === authPath)).toHaveLength(
        1,
      );
    } finally {
      readSpy.mockRestore();
      statSpy.mockRestore();
    }

    // mutateStore updates cache on persist so post-write read does 0 readFileSync
    await mutateStore((store) => {
      store.anthropic!.accounts[0]!.credential.access = "mutated-in-proc";
    });
    const postWriteReads = spyOn(fs, "readFileSync");
    try {
      expect(getCredential("anthropic")?.access).toBe("mutated-in-proc");
      expect(
        postWriteReads.mock.calls.filter((c) => c[0] === authPath),
      ).toHaveLength(0);
    } finally {
      postWriteReads.mockRestore();
    }
  });

  test("peekAuthStore remains observe-only without chmod or invalid-config backups", () => {
    const home = createTempHome("ocx-peek-observe-");
    process.env.OPENCODEX_HOME = home;
    mkdirSync(home, { recursive: true });
    const authPath = join(home, "auth.json");
    writeFileSync(authPath, "{corrupt-json", { mode: 0o600 });

    const chmodSpy = spyOn(fs, "chmodSync");
    try {
      expect(peekAuthStore()).toEqual({});
      expect(chmodSpy.mock.calls).toHaveLength(0);
      const backups = readdirSync(home).filter((name) =>
        name.startsWith("auth.json.invalid"),
      );
      expect(backups).toHaveLength(0);
    } finally {
      chmodSpy.mockRestore();
    }
  });
});
