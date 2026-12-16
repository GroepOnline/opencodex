import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { testUnless } from "./helpers/conditional-test";
import * as fs from "node:fs";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getCodexAccountCredential,
  getCodexAccountCredentialFromSnapshot,
  loadCodexAccountRecordSnapshot,
  loadCodexAccountStore,
  markCodexAccountValidated,
  markCodexAccountValidationFailed,
  readCodexAccountRecord,
  readCodexAccountRecordFromSnapshot,
  saveCodexAccountCredential,
  saveCodexAccountCredentialIfGeneration,
  tombstoneCodexAccount,
} from "../src/codex/account-store";
import {
  checkAccountIdCollision,
  readCodexTokens,
  readCodexTokensResult,
} from "../src/codex/auth-collision";
import { isCodexAuthContextUsable } from "../src/codex/auth-context";
import { listCodexAuthAccounts } from "../src/codex/auth-api";
import { clearPoolRotationState } from "../src/codex/pool-rotation";
import { clearAccountQuota, updateAccountQuota } from "../src/codex/quota";
import {
  clearCodexUpstreamHealth,
  clearThreadAccountMap,
  pickAlternateCodexAccount,
  resolveCodexAccountForThreadDetailed,
} from "../src/codex/routing";
import { saveConfig } from "../src/config";
import type { OcxAccountPoolRotationStrategy, OcxConfig } from "../src/types";

let tempDirs: string[] = [];
let previousOpencodexHome: string | undefined;
let previousCodexHome: string | undefined;

function createTempDir(prefix = "ocx-codex-cache-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeCodexAccountStore(
  dir: string,
  count: number,
  now = Date.now(),
): { storePath: string; accountIds: string[]; config: OcxConfig } {
  const storePath = join(dir, "codex-accounts.json");
  const records: Record<string, unknown> = {};
  const codexAccounts: NonNullable<OcxConfig["codexAccounts"]> = [];
  const accountIds: string[] = [];

  for (let idx = 0; idx < count; idx++) {
    const id = `codex-acct-${String(idx + 1).padStart(2, "0")}`;
    accountIds.push(id);
    codexAccounts.push({
      id,
      email: `codex${idx + 1}@example.test`,
      plan: "plus",
      isMain: false,
    });
    records[id] = {
      credential: {
        accessToken: `access-codex-${idx + 1}`,
        refreshToken: `refresh-codex-${idx + 1}`,
        expiresAt: now + 3_600_000,
        chatgptAccountId: `chatgpt-acct-${idx + 1}`,
      },
      generation: 1,
    };
  }

  writeFileSync(storePath, JSON.stringify(records, null, 2) + "\n", {
    mode: 0o600,
  });

  const config: OcxConfig = {
    port: 10100,
    providers: {},
    codexAccountMode: "pool",
    codexAccounts,
    activeCodexAccountId: accountIds[0],
  };

  return { storePath, accountIds, config };
}

function makePoolConfig(
  base: OcxConfig,
  strategy: OcxAccountPoolRotationStrategy,
): OcxConfig {
  return {
    ...base,
    accountPoolStrategy: strategy,
  };
}

