import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  credentialGeneration,
  getAccountSet,
  rollbackNewAccountWrite,
  saveCredential,
  setActiveAccount,
} from "../src/oauth/store";
import type { OAuthCredentials } from "../src/oauth/types";

const origHome = process.env.HOME;
const origOcxHome = process.env.OPENCODEX_HOME;
let tmp: string;

beforeEach(() => {
  tmp = join(
    tmpdir(),
    `oauth-store-rollback-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  mkdirSync(tmp, { recursive: true });
  process.env.HOME = tmp;
  process.env.OPENCODEX_HOME = join(tmp, "ocx");
});

afterEach(() => {
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  if (origOcxHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = origOcxHome;
  rmSync(tmp, { recursive: true, force: true });
});

function credential(access: string, accountId: string): OAuthCredentials {
  return {
    access,
    refresh: `${access}-refresh`,
    expires: Date.now() + 60_000,
    accountId,
    source: "local-cli",
  };
}

async function writeOldAndNewAccounts() {
  await saveCredential("kiro", credential("old-access", "old-account"));
  const previous = getAccountSet("kiro")!;
  const writtenAccount = await saveCredential(
    "kiro",
    credential("new-access", "new-account"),
  );
  return {
    previousActiveId: previous.activeAccountId,
    previousAccountIds: new Set(previous.accounts.map((account) => account.id)),
    writtenAccountId: writtenAccount,
  };
}

test("atomic rollback restores the previous account when the written row is still active", async () => {
  const rollback = await writeOldAndNewAccounts();

  await rollbackNewAccountWrite(
    "kiro",
    rollback.writtenAccountId,
    rollback.previousAccountIds,
    rollback.previousActiveId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(rollback.previousActiveId);
  expect(set.accounts.map((account) => account.id)).toEqual([
    rollback.previousActiveId,
  ]);
});

test("atomic rollback restores activation of a pre-existing reauthenticated row", async () => {
  await saveCredential("kiro", credential("old-access", "old-account"));
  await saveCredential(
    "kiro",
    credential("existing-access", "existing-account"),
  );
  const existingAccountId = getAccountSet("kiro")!.activeAccountId;
  await saveCredential("kiro", credential("old-access", "old-account"));
  const previous = getAccountSet("kiro")!;
  expect(previous.activeAccountId).not.toBe(existingAccountId);

  await setActiveAccount("kiro", existingAccountId);
  await rollbackNewAccountWrite(
    "kiro",
    existingAccountId,
    new Set(previous.accounts.map((account) => account.id)),
    previous.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(previous.activeAccountId);
  expect(
    set.accounts.some(
      (account) => account.credential.access === "existing-access",
    ),
  ).toBe(true);
});

test("atomic rollback preserves active ownership transferred before rollback", async () => {
  const rollback = await writeOldAndNewAccounts();
  await saveCredential(
    "kiro",
    credential("concurrent-access", "concurrent-account"),
  );
  const concurrentActiveId = getAccountSet("kiro")!.activeAccountId;

  await rollbackNewAccountWrite(
    "kiro",
    rollback.writtenAccountId,
    rollback.previousAccountIds,
    rollback.previousActiveId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(concurrentActiveId);
  expect(
    set.accounts.some((account) => account.credential.access === "new-access"),
  ).toBe(false);
  expect(
    set.accounts.some(
      (account) => account.credential.access === "concurrent-access",
    ),
  ).toBe(true);
});

test("saveCredential returns the written row ownership token atomically", async () => {
  const cred = credential("owned-access", "owned-account");
  const written = await saveCredential("kiro", cred);
  const set = getAccountSet("kiro")!;

  expect(written).toEqual({
    accountId: set.activeAccountId,
    generation: credentialGeneration(cred),
  });
});

test("atomic rollback preserves a newer concurrent credential generation on the written row", async () => {
  await saveCredential("kiro", credential("old-access", "old-account"));
  const previous = getAccountSet("kiro")!;
  const written = await saveCredential(
    "kiro",
    credential("failed-access", "same-account"),
  );
  expect(written).toBeTruthy();
  await saveCredential(
    "kiro",
    credential("newer-concurrent-access", "same-account"),
  );

  await rollbackNewAccountWrite(
    "kiro",
    written,
    new Set(previous.accounts.map((account) => account.id)),
    previous.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  const row = set.accounts.find(
    (account) => account.credential.accountId === "same-account",
  );
  expect(row?.credential.access).toBe("newer-concurrent-access");
  expect(set.activeAccountId).toBe(row?.id);
});
