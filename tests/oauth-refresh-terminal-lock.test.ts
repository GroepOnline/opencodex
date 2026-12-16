import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getValidAccessTokenForAccount,
  OAuthLoginRequiredError,
  OAUTH_PROVIDERS,
} from "../src/oauth";
import {
  getAccountSet,
  markAccountNeedsReauth,
  saveCredential,
} from "../src/oauth/store";

const origHome = process.env.HOME;
const origOcxHome = process.env.OPENCODEX_HOME;
const origKimiRefresh = OAUTH_PROVIDERS.kimi!.refresh;
const origFetch = globalThis.fetch;
let tmp: string;

beforeEach(() => {
  tmp = join(
    tmpdir(),
    `oauth-terminal-lock-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  mkdirSync(tmp, { recursive: true });
  process.env.HOME = tmp;
  process.env.OPENCODEX_HOME = join(tmp, "ocx");
});

afterEach(() => {
  OAUTH_PROVIDERS.kimi!.refresh = origKimiRefresh;
  globalThis.fetch = origFetch;
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  if (origOcxHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = origOcxHome;
  rmSync(tmp, { recursive: true, force: true });
});

async function seedExpiredKimi(): Promise<string> {
  await saveCredential("kimi", {
    access: "kimi-old",
    refresh: "rt-old",
    expires: Date.now() - 1,
    accountId: "kimi-acct",
  });
  return getAccountSet("kimi")!.activeAccountId;
}

describe("generic OAuth terminal refresh fencing", () => {
  test("prose containing revoked without a terminal OAuth code is not terminal", async () => {
    const accountId = await seedExpiredKimi();
    let refreshCalls = 0;
    OAUTH_PROVIDERS.kimi!.refresh = async () => {
      refreshCalls++;
      throw new Error("Token has been expired or revoked.");
    };

    await expect(
      getValidAccessTokenForAccount("kimi", accountId),
    ).rejects.toThrow("Token has been expired or revoked.");
    expect(refreshCalls).toBe(1);
    expect(
      getAccountSet("kimi")!.accounts.find((a) => a.id === accountId)!
        .needsReauth,
    ).toBeUndefined();
  });

  test("ordinary prose containing revoked as a word is not terminal", async () => {
    const accountId = await seedExpiredKimi();
    OAUTH_PROVIDERS.kimi!.refresh = async () => {
      throw new Error("session was revoked by administrator");
    };

    await expect(
      getValidAccessTokenForAccount("kimi", accountId),
    ).rejects.toThrow("session was revoked by administrator");
    expect(
      getAccountSet("kimi")!.accounts.find((a) => a.id === accountId)!
        .needsReauth,
    ).toBeUndefined();
  });

  test("prose after an error assignment is not a bare revoked machine code", async () => {
    const accountId = await seedExpiredKimi();
    OAUTH_PROVIDERS.kimi!.refresh = async () => {
      throw new Error("error=revoked by administrator policy");
    };

    await expect(
      getValidAccessTokenForAccount("kimi", accountId),
    ).rejects.toThrow("error=revoked by administrator policy");
    expect(
      getAccountSet("kimi")!.accounts.find((a) => a.id === accountId)!
        .needsReauth,
    ).toBeUndefined();
  });

  test("bare machine-code revoked is terminal without matching prose", async () => {
    const accountId = await seedExpiredKimi();
    OAUTH_PROVIDERS.kimi!.refresh = async () => {
      throw new Error("Kimi token refresh failed: 400: revoked");
    };

    await expect(
      getValidAccessTokenForAccount("kimi", accountId),
    ).rejects.toBeInstanceOf(OAuthLoginRequiredError);
    expect(
      getAccountSet("kimi")!.accounts.find((a) => a.id === accountId)!
        .needsReauth,
    ).toBe(true);
  });

  test("non-allowlisted Kiro OAuth errors do not mark the account for reauthentication", async () => {
    await saveCredential("kiro", {
      access: "expired-access",
      refresh: "temporarily-rejected-refresh",
      expires: Date.now() - 1,
      accountId: "kiro-temporary-account",
    });
    const accountId = getAccountSet("kiro")!.activeAccountId;
    globalThis.fetch = (async () =>
      Response.json(
        { error: "temporarily_unavailable" },
        { status: 400 },
      )) as typeof fetch;

    await expect(
      getValidAccessTokenForAccount("kiro", accountId),
    ).rejects.toMatchObject({
      httpStatus: 400,
      oauthError: undefined,
    });
    expect(
      getAccountSet("kiro")!.accounts.find((a) => a.id === accountId)!
        .needsReauth,
    ).toBeUndefined();
  });

  test("generic refresh does not call the provider when needsReauth is already set", async () => {
    const accountId = await seedExpiredKimi();
    await markAccountNeedsReauth("kimi", accountId, true);
    let refreshCalls = 0;
    OAUTH_PROVIDERS.kimi!.refresh = async () => {
      refreshCalls++;
      return {
        access: "should-not-be-used",
        refresh: "should-not-be-used",
        expires: Date.now() + 3_600_000,
      };
    };

    await expect(
      getValidAccessTokenForAccount("kimi", accountId),
    ).rejects.toBeInstanceOf(OAuthLoginRequiredError);
    expect(refreshCalls).toBe(0);
  });
});
