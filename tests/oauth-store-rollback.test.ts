import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getAccountSet,
  mergeAccountCredential,
  removeAccount,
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
  await saveCredential("kiro", credential("new-access", "new-account"));
  const afterWrite = getAccountSet("kiro")!;
  return {
    previousActiveId: previous.activeAccountId,
    previousAccountIds: new Set(previous.accounts.map((account) => account.id)),
    writtenAccountId: afterWrite.activeAccountId,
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

test("single-slot re-login rollback restores the overwritten credential", async () => {
  await saveCredential("chatgpt", credential("old-chatgpt-access", "shared"));
  const previous = getAccountSet("chatgpt")!;
  const ownership = await saveCredential(
    "chatgpt",
    credential("new-chatgpt-access", "shared"),
  );
  expect(ownership?.createdAccount).toBe(false);

  await rollbackNewAccountWrite(
    "chatgpt",
    ownership,
    new Set(previous.accounts.map((account) => account.id)),
    previous.activeAccountId,
  );

  const set = getAccountSet("chatgpt")!;
  expect(set.accounts).toHaveLength(1);
  expect(set.accounts[0]!.credential.access).toBe("old-chatgpt-access");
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

test("atomic rollback restores the prior credential overwritten by reauthentication", async () => {
  await saveCredential("kiro", credential("old-access", "old-account"));
  await saveCredential(
    "kiro",
    credential("existing-old-access", "existing-account"),
  );
  const existingAccountId = getAccountSet("kiro")!.activeAccountId;
  await saveCredential("kiro", credential("old-access", "old-account"));
  const previous = getAccountSet("kiro")!;

  const ownership = await saveCredential(
    "kiro",
    credential("existing-new-access", "existing-account"),
  );
  expect(getAccountSet("kiro")!.activeAccountId).toBe(existingAccountId);

  await rollbackNewAccountWrite(
    "kiro",
    ownership,
    new Set(previous.accounts.map((account) => account.id)),
    previous.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(previous.activeAccountId);
  const existing = set.accounts.find(
    (account) => account.id === existingAccountId,
  )!;
  expect(existing.credential.access).toBe("existing-old-access");
});

test("atomic rollback preserves active ownership when the failed login only reauthenticated the active row", async () => {
  await saveCredential("kiro", credential("old-access", "old-account"));
  const previous = getAccountSet("kiro")!;
  const previousIds = new Set(previous.accounts.map((account) => account.id));

  await saveCredential(
    "kiro",
    credential("concurrent-old-access", "shared-account"),
  );
  const sharedAccountId = getAccountSet("kiro")!.activeAccountId;
  const ownership = await saveCredential(
    "kiro",
    credential("failed-new-access", "shared-account"),
  );

  await rollbackNewAccountWrite(
    "kiro",
    ownership,
    previousIds,
    previous.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(sharedAccountId);
  const shared = set.accounts.find(
    (account) => account.id === sharedAccountId,
  )!;
  expect(shared.credential.access).toBe("concurrent-old-access");
});

test("atomic rollback still restores failed-login activation after a credential refresh", async () => {
  await saveCredential("kiro", credential("old-access", "old-account"));
  await saveCredential(
    "kiro",
    credential("existing-old-access", "existing-account"),
  );
  const existingAccountId = getAccountSet("kiro")!.activeAccountId;
  await saveCredential("kiro", credential("old-access", "old-account"));
  const previous = getAccountSet("kiro")!;

  const ownership = await saveCredential(
    "kiro",
    credential("existing-new-access", "existing-account"),
  );
  expect(getAccountSet("kiro")!.activeAccountId).toBe(existingAccountId);
  const merge = await mergeAccountCredential(
    "kiro",
    existingAccountId,
    credential("refreshed-access", "existing-account"),
  );
  expect(merge.superseded).toBe(false);

  await rollbackNewAccountWrite(
    "kiro",
    ownership,
    new Set(previous.accounts.map((account) => account.id)),
    previous.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(previous.activeAccountId);
  const existing = set.accounts.find(
    (account) => account.id === existingAccountId,
  )!;
  expect(existing.credential.access).toBe("refreshed-access");
});

test("atomic rollback removes a failed-login row after a credential refresh", async () => {
  await saveCredential("kiro", credential("old-access", "old-account"));
  const previous = getAccountSet("kiro")!;
  const previousIds = new Set(previous.accounts.map((account) => account.id));

  const ownership = await saveCredential(
    "kiro",
    credential("new-access", "new-account"),
  );
  const writtenAccountId = getAccountSet("kiro")!.activeAccountId;
  const merge = await mergeAccountCredential(
    "kiro",
    writtenAccountId,
    credential("refreshed-new-access", "new-account"),
  );
  expect(merge.superseded).toBe(false);

  await rollbackNewAccountWrite(
    "kiro",
    ownership,
    previousIds,
    previous.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(previous.activeAccountId);
  expect(set.accounts.some((account) => account.id === writtenAccountId)).toBe(
    false,
  );
});

test("atomic rollback yields to a newer login write for the same account row", async () => {
  await saveCredential("kiro", credential("old-access", "old-account"));
  await saveCredential(
    "kiro",
    credential("existing-old-access", "existing-account"),
  );
  const existingAccountId = getAccountSet("kiro")!.activeAccountId;
  await saveCredential("kiro", credential("old-access", "old-account"));
  const previous = getAccountSet("kiro")!;

  const ownership = await saveCredential(
    "kiro",
    credential("failed-new-access", "existing-account"),
  );
  await saveCredential(
    "kiro",
    credential("concurrent-login-access", "existing-account"),
  );

  await rollbackNewAccountWrite(
    "kiro",
    ownership,
    new Set(previous.accounts.map((account) => account.id)),
    previous.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(existingAccountId);
  const existing = set.accounts.find(
    (account) => account.id === existingAccountId,
  )!;
  expect(existing.credential.access).toBe("concurrent-login-access");
});

test("atomic rollback removes a recreated row even when its id existed before the login", async () => {
  await saveCredential("kiro", credential("old-access", "old-account"));
  const oldAccountId = getAccountSet("kiro")!.activeAccountId;
  await saveCredential(
    "kiro",
    credential("existing-access", "recreated-account"),
  );
  const recreatedAccountId = getAccountSet("kiro")!.activeAccountId;
  await setActiveAccount("kiro", oldAccountId);
  const previous = getAccountSet("kiro")!;
  const previousIds = new Set(previous.accounts.map((account) => account.id));
  expect(previousIds.has(recreatedAccountId)).toBe(true);

  await removeAccount("kiro", recreatedAccountId);
  const ownership = await saveCredential(
    "kiro",
    credential("recreated-new-access", "recreated-account"),
  );
  expect(ownership?.accountId).toBe(recreatedAccountId);
  expect(ownership?.createdAccount).toBe(true);

  await rollbackNewAccountWrite(
    "kiro",
    ownership,
    previousIds,
    previous.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(oldAccountId);
  expect(
    set.accounts.some((account) => account.id === recreatedAccountId),
  ).toBe(false);
});

test("atomic rollback yields when a newer login is followed by a credential refresh", async () => {
  await saveCredential("kiro", credential("old-access", "old-account"));
  await saveCredential(
    "kiro",
    credential("existing-old-access", "existing-account"),
  );
  const existingAccountId = getAccountSet("kiro")!.activeAccountId;
  await saveCredential("kiro", credential("old-access", "old-account"));
  const previous = getAccountSet("kiro")!;

  const ownership = await saveCredential(
    "kiro",
    credential("failed-new-access", "existing-account"),
  );
  await saveCredential(
    "kiro",
    credential("concurrent-login-access", "existing-account"),
  );
  const merge = await mergeAccountCredential(
    "kiro",
    existingAccountId,
    credential("refreshed-concurrent-access", "existing-account"),
  );
  expect(merge.superseded).toBe(false);

  await rollbackNewAccountWrite(
    "kiro",
    ownership,
    new Set(previous.accounts.map((account) => account.id)),
    previous.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(existingAccountId);
  const existing = set.accounts.find(
    (account) => account.id === existingAccountId,
  )!;
  expect(existing.credential.access).toBe("refreshed-concurrent-access");
});

test("atomic rollback yields a created row when a newer login is followed by a credential refresh", async () => {
  await saveCredential("kiro", credential("old-access", "old-account"));
  const previous = getAccountSet("kiro")!;
  const ownership = await saveCredential(
    "kiro",
    credential("failed-new-access", "new-account"),
  );
  const writtenAccountId = ownership!.accountId;
  await saveCredential(
    "kiro",
    credential("concurrent-login-access", "new-account"),
  );
  const merge = await mergeAccountCredential(
    "kiro",
    writtenAccountId,
    credential("refreshed-concurrent-access", "new-account"),
  );
  expect(merge.superseded).toBe(false);

  await rollbackNewAccountWrite(
    "kiro",
    ownership,
    new Set(previous.accounts.map((account) => account.id)),
    previous.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  const written = set.accounts.find(
    (account) => account.id === writtenAccountId,
  );
  expect(written?.credential.access).toBe("refreshed-concurrent-access");
});

test("atomic rollback does not clobber a deliberate away-and-back active switch", async () => {
  await saveCredential("kiro", credential("old-access", "old-account"));
  const previous = getAccountSet("kiro")!;
  const ownership = await saveCredential(
    "kiro",
    credential("new-access", "new-account"),
  );
  const writtenAccountId = ownership!.accountId;

  await setActiveAccount("kiro", previous.activeAccountId);
  await setActiveAccount("kiro", writtenAccountId);
  await rollbackNewAccountWrite(
    "kiro",
    ownership,
    new Set(previous.accounts.map((account) => account.id)),
    previous.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(writtenAccountId);
});

test("atomic rollback does not confuse a deleted and recreated row with the original login write", async () => {
  await saveCredential("kiro", credential("old-access", "old-account"));
  const previous = getAccountSet("kiro")!;
  const ownership = await saveCredential(
    "kiro",
    credential("failed-new-access", "new-account"),
  );
  const writtenAccountId = ownership!.accountId;

  await removeAccount("kiro", writtenAccountId);
  await saveCredential(
    "kiro",
    credential("concurrent-login-access", "new-account"),
  );
  const merge = await mergeAccountCredential(
    "kiro",
    writtenAccountId,
    credential("refreshed-concurrent-access", "new-account"),
  );
  expect(merge.superseded).toBe(false);

  await rollbackNewAccountWrite(
    "kiro",
    ownership,
    new Set(previous.accounts.map((account) => account.id)),
    previous.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(writtenAccountId);
  const written = set.accounts.find(
    (account) => account.id === writtenAccountId,
  );
  expect(written?.credential.access).toBe("refreshed-concurrent-access");
});

test("atomic rollback does not reuse ownership after the whole provider set is recreated", async () => {
  await saveCredential("kiro", credential("old-access", "old-account"));
  const previous = getAccountSet("kiro")!;
  const ownership = await saveCredential(
    "kiro",
    credential("failed-new-access", "new-account"),
  );
  const writtenAccountId = ownership!.accountId;

  await removeAccount("kiro", writtenAccountId);
  await removeAccount("kiro", previous.activeAccountId);
  expect(getAccountSet("kiro")).toBeNull();
  await saveCredential(
    "kiro",
    credential("recreated-old-access", "old-account"),
  );
  await saveCredential(
    "kiro",
    credential("concurrent-login-access", "new-account"),
  );
  const merge = await mergeAccountCredential(
    "kiro",
    writtenAccountId,
    credential("refreshed-concurrent-access", "new-account"),
  );
  expect(merge.superseded).toBe(false);

  await rollbackNewAccountWrite(
    "kiro",
    ownership,
    new Set(previous.accounts.map((account) => account.id)),
    previous.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(writtenAccountId);
  const written = set.accounts.find(
    (account) => account.id === writtenAccountId,
  );
  expect(written?.credential.access).toBe("refreshed-concurrent-access");
});

test("nested failed logins rollback newest first restores the original active chain", async () => {
  await saveCredential("kiro", credential("initial-access", "initial-account"));
  const initial = getAccountSet("kiro")!;
  const initialIds = new Set(initial.accounts.map((account) => account.id));
  const ownershipA = await saveCredential(
    "kiro",
    credential("failed-a-access", "failed-a-account"),
  );
  const ownershipB = await saveCredential(
    "kiro",
    credential("failed-b-access", "failed-b-account"),
  );

  await rollbackNewAccountWrite(
    "kiro",
    ownershipB,
    initialIds,
    initial.activeAccountId,
  );
  expect(getAccountSet("kiro")!.activeAccountId).toBe(ownershipA!.accountId);

  await rollbackNewAccountWrite(
    "kiro",
    ownershipA,
    initialIds,
    initial.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(initial.activeAccountId);
  expect(set.accounts.map((account) => account.id)).toEqual([
    initial.activeAccountId,
  ]);
});

test("nested failed logins rollback oldest first restores the original active chain", async () => {
  await saveCredential(
    "kiro",
    credential("unrelated-access", "unrelated-account"),
  );
  const unrelatedAccountId = getAccountSet("kiro")!.activeAccountId;
  await saveCredential("kiro", credential("initial-access", "initial-account"));
  const initial = getAccountSet("kiro")!;
  const initialIds = new Set(initial.accounts.map((account) => account.id));
  const ownershipA = await saveCredential(
    "kiro",
    credential("failed-a-access", "failed-a-account"),
  );
  const ownershipB = await saveCredential(
    "kiro",
    credential("failed-b-access", "failed-b-account"),
  );

  await rollbackNewAccountWrite(
    "kiro",
    ownershipA,
    initialIds,
    initial.activeAccountId,
  );
  expect(getAccountSet("kiro")!.activeAccountId).toBe(ownershipB!.accountId);

  await rollbackNewAccountWrite(
    "kiro",
    ownershipB,
    initialIds,
    initial.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(initial.activeAccountId);
  expect(set.accounts.map((account) => account.id)).toEqual([
    unrelatedAccountId,
    initial.activeAccountId,
  ]);
});

test("nested rollback does not resurrect a failed reauthentication activation", async () => {
  await saveCredential(
    "kiro",
    credential("unrelated-access", "unrelated-account"),
  );
  await saveCredential("kiro", credential("initial-access", "initial-account"));
  const initialActiveId = getAccountSet("kiro")!.activeAccountId;
  await saveCredential(
    "kiro",
    credential("existing-old-access", "existing-account"),
  );
  const existingAccountId = getAccountSet("kiro")!.activeAccountId;
  await setActiveAccount("kiro", initialActiveId);
  const initial = getAccountSet("kiro")!;
  const initialIds = new Set(initial.accounts.map((account) => account.id));

  const ownershipA = await saveCredential(
    "kiro",
    credential("existing-failed-access", "existing-account"),
  );
  expect(ownershipA?.accountId).toBe(existingAccountId);
  const ownershipB = await saveCredential(
    "kiro",
    credential("failed-b-access", "failed-b-account"),
  );

  await rollbackNewAccountWrite(
    "kiro",
    ownershipA,
    initialIds,
    initial.activeAccountId,
  );
  await rollbackNewAccountWrite(
    "kiro",
    ownershipB,
    initialIds,
    initial.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(initialActiveId);
  const existing = set.accounts.find(
    (account) => account.id === existingAccountId,
  )!;
  expect(existing.credential.access).toBe("existing-old-access");
});

test("three nested failed logins compose when the middle rollback happens first", async () => {
  await saveCredential("kiro", credential("initial-access", "initial-account"));
  const initial = getAccountSet("kiro")!;
  const initialIds = new Set(initial.accounts.map((account) => account.id));
  const ownershipA = await saveCredential(
    "kiro",
    credential("failed-a-access", "failed-a-account"),
  );
  const ownershipB = await saveCredential(
    "kiro",
    credential("failed-b-access", "failed-b-account"),
  );
  const ownershipC = await saveCredential(
    "kiro",
    credential("failed-c-access", "failed-c-account"),
  );

  await rollbackNewAccountWrite(
    "kiro",
    ownershipB,
    initialIds,
    initial.activeAccountId,
  );
  expect(getAccountSet("kiro")!.activeAccountId).toBe(ownershipC!.accountId);

  await rollbackNewAccountWrite(
    "kiro",
    ownershipC,
    initialIds,
    initial.activeAccountId,
  );
  expect(getAccountSet("kiro")!.activeAccountId).toBe(ownershipA!.accountId);

  await rollbackNewAccountWrite(
    "kiro",
    ownershipA,
    initialIds,
    initial.activeAccountId,
  );

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(initial.activeAccountId);
  expect(set.accounts.map((account) => account.id)).toEqual([
    initial.activeAccountId,
  ]);
});

test("three nested failed logins propagate repaired provenance in oldest-first rollback", async () => {
  await saveCredential(
    "kiro",
    credential("unrelated-access", "unrelated-account"),
  );
  const unrelatedAccountId = getAccountSet("kiro")!.activeAccountId;
  await saveCredential("kiro", credential("initial-access", "initial-account"));
  const initial = getAccountSet("kiro")!;
  const initialIds = new Set(initial.accounts.map((account) => account.id));
  const beforeA = getAccountSet("kiro")!.activeAccountId;
  const ownershipA = await saveCredential(
    "kiro",
    credential("failed-a-access", "failed-a-account"),
  );
  const beforeB = getAccountSet("kiro")!.activeAccountId;
  const ownershipB = await saveCredential(
    "kiro",
    credential("failed-b-access", "failed-b-account"),
  );
  const beforeC = getAccountSet("kiro")!.activeAccountId;
  const ownershipC = await saveCredential(
    "kiro",
    credential("failed-c-access", "failed-c-account"),
  );

  await rollbackNewAccountWrite("kiro", ownershipA, initialIds, beforeA);
  expect(getAccountSet("kiro")!.activeAccountId).toBe(ownershipC!.accountId);

  await rollbackNewAccountWrite("kiro", ownershipB, initialIds, beforeB);
  expect(getAccountSet("kiro")!.activeAccountId).toBe(ownershipC!.accountId);

  await rollbackNewAccountWrite("kiro", ownershipC, initialIds, beforeC);

  const set = getAccountSet("kiro")!;
  expect(set.activeAccountId).toBe(initial.activeAccountId);
  expect(set.accounts.map((account) => account.id)).toEqual([
    unrelatedAccountId,
    initial.activeAccountId,
  ]);
});
