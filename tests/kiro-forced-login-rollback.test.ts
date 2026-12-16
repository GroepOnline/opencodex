import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OAUTH_PROVIDERS, runLogin } from "../src/oauth";
import { getAccountSet, saveCredential } from "../src/oauth/store";
import type { OAuthController, OAuthCredentials } from "../src/oauth/types";
import type { OcxConfig } from "../src/types";

const origHome = process.env.HOME;
const origOcxHome = process.env.OPENCODEX_HOME;
const originalKiroLogin = OAUTH_PROVIDERS.kiro!.login;
let tmp: string;

beforeEach(() => {
  tmp = join(
    tmpdir(),
    `kiro-forced-rollback-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  mkdirSync(tmp, { recursive: true });
  process.env.HOME = tmp;
  process.env.OPENCODEX_HOME = join(tmp, "ocx");
});

afterEach(() => {
  OAUTH_PROVIDERS.kiro!.login = originalKiroLogin;
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  if (origOcxHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = origOcxHome;
  rmSync(tmp, { recursive: true, force: true });
});

function config(): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "openai",
    openaiProviderTierVersion: 2,
    providers: {},
  };
}

function credential(access: string, profile: string): OAuthCredentials {
  return {
    access,
    refresh: `${access}-refresh`,
    expires: Date.now() + 60_000,
    accountId: `arn:aws:codewhisperer:us-east-1:123456789012:profile/${profile}`,
    source: "local-cli",
  };
}

test("forced Kiro rollback preserves an account added by a concurrent login", async () => {
  await saveCredential("kiro", credential("old-access", "old"));
  const rawCredential = credential("new-access", "new");
  OAUTH_PROVIDERS.kiro!.login = async () => rawCredential;

  await expect(
    runLogin(
      "kiro",
      {} as OAuthController,
      { forceLogin: true },
      {
        loadConfig: config,
        saveCredential: async (provider, cred, opts) => {
          const ownership = await saveCredential(provider, cred, opts);
          await saveCredential(
            provider,
            credential("concurrent-access", "concurrent"),
          );
          return ownership;
        },
        saveConfig: () => {
          throw new Error("config write failed");
        },
      },
    ),
  ).rejects.toThrow("config write failed");

  const accounts = getAccountSet("kiro")!.accounts;
  expect(
    accounts.some((account) => account.credential.access === "old-access"),
  ).toBe(true);
  expect(
    accounts.some(
      (account) => account.credential.access === "concurrent-access",
    ),
  ).toBe(true);
  expect(
    accounts.some((account) => account.credential.access === "new-access"),
  ).toBe(false);
  const active = accounts.find(
    (account) => account.id === getAccountSet("kiro")!.activeAccountId,
  );
  expect(active?.credential.access).toBe("concurrent-access");
});
