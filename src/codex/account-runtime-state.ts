import {
  clearRuntimeHealthRecord,
  persistRuntimeHealthAuthFailed,
} from "../accounts/runtime-health";
import { codexRuntimeIdentityHashForAccount } from "./runtime-health-identity";

const reauthAccounts = new Set<string>();

export function markAccountNeedsReauth(id: string): void {
  reauthAccounts.add(id);
  const identityHash = codexRuntimeIdentityHashForAccount(id);
  persistRuntimeHealthAuthFailed({
    provider: "codex",
    accountId: id,
    ...(identityHash ? { identityHash } : {}),
  });
}

/** Hydrate an already persisted restriction without writing it back during startup replay. */
export function hydrateAccountNeedsReauth(id: string): void {
  reauthAccounts.add(id);
}

export function isAccountNeedsReauth(id: string): boolean {
  return reauthAccounts.has(id);
}

export function clearAccountNeedsReauth(
  id: string,
  options: { persisted?: boolean } = {},
): void {
  reauthAccounts.delete(id);
  if (options.persisted === false) return;
  const identityHash = codexRuntimeIdentityHashForAccount(id);
  clearRuntimeHealthRecord({
    provider: "codex",
    accountId: id,
    kind: "auth-failed",
    ...(identityHash ? { identityHash } : {}),
  });
}
