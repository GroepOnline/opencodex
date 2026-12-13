import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFile } from "../src/config";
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
import type { OAuthCredentials } from "../src/oauth/types";

const repoRoot = dirname(
  fileURLToPath(new URL("../package.json", import.meta.url)),
);

const cred = (over: Partial<OAuthCredentials> = {}): OAuthCredentials => ({
  access: "access-1",
  refresh: "refresh-1",
  expires: Date.now() + 3_600_000,
  accountId: "acct-1",
  email: "one@example.test",
  ...over,
});

describe("OAuth store stat-validated cache", () => {
  let prevHome: string | undefined;
  let tempDirs: string[] = [];

  function makeTempHome(prefix = "ocx-store-cache-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    prevHome = process.env.OPENCODEX_HOME;
    tempDirs = [];
    process.env.OPENCODEX_HOME = makeTempHome();
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = prevHome;
    for (const dir of tempDirs) {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  test("steady-state reads perform zero readFileSync, zero JSON.parse, and zero chmodSync calls", async () => {
    await saveCredential(
      "anthropic",
      cred({ access: "cached-access", accountId: "acct-a" }),
    );
    const accountId = getAccountSet("anthropic")!.activeAccountId;

    const readSpy = spyOn(fs, "readFileSync");
    const chmodSpy = spyOn(fs, "chmodSync");
    const parseSpy = spyOn(JSON, "parse");
    try {
      for (let i = 0; i < 10; i += 1) {
        expect(getAccountSet("anthropic")?.activeAccountId).toBe(accountId);
        expect(listAccounts("anthropic")).toHaveLength(1);
        expect(getAccountCredential("anthropic", accountId)?.access).toBe(
          "cached-access",
        );
        expect(getCredential("anthropic")?.access).toBe("cached-access");
        expect(loadAuthStore().anthropic?.activeAccountId).toBe(accountId);
      }
      expect(readSpy.mock.calls.length).toBe(0);
      expect(chmodSpy.mock.calls.length).toBe(0);
      expect(parseSpy.mock.calls.length).toBe(0);
    } finally {
      readSpy.mockRestore();
      chmodSpy.mockRestore();
      parseSpy.mockRestore();
    }
  });

  test("first load from an existing uncached file hardens once, then subsequent reads hit cache", () => {
    const authPath = getAuthStorePath();
    mkdirSync(dirname(authPath), { recursive: true, mode: 0o700 });
    writeFileSync(
      authPath,
      JSON.stringify({
        anthropic: {
          activeAccountId: "a1",
          accounts: [{ id: "a1", credential: cred({ access: "disk-access" }) }],
        },
      }),
    );

    // Cold read: loads and hardens once.
    expect(getCredential("anthropic")?.access).toBe("disk-access");

    const readSpy = spyOn(fs, "readFileSync");
    const chmodSpy = spyOn(fs, "chmodSync");
    const parseSpy = spyOn(JSON, "parse");
    try {
      expect(getAccountSet("anthropic")?.activeAccountId).toBe("a1");
      expect(listAccounts("anthropic")[0]?.credential.access).toBe(
        "disk-access",
      );
      expect(getAccountCredential("anthropic", "a1")?.access).toBe(
        "disk-access",
      );
      expect(getCredential("anthropic")?.access).toBe("disk-access");

      expect(readSpy.mock.calls.length).toBe(0);
      expect(chmodSpy.mock.calls.length).toBe(0);
      expect(parseSpy.mock.calls.length).toBe(0);
    } finally {
      readSpy.mockRestore();
      chmodSpy.mockRestore();
      parseSpy.mockRestore();
    }
  });

  test("switching OPENCODEX_HOME never serves stale data from another directory", async () => {
    const homeA = makeTempHome("ocx-home-a-");
    const homeB = makeTempHome("ocx-home-b-");

    process.env.OPENCODEX_HOME = homeA;
    await saveCredential(
      "anthropic",
      cred({ access: "access-from-A", accountId: "acct-a" }),
    );
    expect(getCredential("anthropic")?.access).toBe("access-from-A");

    process.env.OPENCODEX_HOME = homeB;
    expect(getCredential("anthropic")).toBeNull();
    await saveCredential(
      "anthropic",
      cred({ access: "access-from-B", accountId: "acct-b" }),
    );
    expect(getCredential("anthropic")?.access).toBe("access-from-B");

    process.env.OPENCODEX_HOME = homeA;
    expect(getCredential("anthropic")?.access).toBe("access-from-A");
  });

  test("saveCredential, saveAccountCredential, atomicWriteFile, and external process writes invalidate immediately", async () => {
    await saveCredential(
      "anthropic",
      cred({ access: "v1", accountId: "acct-1" }),
    );
    const id = getAccountSet("anthropic")!.activeAccountId;
    expect(getAccountCredential("anthropic", id)?.access).toBe("v1");

    // saveAccountCredential updates immediately
    await saveAccountCredential(
      "anthropic",
      id,
      cred({ access: "v2", accountId: "acct-1" }),
    );
    expect(getAccountCredential("anthropic", id)?.access).toBe("v2");

    // atomicWriteFile replaces inode and invalidates immediately
    const authPath = getAuthStorePath();
    atomicWriteFile(
      authPath,
      JSON.stringify({
        anthropic: {
          activeAccountId: id,
          accounts: [
            {
              id,
              credential: cred({ access: "v3-atomic", accountId: "acct-1" }),
            },
          ],
        },
      }) + "\n",
    );
    expect(getAccountCredential("anthropic", id)?.access).toBe("v3-atomic");

    // External process (simulating `ocx login` or peer refresh) invalidates immediately
    const writerScript = `
      import { saveCredential } from "./src/oauth/store.ts";
      await saveCredential("anthropic", {
        access: "v4-external-process",
        refresh: "refresh-external",
        expires: Date.now() + 3_600_000,
        accountId: "acct-1",
        email: "one@example.test",
      });
    `;
    const child = Bun.spawn([process.execPath, "--eval", writerScript], {
      cwd: repoRoot,
      env: { ...process.env, OPENCODEX_HOME: process.env.OPENCODEX_HOME! },
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await child.exited;
    expect(exitCode).toBe(0);

    expect(getAccountCredential("anthropic", id)?.access).toBe(
      "v4-external-process",
    );
  });

  test("deleting auth.json clears the cache and returns empty results without throwing", async () => {
    await saveCredential(
      "cursor",
      cred({ access: "cursor-v1", accountId: "c-1" }),
    );
    const id = getAccountSet("cursor")!.activeAccountId;
    expect(getAccountCredential("cursor", id)?.access).toBe("cursor-v1");

    unlinkSync(getAuthStorePath());

    expect(getAccountSet("cursor")).toBeNull();
    expect(listAccounts("cursor")).toEqual([]);
    expect(getAccountCredential("cursor", id)).toBeNull();
    expect(getCredential("cursor")).toBeNull();
    expect(loadAuthStore()).toEqual({});

    // Re-creating auth.json afterwards reloads cleanly
    await saveCredential(
      "cursor",
      cred({ access: "cursor-v2", accountId: "c-2" }),
    );
    expect(getCredential("cursor")?.access).toBe("cursor-v2");
  });

  test("corrupt JSON clears the cache, backs up the invalid file, and falls back to empty store", async () => {
    await saveCredential("xai", cred({ access: "good-xai", accountId: "x-1" }));
    expect(getCredential("xai")?.access).toBe("good-xai");

    const authPath = getAuthStorePath();
    atomicWriteFile(authPath, "{ this is not valid json");

    expect(getCredential("xai")).toBeNull();
    expect(getAccountSet("xai")).toBeNull();
    expect(listAccounts("xai")).toEqual([]);

    const files = readdirSync(dirname(authPath));
    expect(files.some((f) => f.startsWith("auth.json.invalid-"))).toBe(true);
  });

  test("defensive clones isolate cached store from caller mutations", async () => {
    await saveCredential(
      "kiro",
      cred({
        access: "kiro-original",
        accountId: "kiro-1",
        kiro: {
          profileArn: "arn-1",
          apiRegion: "us-east-1",
          clientSecret: "secret-1",
        },
      }),
    );
    const id = getAccountSet("kiro")!.activeAccountId;

    // Mutate result of loadAuthStore
    const fullStore = loadAuthStore();
    fullStore.kiro!.activeAccountId = "mutated";
    fullStore.kiro!.accounts[0]!.credential.access = "mutated-access";
    fullStore.kiro!.accounts[0]!.credential.kiro!.clientSecret =
      "mutated-secret";
    fullStore.kiro!.accounts.push({
      id: "injected",
      credential: cred({ access: "injected" }),
    });
    delete fullStore.kiro;

    // Mutate result of getAccountSet
    const set = getAccountSet("kiro")!;
    set.activeAccountId = "mutated-set";
    set.accounts[0]!.credential.access = "mutated-set-access";
    set.accounts[0]!.credential.kiro!.apiRegion = "eu-central-1";
    set.accounts.length = 0;

    // Mutate result of listAccounts
    const accounts = listAccounts("kiro");
    accounts[0]!.alias = "mutated-alias";
    accounts[0]!.credential.access = "mutated-list-access";
    accounts.pop();

    // Mutate result of getAccountCredential and getCredential
    const acctCred = getAccountCredential("kiro", id)!;
    acctCred.access = "mutated-acct-cred";
    acctCred.kiro!.profileArn = "mutated-arn";

    const activeCred = getCredential("kiro")!;
    activeCred.access = "mutated-active-cred";
    activeCred.kiro!.clientSecret = "mutated-active-secret";

    // Subsequent reads must still reflect the original untouched cached state (and still hit cache)
    const readSpy = spyOn(fs, "readFileSync");
    try {
      const freshSet = getAccountSet("kiro")!;
      expect(freshSet.activeAccountId).toBe(id);
      expect(freshSet.accounts).toHaveLength(1);
      expect(freshSet.accounts[0]!.alias).toBeUndefined();
      expect(freshSet.accounts[0]!.credential.access).toBe("kiro-original");
      expect(freshSet.accounts[0]!.credential.kiro).toEqual({
        profileArn: "arn-1",
        apiRegion: "us-east-1",
        clientSecret: "secret-1",
      });
      expect(readSpy.mock.calls.length).toBe(0);
    } finally {
      readSpy.mockRestore();
    }
  });

  test("mutateStore always reads fresh state from disk under lock", async () => {
    await saveCredential(
      "anthropic",
      cred({ access: "initial", accountId: "acct-1" }),
    );
    // Warm the cache
    expect(getCredential("anthropic")?.access).toBe("initial");

    const readSpy = spyOn(fs, "readFileSync");
    try {
      await mutateStore((store) => {
        expect(store.anthropic?.accounts[0]?.credential.access).toBe("initial");
        store.anthropic!.accounts[0]!.alias = "updated-under-lock";
      });
      // mutateStore must have read auth.json from disk (not served from cache)
      const authReads = readSpy.mock.calls.filter((call) =>
        String(call[0]).endsWith("auth.json"),
      );
      expect(authReads.length).toBeGreaterThanOrEqual(1);
    } finally {
      readSpy.mockRestore();
    }

    expect(listAccounts("anthropic")[0]?.alias).toBe("updated-under-lock");
  });

  test("peekAuthStore remains observe-only without chmod or corrupt-file backup", () => {
    const authPath = getAuthStorePath();
    mkdirSync(dirname(authPath), { recursive: true, mode: 0o700 });
    writeFileSync(authPath, "{corrupt");

    const chmodSpy = spyOn(fs, "chmodSync");
    try {
      expect(peekAuthStore()).toEqual({});
      expect(chmodSpy.mock.calls.length).toBe(0);
    } finally {
      chmodSpy.mockRestore();
    }

    // Corrupt file should still be in place without a backup created by peekAuthStore
    expect(existsSync(authPath)).toBe(true);
    const files = readdirSync(dirname(authPath));
    expect(files).toEqual(["auth.json"]);
  });
});
