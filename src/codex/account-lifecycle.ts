import { removeCodexAccountCredential } from "./account-store";
import { clearAccountNeedsReauth } from "./account-runtime-state";
import { getMainChatgptAccountId } from "./auth-collision";
import { MAIN_CODEX_ACCOUNT_ID, setMainAccountPlan } from "./main-account";
import { clearAccountQuota } from "./quota";
import {
  clearCodexUpstreamHealthForAccount,
  clearThreadAccountMapForAccount,
  hydrateCodexRuntimeHealthForCurrentIdentity,
} from "./routing";
import { invalidateCodexWebSocketsForAccount } from "./websocket-registry";
import { clearMainAccountInfoCache } from "./main-account-cache";
import { forgetCodexAccountPause } from "./account-pause";
import type { OcxConfig } from "../types";

let observedMainChatgptAccountId: string | undefined;

export function purgeCodexAccountRuntimeState(
  accountId: string,
  options: { persisted?: boolean } = {},
): void {
  clearAccountNeedsReauth(accountId, { persisted: options.persisted });
  clearAccountQuota(accountId);
  clearThreadAccountMapForAccount(accountId);
  clearCodexUpstreamHealthForAccount(accountId, {
    persisted: options.persisted,
  });
  if (accountId === MAIN_CODEX_ACCOUNT_ID) clearMainAccountInfoCache();
}

/**
 * The main Codex login is stored under the stable `__main__` alias, while
 * `~/.codex/auth.json` can be replaced with credentials for another physical
 * ChatGPT account. Drop alias-keyed in-memory runtime state when that identity changes so
 * cooldown, quota, reauth, and thread affinity do not leak across accounts. Durable
 * runtime-health records are keyed to the physical identity instead, so they survive
 * the switch and are replayed only when that same identity returns.
 */
export function reconcileMainCodexAccountRuntimeState(): boolean {
  const currentAccountId = getMainChatgptAccountId();
  // A missing/malformed auth.json is an unknown identity, not a confirmed account switch. Keep the
  // prior observation and its safety state until a real account id can be read again.
  if (currentAccountId === null) return false;
  const previousAccountId = observedMainChatgptAccountId;
  observedMainChatgptAccountId = currentAccountId;
  if (previousAccountId === undefined) {
    hydrateCodexRuntimeHealthForCurrentIdentity();
    return false;
  }
  if (previousAccountId === currentAccountId) return false;

  purgeCodexAccountRuntimeState(MAIN_CODEX_ACCOUNT_ID, { persisted: false });
  setMainAccountPlan(null);
  invalidateCodexWebSocketsForAccount(MAIN_CODEX_ACCOUNT_ID);
  hydrateCodexRuntimeHealthForCurrentIdentity();
  return true;
}

export function resetMainCodexAccountIdentityTrackingForTests(): void {
  observedMainChatgptAccountId = undefined;
}

export function deleteCodexAccount(
  runtimeConfig: OcxConfig,
  accountId: string,
): void {
  removeCodexAccountCredential(accountId);
  runtimeConfig.codexAccounts = (runtimeConfig.codexAccounts ?? []).filter(
    (account) => account.isMain || account.id !== accountId,
  );
  forgetCodexAccountPause(runtimeConfig, accountId);
  if (runtimeConfig.activeCodexAccountId === accountId)
    runtimeConfig.activeCodexAccountId = undefined;
  purgeCodexAccountRuntimeState(accountId);
  invalidateCodexWebSocketsForAccount(accountId);
}
