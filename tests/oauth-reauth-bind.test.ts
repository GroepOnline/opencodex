import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { saveConfig } from "../src/config";
import {
  resetHardenedStateForTests,
  setAsyncIcaclsRunnerForTests,
  setPlatformForTests,
} from "../src/lib/windows-secret-acl";
import { OAUTH_PROVIDERS, runLogin } from "../src/oauth";
import {
  getAccountCredential,
  getAccountSet,
  saveCredential,
  type WrittenAccountOwnership,
} from "../src/oauth/store";
import {
  createKiroCliSessionTransactionLock,
  getKiroCliSessionTransactionLockPath,
} from "../src/oauth/kiro-login-lock";
import { OAuthSqliteTransactionLockError } from "../src/oauth/sqlite-lock";
import type { OAuthController, OAuthCredentials } from "../src/oauth/types";
import { handleManagementAPI } from "../src/server/management-api";
import type { OcxConfig } from "../src/types";

const TEST_DIR = join(import.meta.dir, ".tmp-oauth-reauth-bind");
const previousHome = process.env.OPENCODEX_HOME;
const previousUserHome = process.env.HOME;
const previousLocalAppData = process.env.LOCALAPPDATA;
const previousUserProfile = process.env.USERPROFILE;

function config(): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "openai",
    openaiProviderTierVersion: 2,
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      },
      xai: {
        adapter: "openai-completions",
        baseUrl: "https://api.x.ai/v1",
        authMode: "oauth",
      },
    },
  };
}

beforeEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
  mkdirSync(TEST_DIR, { recursive: true });
  process.env.OPENCODEX_HOME = join(TEST_DIR, "ocx");
  process.env.HOME = join(TEST_DIR, "home");
  process.env.LOCALAPPDATA = join(TEST_DIR, "home", "AppData", "Local");
  process.env.USERPROFILE = join(TEST_DIR, "home");
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousUserHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousUserHome;
  if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = previousLocalAppData;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("OAuth account-scoped reauth", () => {
  test("POST /api/oauth/login rejects unknown accountId", async () => {
    const cfg = config();
    const req = new Request("http://localhost/api/oauth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "xai",
        accountId: "missing-slot",
        reauth: true,
      }),
    });
    const resp = await handleManagementAPI(req, new URL(req.url), cfg);
    expect(resp?.status).toBe(404);
    expect(await resp?.json()).toEqual({ error: "Unknown account for reauth" });
  });

  test("runLogin reauthAccountId refuses identity mismatch", async () => {
    await saveCredential("xai", {
      access: "a1",
      refresh: "r1",
      expires: Date.now() + 60_000,
      email: "slot-a@example.test",
      accountId: "acct-a",
    });
    const slotId = getAccountSet("xai")!.activeAccountId;
    const original = OAUTH_PROVIDERS.xai.login;
    OAUTH_PROVIDERS.xai.login = async () => ({
      access: "a2",
      refresh: "r2",
      expires: Date.now() + 60_000,
      email: "other@example.test",
      accountId: "acct-other",
    });
    try {
      await expect(
        runLogin("xai", {} as OAuthController, { reauthAccountId: slotId }),
      ).rejects.toThrow(/does not match the selected account/);
    } finally {
      OAUTH_PROVIDERS.xai.login = original;
    }
    expect(getAccountCredential("xai", slotId)?.access).toBe("a1");
  });

  test("runLogin reauthAccountId refreshes the same slot on identity match", async () => {
    await saveCredential("xai", {
      access: "a1",
      refresh: "r1",
      expires: Date.now() + 60_000,
      email: "slot-a@example.test",
      accountId: "acct-a",
    });
    const slotId = getAccountSet("xai")!.activeAccountId;
    const original = OAUTH_PROVIDERS.xai.login;
    OAUTH_PROVIDERS.xai.login = async () => ({
      access: "a2",
      refresh: "r2",
      expires: Date.now() + 60_000,
      email: "slot-a@example.test",
      accountId: "acct-a",
    });
    try {
      await runLogin("xai", {} as OAuthController, { reauthAccountId: slotId });
    } finally {
      OAUTH_PROVIDERS.xai.login = original;
    }
    expect(getAccountCredential("xai", slotId)?.access).toBe("a2");
    expect(getAccountSet("xai")?.accounts).toHaveLength(1);
  });

  test("forced Kiro add-account preserves a legacy identity-less account", async () => {
    await saveCredential("kiro", {
      access: "legacy-access",
      refresh: "legacy-refresh",
      expires: Date.now() + 60_000,
      source: "local-cli",
    });
    const original = OAUTH_PROVIDERS.kiro.login;
    OAUTH_PROVIDERS.kiro.login = async () => ({
      access: "identified-access",
      refresh: "identified-refresh",
      expires: Date.now() + 60_000,
      accountId: "arn:aws:codewhisperer:us-east-1:123456789012:profile/new",
      source: "local-cli",
    });
    try {
      await runLogin("kiro", {} as OAuthController, { forceLogin: true });
    } finally {
      OAUTH_PROVIDERS.kiro.login = original;
    }

    const set = getAccountSet("kiro")!;
    expect(set.accounts).toHaveLength(2);
    expect(
      set.accounts.some(
        (account) => account.credential.access === "legacy-access",
      ),
    ).toBe(true);
    expect(getAccountCredential("kiro", set.activeAccountId)?.access).toBe(
      "identified-access",
    );
  });

  test("non-force Kiro login upgrades a legacy identity-less slot in place", async () => {
    await saveCredential("kiro", {
      access: "legacy-access",
      refresh: "legacy-refresh",
      expires: Date.now() + 60_000,
      source: "local-cli",
    });
    const legacySlotId = getAccountSet("kiro")!.activeAccountId;
    const original = OAUTH_PROVIDERS.kiro.login;
    OAUTH_PROVIDERS.kiro.login = async () => ({
      access: "identified-access",
      refresh: "identified-refresh",
      expires: Date.now() + 60_000,
      accountId:
        "arn:aws:codewhisperer:us-east-1:123456789012:profile/existing",
      source: "local-cli",
    });
    try {
      await runLogin("kiro", {} as OAuthController);
    } finally {
      OAUTH_PROVIDERS.kiro.login = original;
    }

    const set = getAccountSet("kiro")!;
    expect(set.accounts).toHaveLength(1);
    expect(set.activeAccountId).toBe(legacySlotId);
    expect(getAccountCredential("kiro", legacySlotId)?.access).toBe(
      "identified-access",
    );
  });

  test("forced Kiro external login starts inside the provider transaction lock", async () => {
    const original = OAUTH_PROVIDERS.kiro.login;
    const events: string[] = [];
    const held = await createKiroCliSessionTransactionLock({
      waitTimeoutMs: 0,
    }).acquire();
    OAUTH_PROVIDERS.kiro.login = async () => {
      events.push("external-login");
      return {
        access: "external-access",
        refresh: "external-refresh",
        expires: Date.now() + 60_000,
        accountId:
          "arn:aws:codewhisperer:us-east-1:123456789012:profile/external",
        email: "external@example.test",
        source: "local-cli",
      };
    };
    try {
      const pending = runLogin("kiro", {} as OAuthController, {
        forceLogin: true,
      });
      await Bun.sleep(25);
      expect(events).toEqual([]);
      held.release();
      await pending;
      expect(events).toEqual(["external-login"]);
    } finally {
      held.release();
      OAUTH_PROVIDERS.kiro.login = original;
    }
  });

  test("Kiro CLI transaction lock is resource-scoped across OCX homes", async () => {
    const externalPath = getKiroCliSessionTransactionLockPath();
    const held = await createKiroCliSessionTransactionLock({
      waitTimeoutMs: 0,
    }).acquire();
    try {
      process.env.OPENCODEX_HOME = join(TEST_DIR, "other-ocx-home");
      expect(getKiroCliSessionTransactionLockPath()).toBe(externalPath);
      await Bun.sleep(130);
      await expect(
        createKiroCliSessionTransactionLock({ waitTimeoutMs: 0 }).acquire(),
      ).rejects.toBeInstanceOf(OAuthSqliteTransactionLockError);
    } finally {
      held.release();
    }
    const acquired = await createKiroCliSessionTransactionLock({
      waitTimeoutMs: 0,
    }).acquire();
    acquired.release();
  });

  test("Kiro CLI transaction lock database is created with private permissions", async () => {
    const lockPath = getKiroCliSessionTransactionLockPath();
    const acquired = await createKiroCliSessionTransactionLock({
      waitTimeoutMs: 0,
    }).acquire();
    try {
      if (process.platform !== "win32") {
        expect(statSync(lockPath).mode & 0o777).toBe(0o600);
      }
    } finally {
      acquired.release();
    }
  });

  test("Kiro CLI transaction lock hardens the Windows ACL before use", async () => {
    const lockPath = getKiroCliSessionTransactionLockPath();
    const previousUsername = process.env.USERNAME;
    const previousUserDomain = process.env.USERDOMAIN;
    const icaclsCalls: string[][] = [];
    process.env.USERNAME = "fixture-user";
    delete process.env.USERDOMAIN;
    resetHardenedStateForTests();
    setPlatformForTests("win32");
    setAsyncIcaclsRunnerForTests(async (args) => {
      icaclsCalls.push(args);
      return { success: true, exitCode: 0, timedOut: false, stdout: "" };
    });
    try {
      const acquired = await createKiroCliSessionTransactionLock({
        waitTimeoutMs: 0,
      }).acquire();
      try {
        expect(icaclsCalls.map((args) => args[1])).toEqual([
          "/grant:r",
          "/inheritance:r",
          "/remove:g",
        ]);
        expect(icaclsCalls.every((args) => args[0] === lockPath)).toBe(true);
      } finally {
        acquired.release();
      }
    } finally {
      setPlatformForTests(null);
      setAsyncIcaclsRunnerForTests(null);
      resetHardenedStateForTests();
      if (previousUsername === undefined) delete process.env.USERNAME;
      else process.env.USERNAME = previousUsername;
      if (previousUserDomain === undefined) delete process.env.USERDOMAIN;
      else process.env.USERDOMAIN = previousUserDomain;
    }
  });

  test("Kiro CLI transaction lock wraps genuine Windows ACL failures", async () => {
    const previousUsername = process.env.USERNAME;
    const previousUserDomain = process.env.USERDOMAIN;
    process.env.USERNAME = "fixture-user";
    delete process.env.USERDOMAIN;
    resetHardenedStateForTests();
    setPlatformForTests("win32");
    setAsyncIcaclsRunnerForTests(async () => ({
      success: false,
      exitCode: 1,
      timedOut: false,
      stdout: "",
    }));
    try {
      await expect(
        createKiroCliSessionTransactionLock({ waitTimeoutMs: 0 }).acquire(),
      ).rejects.toBeInstanceOf(OAuthSqliteTransactionLockError);
    } finally {
      setPlatformForTests(null);
      setAsyncIcaclsRunnerForTests(null);
      resetHardenedStateForTests();
      if (previousUsername === undefined) delete process.env.USERNAME;
      else process.env.USERNAME = previousUsername;
      if (previousUserDomain === undefined) delete process.env.USERDOMAIN;
      else process.env.USERDOMAIN = previousUserDomain;
    }
  });

  test("Kiro CLI kernel lock is released when its owner process dies", async () => {
    const lockPath = getKiroCliSessionTransactionLockPath();
    const sentinel = join(TEST_DIR, "child-lock-acquired");
    mkdirSync(dirname(lockPath), { recursive: true });
    const script = [
      'import { Database } from "bun:sqlite";',
      'import { writeFileSync } from "node:fs";',
      `const db = new Database(${JSON.stringify(lockPath)});`,
      'db.exec("CREATE TABLE IF NOT EXISTS opencodex_transaction_lock (id INTEGER PRIMARY KEY CHECK (id = 1))");',
      'db.exec("BEGIN IMMEDIATE");',
      `writeFileSync(${JSON.stringify(sentinel)}, "1");`,
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const deadline = Date.now() + 2000;
      while (!existsSync(sentinel) && Date.now() < deadline)
        await Bun.sleep(10);
      expect(existsSync(sentinel)).toBe(true);
      child.kill();
      await child.exited;
      const acquired = await createKiroCliSessionTransactionLock({
        waitTimeoutMs: 1000,
        pollMinMs: 5,
        pollMaxMs: 10,
      }).acquire();
      acquired.release();
    } finally {
      child.kill();
    }
  });

  test("concurrent login writes serialize through config commit and rollback", async () => {
    const original = OAUTH_PROVIDERS.xai.login;
    const events: string[] = [];
    let configWriteStarted!: () => void;
    let releaseConfigWrite!: () => void;
    const firstConfigWriteStarted = new Promise<void>((resolve) => {
      configWriteStarted = resolve;
    });
    const holdFirstConfigWrite = new Promise<void>((resolve) => {
      releaseConfigWrite = resolve;
    });
    OAUTH_PROVIDERS.xai.login = async () => ({
      access: "shared-access",
      refresh: "shared-refresh",
      expires: Date.now() + 60_000,
      email: "shared@example.test",
      accountId: "acct-shared",
    });
    try {
      const first = runLogin("xai", {} as OAuthController, undefined, {
        saveCredential: async () => {
          events.push("first:save");
        },
        withConfigWrite: async (run) => {
          events.push("first:config-start");
          configWriteStarted();
          await holdFirstConfigWrite;
          const result = await run();
          events.push("first:config-end");
          return result;
        },
      });
      await firstConfigWriteStarted;
      const second = runLogin("xai", {} as OAuthController, undefined, {
        saveCredential: async () => {
          events.push("second:save");
        },
      });
      await Bun.sleep(25);
      expect(events).not.toContain("second:save");
      releaseConfigWrite();
      await Promise.all([first, second]);
      expect(events).toEqual([
        "first:save",
        "first:config-start",
        "first:config-end",
        "second:save",
      ]);
    } finally {
      OAUTH_PROVIDERS.xai.login = original;
    }
  });

  test("failed forced login rolls back before the next serialized login write", async () => {
    const original = OAUTH_PROVIDERS.kiro.login;
    const events: string[] = [];
    const ownership: WrittenAccountOwnership = {
      accountId: "written-account",
      generation: "generation",
      loginWriteToken: "login-token",
      activeAccountToken: "active-token",
      activatedAccount: true,
      createdAccount: true,
    };
    let configWriteStarted!: () => void;
    let releaseConfigWrite!: () => void;
    const firstConfigWriteStarted = new Promise<void>((resolve) => {
      configWriteStarted = resolve;
    });
    const holdFirstConfigWrite = new Promise<void>((resolve) => {
      releaseConfigWrite = resolve;
    });
    OAUTH_PROVIDERS.kiro.login = async () => ({
      access: "shared-access",
      refresh: "shared-refresh",
      expires: Date.now() + 60_000,
      accountId: "acct-shared",
      source: "local-cli",
    });
    try {
      const first = runLogin(
        "kiro",
        {} as OAuthController,
        { forceLogin: true },
        {
          saveCredential: async () => {
            events.push("first:save");
            return ownership;
          },
          withConfigWrite: async () => {
            events.push("first:config-start");
            configWriteStarted();
            await holdFirstConfigWrite;
            throw new Error("config write failed");
          },
          rollbackNewAccountWrite: async () => {
            events.push("first:rollback");
          },
          settleKiroLoginTransaction: () => {
            // Keep settlement inert; this test exercises the config-write rollback boundary.
          },
        },
      );
      const firstOutcome = first.then(
        () => "first:unexpected-success",
        (error) =>
          `first:${error instanceof Error ? error.message : String(error)}`,
      );
      await firstConfigWriteStarted;
      const second = runLogin(
        "kiro",
        {} as OAuthController,
        { forceLogin: true },
        {
          saveCredential: async () => {
            events.push("second:save");
            return { ...ownership, loginWriteToken: "second-login-token" };
          },
          settleKiroLoginTransaction: () => {
            // Keep settlement inert; this test exercises the config-write rollback boundary.
          },
        },
      );
      await Bun.sleep(25);
      expect(events).not.toContain("second:save");
      releaseConfigWrite();
      expect(await firstOutcome).toBe("first:config write failed");
      await second;
      expect(events).toEqual([
        "first:save",
        "first:config-start",
        "first:rollback",
        "second:save",
      ]);
    } finally {
      OAUTH_PROVIDERS.kiro.login = original;
    }
  });

  test("forced Kiro rollback-only failure does not falsely claim session restore failure", async () => {
    const original = OAUTH_PROVIDERS.kiro.login;
    OAUTH_PROVIDERS.kiro.login = async () => ({
      access: "shared-access",
      refresh: "shared-refresh",
      expires: Date.now() + 60_000,
      accountId: "acct-shared",
      source: "local-cli",
    });
    let caught: unknown;
    try {
      await runLogin(
        "kiro",
        {} as OAuthController,
        { forceLogin: true },
        {
          saveCredential: async () => ({
            accountId: "written-account",
            generation: "generation",
            loginWriteToken: "login-token",
            activeAccountToken: "active-token",
            activatedAccount: true,
            createdAccount: true,
          }),
          withConfigWrite: async () => {
            throw new Error("config write failed");
          },
          rollbackNewAccountWrite: async () => {
            throw new Error("rollback failed");
          },
          settleKiroLoginTransaction: () => {
            // Restore succeeds; the aggregate must not claim otherwise.
          },
        },
      );
    } catch (error) {
      caught = error;
    } finally {
      OAUTH_PROVIDERS.kiro.login = original;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as Error).message).toContain(
      "forced Kiro account write could not be rolled back",
    );
    expect((caught as Error).message).not.toContain(
      "previous Kiro CLI session could not be restored",
    );
  });

  test("runLogin settles a source-less Kiro credential with its exact raw object identity", async () => {
    const rawCredential: OAuthCredentials = {
      access: "source-less-access",
      refresh: "source-less-refresh",
      expires: Date.now() + 60_000,
      accountId:
        "arn:aws:codewhisperer:us-east-1:123456789012:profile/source-less",
    };
    let savedCredential: OAuthCredentials | undefined;
    let settledCredential: OAuthCredentials | undefined;
    let settledPersisted: boolean | undefined;
    const original = OAUTH_PROVIDERS.kiro.login;
    OAUTH_PROVIDERS.kiro.login = async () => rawCredential;
    try {
      await runLogin("kiro", {} as OAuthController, undefined, {
        saveCredential: async (_provider, credential) => {
          savedCredential = credential;
        },
        settleKiroLoginTransaction: (credential, persisted) => {
          settledCredential = credential;
          settledPersisted = persisted;
        },
      });
    } finally {
      OAUTH_PROVIDERS.kiro.login = original;
    }

    expect(savedCredential).not.toBe(rawCredential);
    expect(savedCredential?.source).toBe("oauth");
    expect(settledCredential).toBe(rawCredential);
    expect(settledPersisted).toBe(true);
  });

  test("forced Kiro late collision error reflects the account rollback", async () => {
    saveConfig(config());
    const original = OAUTH_PROVIDERS.kiro.login;
    OAUTH_PROVIDERS.kiro.login = async () => ({
      access: "collision-access",
      refresh: "collision-refresh",
      expires: Date.now() + 60_000,
      accountId:
        "arn:aws:codewhisperer:us-east-1:123456789012:profile/collision",
      email: "collision@example.test",
      source: "local-cli",
    });
    try {
      await expect(
        runLogin(
          "kiro",
          {} as OAuthController,
          { forceLogin: true },
          {
            saveCredential: async (provider, credential, writeOpts) => {
              const written = await saveCredential(
                provider,
                credential,
                writeOpts,
              );
              const changed = config();
              changed.codexAccountNamespaces = {
                KIRO: "side-account-id",
                retained: "retained-account-id",
              };
              saveConfig(changed);
              return written;
            },
          },
        ),
      ).rejects.toThrow(
        /login-owned account write for "kiro" will be rolled back/,
      );
    } finally {
      OAUTH_PROVIDERS.kiro.login = original;
    }
    expect(
      (getAccountSet("kiro")?.accounts ?? []).some(
        (account) => account.credential.access === "collision-access",
      ),
    ).toBe(false);
  });

  test("forced Kiro account write is not rolled back after success settlement starts", async () => {
    await saveCredential("kiro", {
      access: "old-access",
      refresh: "old-refresh",
      expires: Date.now() + 60_000,
      accountId: "arn:aws:codewhisperer:us-east-1:123456789012:profile/old",
      email: "old@example.test",
      source: "local-cli",
    });
    const rawCredential: OAuthCredentials = {
      access: "new-access",
      refresh: "new-refresh",
      expires: Date.now() + 60_000,
      accountId: "arn:aws:codewhisperer:us-east-1:123456789012:profile/new",
      email: "new@example.test",
      source: "local-cli",
    };
    const original = OAUTH_PROVIDERS.kiro.login;
    OAUTH_PROVIDERS.kiro.login = async () => rawCredential;
    try {
      await expect(
        runLogin(
          "kiro",
          {} as OAuthController,
          { forceLogin: true },
          {
            settleKiroLoginTransaction: (credential, persisted) => {
              expect(credential).toBe(rawCredential);
              expect(persisted).toBe(true);
              throw new Error("recovery cleanup failed");
            },
          },
        ),
      ).rejects.toThrow(
        "Kiro login persistence succeeded, but cleanup of the CLI recovery transaction failed",
      );
    } finally {
      OAUTH_PROVIDERS.kiro.login = original;
    }

    const set = getAccountSet("kiro");
    expect(set?.accounts).toHaveLength(2);
    expect(
      set?.accounts.some(
        (account) => account.credential.access === "old-access",
      ),
    ).toBe(true);
    expect(
      set?.accounts.some(
        (account) => account.credential.access === "new-access",
      ),
    ).toBe(true);
  });

  test("management login passes reauthAccountId into startLoginFlow", async () => {
    const source = await Bun.file(
      "src/server/management/oauth-account-routes.ts",
    ).text();
    expect(source).toContain("reauthAccountId: accountId");
    expect(source).toContain("Unknown account for reauth");
  });
});
import { ManagementRequest as Request } from "./helpers/management-auth";
