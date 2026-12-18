import { createHash } from "node:crypto";
import { getMainChatgptAccountId } from "./auth-collision";
import { MAIN_CODEX_ACCOUNT_ID } from "./main-account";

function hashPhysicalAccountId(accountId: string): string {
  return `sha256:${createHash("sha256").update(`codex-main-account:${accountId}`).digest("hex")}`;
}

export function codexRuntimeIdentityHashForAccount(
  accountId: string,
): string | undefined {
  if (accountId !== MAIN_CODEX_ACCOUNT_ID) return undefined;
  const physicalAccountId = getMainChatgptAccountId();
  return physicalAccountId
    ? hashPhysicalAccountId(physicalAccountId)
    : undefined;
}

export function codexRuntimeIdentityMatches(
  accountId: string,
  identityHash: string | undefined,
): boolean {
  if (accountId !== MAIN_CODEX_ACCOUNT_ID) return true;
  if (!identityHash) return false;
  return codexRuntimeIdentityHashForAccount(accountId) === identityHash;
}
