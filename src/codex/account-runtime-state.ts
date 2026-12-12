import {
  clearRuntimeHealthRecord,
  persistRuntimeHealthAuthFailed,
} from "../accounts/runtime-health";

const reauthAccounts = new Set<string>();

export function markAccountNeedsReauth(id: string): void {
  reauthAccounts.add(id);
  persistRuntimeHealthAuthFailed({ provider: "codex", accountId: id });
}

/** Hydrate an already persisted restriction without writing it back during startup replay. */
export function hydrateAccountNeedsReauth(id: string): void {
  reauthAccounts.add(id);
}

export function isAccountNeedsReauth(id: string): boolean {
  return reauthAccounts.has(id);
}

export function clearAccountNeedsReauth(id: string): void {
  reauthAccounts.delete(id);
  clearRuntimeHealthRecord({
    provider: "codex",
    accountId: id,
    kind: "auth-failed",
  });
}