describe("Codex account store stat-validated cache and batch snapshots", () => {
  beforeEach(() => {
    previousOpencodexHome = process.env.OPENCODEX_HOME;
    previousCodexHome = process.env.CODEX_HOME;
    tempDirs = [];
    clearThreadAccountMap();
    clearCodexUpstreamHealth();
    clearAccountQuota();
    clearPoolRotationState();
  });

  afterEach(() => {
    clearThreadAccountMap();
    clearCodexUpstreamHealth();
    clearAccountQuota();
    clearPoolRotationState();
    if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousOpencodexHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    for (const dir of tempDirs) {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  const strategies: OcxAccountPoolRotationStrategy[] = [
    "quota",
    "round-robin",
    "fill-first",
  ];

  for (const strategy of strategies) {
    test(`25-account pool routing (${strategy}): <=1 read/1 stat cold, 0 read/0 parse/0 chmod/<=1 stat steady-state & failover`, () => {
      const home = createTempDir(`ocx-codex-${strategy}-`);
      const codexHome = createTempDir(`ocx-codex-cli-${strategy}-`);
      process.env.OPENCODEX_HOME = home;
      process.env.CODEX_HOME = codexHome;

      const now = Date.now();
      const {
        storePath,
        accountIds,
        config: baseConfig,
      } = writeCodexAccountStore(home, 25, now);
      const config = makePoolConfig(baseConfig, strategy);
      // Seed quotas so quota/fill-first evaluate real scores without network calls.
      accountIds.forEach((id, idx) => {
        updateAccountQuota(id, 20 + (idx % 40));
      });

      const readSpy = spyOn(fs, "readFileSync");
      const statSpy = spyOn(fs, "statSync");
      const chmodSpy = spyOn(fs, "chmodSync");
      const parseSpy = spyOn(JSON, "parse");
      const storeCalls = (calls: unknown[][]) =>
        calls.filter((args) => args[0] === storePath).length;

      try {
        // 1. Cold-cache call: at most 1 readFileSync and 1 statSync on codex-accounts.json
        const cold = resolveCodexAccountForThreadDetailed(
          "thread-cold",
          config,
          now,
        );
        expect(cold.status).toBe("selected");
        expect(storeCalls(readSpy.mock.calls)).toBe(1);
        expect(storeCalls(statSpy.mock.calls)).toBe(1);

        // 2. Steady-state call (new unbound thread): 0 readFileSync, 0 JSON.parse, 0 chmodSync, <=1 statSync
        readSpy.mockClear();
        statSpy.mockClear();
        chmodSpy.mockClear();
        parseSpy.mockClear();

        const steady = resolveCodexAccountForThreadDetailed(
          "thread-steady",
          config,
          now,
        );
        expect(steady.status).toBe("selected");
        expect(storeCalls(readSpy.mock.calls)).toBe(0);
        expect(parseSpy.mock.calls.length).toBe(0);
        expect(storeCalls(chmodSpy.mock.calls)).toBe(0);
        expect(storeCalls(statSpy.mock.calls)).toBeLessThanOrEqual(1);

        // 3. Steady-state bound thread reuse: 0 readFileSync, 0 JSON.parse, 0 chmodSync, <=1 statSync
        readSpy.mockClear();
        statSpy.mockClear();
        chmodSpy.mockClear();
        parseSpy.mockClear();

        const bound = resolveCodexAccountForThreadDetailed(
          "thread-steady",
          config,
          now + 1000,
        );
        expect(bound.status).toBe("selected");
        expect(storeCalls(readSpy.mock.calls)).toBe(0);
        expect(parseSpy.mock.calls.length).toBe(0);
        expect(storeCalls(chmodSpy.mock.calls)).toBe(0);
        expect(storeCalls(statSpy.mock.calls)).toBeLessThanOrEqual(1);

        // 4. Steady-state failover alternate: 0 readFileSync, 0 JSON.parse, 0 chmodSync, <=1 statSync
        readSpy.mockClear();
        statSpy.mockClear();
        chmodSpy.mockClear();
        parseSpy.mockClear();

        const selectedId =
          steady.status === "selected" ? steady.accountId : accountIds[0]!;
        const alternate = pickAlternateCodexAccount(config, selectedId, now);
        expect(alternate).toBeTruthy();
        expect(alternate).not.toBe(selectedId);
        expect(storeCalls(readSpy.mock.calls)).toBe(0);
        expect(parseSpy.mock.calls.length).toBe(0);
        expect(storeCalls(chmodSpy.mock.calls)).toBe(0);
        expect(storeCalls(statSpy.mock.calls)).toBeLessThanOrEqual(1);
      } finally {
        readSpy.mockRestore();
        statSpy.mockRestore();
        chmodSpy.mockRestore();
        parseSpy.mockRestore();
      }
    });
  }

  test("listCodexAuthAccounts, checkAccountIdCollision, and isCodexAuthContextUsable validate the store at most once", async () => {
    const home = createTempDir("ocx-codex-batch-");
    const codexHome = createTempDir("ocx-codex-batch-cli-");
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = codexHome;

    const now = Date.now();
    const { storePath, accountIds, config } = writeCodexAccountStore(
      home,
      25,
      now,
    );
    saveConfig(config);
    // Pre-populate fresh quotas so listCodexAuthAccounts skips network fetches.
    accountIds.forEach((id) => {
      updateAccountQuota(id, 30);
    });

    const readSpy = spyOn(fs, "readFileSync");
    const statSpy = spyOn(fs, "statSync");
    const chmodSpy = spyOn(fs, "chmodSync");
    const parseSpy = spyOn(JSON, "parse");
    const storeCalls = (calls: unknown[][]) =>
      calls.filter((args) => args[0] === storePath).length;

    try {
      // Cold listCodexAuthAccounts: reads codex-accounts.json at most once
      const accounts = await listCodexAuthAccounts(config, false);
      expect(accounts.length).toBe(26); // __main__ + 25 pool accounts
      expect(storeCalls(readSpy.mock.calls)).toBe(1);
      expect(storeCalls(statSpy.mock.calls)).toBe(1);

      // Steady-state listCodexAuthAccounts: 0 readFileSync, 0 JSON.parse, 0 chmodSync, 1 statSync
      readSpy.mockClear();
      statSpy.mockClear();
      chmodSpy.mockClear();
      parseSpy.mockClear();

      const accounts2 = await listCodexAuthAccounts(config, false);
      expect(accounts2.length).toBe(26);
      expect(storeCalls(readSpy.mock.calls)).toBe(0);
      expect(parseSpy.mock.calls.length).toBe(0);
      expect(storeCalls(chmodSpy.mock.calls)).toBe(0);
      expect(storeCalls(statSpy.mock.calls)).toBe(1);

      // Steady-state checkAccountIdCollision: 0 readFileSync on codex-accounts.json, 1 statSync
      readSpy.mockClear();
      statSpy.mockClear();
      chmodSpy.mockClear();

      const collision = checkAccountIdCollision(
        "chatgpt-acct-25",
        "codex25@example.test",
        "plus",
      );
      expect(collision.collision).toBe(true);
      expect(storeCalls(readSpy.mock.calls)).toBe(0);
      expect(storeCalls(chmodSpy.mock.calls)).toBe(0);
      expect(storeCalls(statSpy.mock.calls)).toBe(1);

      // Steady-state isCodexAuthContextUsable: 0 readFileSync, 0 JSON.parse, 0 chmodSync, 1 statSync
      readSpy.mockClear();
      statSpy.mockClear();
      chmodSpy.mockClear();
      parseSpy.mockClear();

      const usable = isCodexAuthContextUsable(
        {
          kind: "pool",
          accountId: accountIds[0]!,
          generation: 1,
          accessToken: "access-codex-1",
          chatgptAccountId: "chatgpt-acct-1",
        },
        config,
      );
      expect(usable).toBe(true);
      expect(storeCalls(readSpy.mock.calls)).toBe(0);
      expect(parseSpy.mock.calls.length).toBe(0);
      expect(storeCalls(chmodSpy.mock.calls)).toBe(0);
      expect(storeCalls(statSpy.mock.calls)).toBe(1);
    } finally {
      readSpy.mockRestore();
      statSpy.mockRestore();
      chmodSpy.mockRestore();
      parseSpy.mockRestore();
    }
  });

  test("mutating returned credentials or records does not corrupt cached state", () => {
    const home = createTempDir("ocx-codex-isolation-");
    process.env.OPENCODEX_HOME = home;
    saveCodexAccountCredential("acct-iso", {
      accessToken: "orig-access",
      refreshToken: "orig-refresh",
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: "orig-chatgpt",
    });

    const store = loadCodexAccountStore();
    store["acct-iso"]!.accessToken = "mutated-store";

    const cred = getCodexAccountCredential("acct-iso")!;
    expect(cred.accessToken).toBe("orig-access");
    cred.accessToken = "mutated-cred";

    const record = readCodexAccountRecord("acct-iso")!;
    expect(record.credential?.accessToken).toBe("orig-access");
    record.generation = 999;
    record.credential!.accessToken = "mutated-record";

    const snapshot = loadCodexAccountRecordSnapshot();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot["acct-iso"])).toBe(true);
    expect(Object.isFrozen(snapshot["acct-iso"]?.credential)).toBe(true);

    const snapCred = getCodexAccountCredentialFromSnapshot(
      snapshot,
      "acct-iso",
    )!;
    snapCred.accessToken = "mutated-snap-cred";

    const snapRecord = readCodexAccountRecordFromSnapshot(
      snapshot,
      "acct-iso",
    )!;
    snapRecord.credential!.accessToken = "mutated-snap-record";

    expect(getCodexAccountCredential("acct-iso")?.accessToken).toBe(
      "orig-access",
    );
    expect(readCodexAccountRecord("acct-iso")?.generation).toBe(1);
  });

  test("invalidates cache on OPENCODEX_HOME change, file deletion, and corrupt JSON backup", () => {
    const homeA = createTempDir("ocx-codex-home-a-");
    const homeB = createTempDir("ocx-codex-home-b-");

    process.env.OPENCODEX_HOME = homeA;
    saveCodexAccountCredential("acct-1", {
      accessToken: "token-a",
      refreshToken: "ref-a",
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: "chatgpt-a",
    });
    expect(getCodexAccountCredential("acct-1")?.accessToken).toBe("token-a");

    // Switch OPENCODEX_HOME -> cache switches cleanly
    process.env.OPENCODEX_HOME = homeB;
    saveCodexAccountCredential("acct-1", {
      accessToken: "token-b",
      refreshToken: "ref-b",
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: "chatgpt-b",
    });
    expect(getCodexAccountCredential("acct-1")?.accessToken).toBe("token-b");

    // Delete codex-accounts.json -> returns empty store
    const storePathB = join(homeB, "codex-accounts.json");
    rmSync(storePathB, { force: true });
    expect(getCodexAccountCredential("acct-1")).toBeNull();
    expect(loadCodexAccountStore()).toEqual({});

    // Corrupt JSON -> backs up invalid file and returns empty store
    writeFileSync(storePathB, "{not-valid-json", { mode: 0o600 });
    expect(loadCodexAccountStore()).toEqual({});
    const backups = readdirSync(homeB).filter((name) =>
      name.startsWith("codex-accounts.json.invalid"),
    );
    expect(backups.length).toBeGreaterThanOrEqual(1);
  });

  testUnless(
    process.platform === "win32",
    "avoids redundant home chmods and repairs permissions after an atomic replacement",
    () => {
      const home = createTempDir("ocx-codex-perms-");
      process.env.OPENCODEX_HOME = home;
      fs.chmodSync(home, 0o700);
      const chmod = spyOn(fs, "chmodSync");
      try {
        expect(loadCodexAccountStore()).toEqual({});
        expect(loadCodexAccountStore()).toEqual({});
        const { storePath } = writeCodexAccountStore(home, 1);
        expect(Object.keys(loadCodexAccountStore())).toHaveLength(1);

        function replaceStore() {
          const next = join(home, "replacement");
          fs.copyFileSync(storePath, next);
          fs.chmodSync(next, 0o644);
          fs.renameSync(next, storePath);
        }

        replaceStore();
        expect(Object.keys(loadCodexAccountStore())).toHaveLength(1);
        expect(fs.statSync(storePath).mode & 0o777).toBe(0o600);
        expect(chmod.mock.calls.filter(([p]) => p === home)).toHaveLength(0);

        // Directory permissions can drift on the same inode.
        fs.chmodSync(home, 0o755);
        replaceStore();
        expect(Object.keys(loadCodexAccountStore())).toHaveLength(1);
        expect(fs.statSync(home).mode & 0o777).toBe(0o700);
        expect(fs.statSync(storePath).mode & 0o777).toBe(0o600);
      } finally {
        chmod.mockRestore();
      }
    },
  );

  test("transient unreadable file does not trigger backupInvalidConfig and blocks mutations", () => {
    const home = createTempDir("ocx-codex-unreadable-");
    process.env.OPENCODEX_HOME = home;
    const { storePath } = writeCodexAccountStore(home, 2);
    const read = fs.readFileSync;
    const before = read(storePath, "utf-8");
    const unavailable = Object.assign(new Error("store unavailable"), {
      code: "ENOENT",
    });
    const failedRead = spyOn(fs, "readFileSync").mockImplementation(((
      ...args: Parameters<typeof read>
    ) => {
      if (args[0] === storePath) throw unavailable;
      return read(...args);
    }) as typeof read);

    try {
      expect(loadCodexAccountStore()).toEqual({});
      expect(
        readdirSync(home).filter((file) =>
          file.startsWith("codex-accounts.json.invalid-"),
        ),
      ).toHaveLength(0);

      unavailable.code = "EIO";
      expect(() =>
        saveCodexAccountCredential("codex-acct-01", {
          accessToken: "should-not-write",
          refreshToken: "should-not-write",
          expiresAt: Date.now() + 3_600_000,
          chatgptAccountId: "chatgpt-acct-1",
        }),
      ).toThrow("Cannot update the Codex account store after a failed read");
      expect(() => markCodexAccountValidated("codex-acct-01")).toThrow(
        "Cannot update the Codex account store after a failed read",
      );
      expect(() =>
        markCodexAccountValidationFailed("codex-acct-01", "err"),
      ).toThrow("Cannot update the Codex account store after a failed read");
      expect(() =>
        saveCodexAccountCredentialIfGeneration("codex-acct-01", 1, {
          accessToken: "should-not-write",
          refreshToken: "should-not-write",
          expiresAt: Date.now() + 3_600_000,
          chatgptAccountId: "chatgpt-acct-1",
        }),
      ).toThrow("Cannot update the Codex account store after a failed read");
      expect(() => tombstoneCodexAccount("codex-acct-01")).toThrow(
        "Cannot update the Codex account store after a failed read",
      );
    } finally {
      failedRead.mockRestore();
    }

    expect(read(storePath, "utf-8")).toBe(before);
    expect(Object.keys(loadCodexAccountStore())).toHaveLength(2);
  });

  test("mutations refresh the cache immediately and external multi-process writes invalidate it", () => {
    const home = createTempDir("ocx-codex-multiproc-");
    process.env.OPENCODEX_HOME = home;
    const storePath = join(home, "codex-accounts.json");

    saveCodexAccountCredential("acct-1", {
      accessToken: "initial-token",
      refreshToken: "initial-refresh",
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: "chatgpt-1",
    });

    // Post-write read hits cache with 0 readFileSync
    const postSaveReads = spyOn(fs, "readFileSync");
    try {
      expect(getCodexAccountCredential("acct-1")?.accessToken).toBe(
        "initial-token",
      );
      expect(
        postSaveReads.mock.calls.filter((c) => c[0] === storePath),
      ).toHaveLength(0);
    } finally {
      postSaveReads.mockRestore();
    }

    // markCodexAccountValidated refreshes cache
    markCodexAccountValidated("acct-1", 12345);
    const postValidateReads = spyOn(fs, "readFileSync");
    try {
      const rec = readCodexAccountRecord("acct-1");
      expect(rec?.lastCodexValidationStatus).toBe("ok");
      expect(rec?.lastCodexValidatedAt).toBe(12345);
      expect(
        postValidateReads.mock.calls.filter((c) => c[0] === storePath),
      ).toHaveLength(0);
    } finally {
      postValidateReads.mockRestore();
    }

    // External process updates codex-accounts.json via saveCodexAccountCredential
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { saveCodexAccountCredential } from "./src/codex/account-store.ts";
         saveCodexAccountCredential("acct-1", {
           accessToken: "external-process-token",
           refreshToken: "external-refresh",
           expiresAt: Date.now() + 3600000,
           chatgptAccountId: "chatgpt-1",
         });`,
      ],
      {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, OPENCODEX_HOME: home },
      },
    );
    expect(child.exitCode).toBe(0);

    // Next read observes external write immediately
    expect(getCodexAccountCredential("acct-1")?.accessToken).toBe(
      "external-process-token",
    );

    // Subsequent steady-state read hits cache with 0 readFileSync and 1 statSync
    const readSpy = spyOn(fs, "readFileSync");
    const statSpy = spyOn(fs, "statSync");
    try {
      expect(getCodexAccountCredential("acct-1")?.accessToken).toBe(
        "external-process-token",
      );
      expect(readSpy.mock.calls.filter((c) => c[0] === storePath)).toHaveLength(
        0,
      );
      expect(statSpy.mock.calls.filter((c) => c[0] === storePath)).toHaveLength(
        1,
      );
    } finally {
      readSpy.mockRestore();
      statSpy.mockRestore();
    }

    // Tombstone refreshes cache so subsequent read observes deletion with 0 readFileSync
    tombstoneCodexAccount("acct-1");
    const postTombstoneReads = spyOn(fs, "readFileSync");
    try {
      expect(getCodexAccountCredential("acct-1")).toBeNull();
      expect(
        postTombstoneReads.mock.calls.filter((c) => c[0] === storePath),
      ).toHaveLength(0);
    } finally {
      postTombstoneReads.mockRestore();
    }
  });

  test("readCodexTokensResult caches ~/.codex/auth.json with stat fingerprints and clone isolation", () => {
    const codexHomeA = createTempDir("ocx-codex-tokens-a-");
    const codexHomeB = createTempDir("ocx-codex-tokens-b-");
    process.env.CODEX_HOME = codexHomeA;
    const authPathA = join(codexHomeA, "auth.json");

    expect(readCodexTokensResult()).toEqual({ status: "missing" });

    writeFileSync(
      authPathA,
      JSON.stringify({
        tokens: {
          access_token: "main-token-1",
          account_id: "main-acct-1",
        },
      }),
      { mode: 0o600 },
    );

    const readSpy = spyOn(fs, "readFileSync");
    const statSpy = spyOn(fs, "statSync");
    const parseSpy = spyOn(JSON, "parse");
    const authCalls = (calls: unknown[][]) =>
      calls.filter((args) => args[0] === authPathA).length;

    try {
      // Cold read: 1 readFileSync, 1 statSync
      const first = readCodexTokensResult();
      expect(first).toEqual({
        status: "ok",
        tokens: {
          access_token: "main-token-1",
          account_id: "main-acct-1",
          id_token: undefined,
        },
      });
      expect(authCalls(readSpy.mock.calls)).toBe(1);
      expect(authCalls(statSpy.mock.calls)).toBe(1);

      // Mutate returned tokens to verify clone isolation
      if (first.status === "ok") {
        first.tokens.access_token = "mutated-main-token";
      }

      // Steady-state read: 0 readFileSync, 0 JSON.parse, 1 statSync
      readSpy.mockClear();
      statSpy.mockClear();
      parseSpy.mockClear();

      const second = readCodexTokens();
      expect(second?.access_token).toBe("main-token-1");
      expect(authCalls(readSpy.mock.calls)).toBe(0);
      expect(parseSpy.mock.calls.length).toBe(0);
      expect(authCalls(statSpy.mock.calls)).toBe(1);

      // Atomic replacement invalidates cache immediately
      const next = join(codexHomeA, "auth.json.tmp");
      writeFileSync(
        next,
        JSON.stringify({
          tokens: {
            access_token: "main-token-2",
            account_id: "main-acct-2",
          },
        }),
        { mode: 0o600 },
      );
      fs.renameSync(next, authPathA);

      readSpy.mockClear();
      expect(readCodexTokens()?.access_token).toBe("main-token-2");
      expect(authCalls(readSpy.mock.calls)).toBe(1);

      // Invalid JSON returns invalid and is cached until changed
      writeFileSync(authPathA, "{broken-json", { mode: 0o600 });
      expect(readCodexTokensResult()).toEqual({ status: "invalid" });
      readSpy.mockClear();
      expect(readCodexTokensResult()).toEqual({ status: "invalid" });
      expect(authCalls(readSpy.mock.calls)).toBe(0);

      // Deletion returns missing
      rmSync(authPathA, { force: true });
      expect(readCodexTokensResult()).toEqual({ status: "missing" });

      // CODEX_HOME switch loads the new path
      process.env.CODEX_HOME = codexHomeB;
      writeFileSync(
        join(codexHomeB, "auth.json"),
        JSON.stringify({
          tokens: {
            access_token: "main-token-b",
            account_id: "main-acct-b",
          },
        }),
        { mode: 0o600 },
      );
      expect(readCodexTokens()?.access_token).toBe("main-token-b");
    } finally {
      readSpy.mockRestore();
      statSpy.mockRestore();
      parseSpy.mockRestore();
    }
  });
});
