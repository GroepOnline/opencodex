/**
 * Opt-in Cursor OAuth account pool.
 *
 * Affinity is process-local. Cooldowns survive proxy restarts through the
 * runtime-health ledger. Rotation is deliberately reactive: callers may invoke
 * rotateCursorAccountOnQuota only for an explicit, pre-output 429,
 * RESOURCE_EXHAUSTED, or hard-quota failure.
 */
import { createHash } from "node:crypto";
import { POOL_KEY_CURSOR } from "../codex/pool-rotation";
import { classifyCursorUpstreamOutcome } from "../lib/upstream-outcome";
import { getCachedProviderAccountQuota } from "../providers/quota";
import {
  createOAuthAccountPoolRouter,
  OAUTH_POOL_MAX_FAILOVERS_PER_REQUEST,
  OAUTH_POOL_TOKEN_SKEW_MS,
  type OAuthAccountPoolConfig,
  type OAuthAccountSelection,
  type OAuthAccountSelectionReason,
} from "./pool-routing";

const PROVIDER = "cursor";

export const CURSOR_POOL_MAX_FAILOVERS_PER_REQUEST =
  OAUTH_POOL_MAX_FAILOVERS_PER_REQUEST;

export type CursorAccountPoolConfig = OAuthAccountPoolConfig;
export type CursorAccountSelectionReason = OAuthAccountSelectionReason;
export type CursorAccountSelection = OAuthAccountSelection;

const router = createOAuthAccountPoolRouter({
  provider: PROVIDER,
  poolKey: POOL_KEY_CURSOR,
  logPrefix: "cursor-pool",
  rotationEventLabel: "quota",
  sortEligibleWhenNoActiveInFillFirst: false,
  getPoolConfig: (config) => config.cursorAccountPool,
  readUsagePercent: (accountId) => {
    const quota = getCachedProviderAccountQuota(PROVIDER, accountId);
    return (
      quota?.monthlyPercent ?? quota?.fiveHourPercent ?? quota?.weeklyPercent
    );
  },
  isCredentialUsable: (account, _set, now) => {
    const { credential } = account;
    return (
      Boolean(credential.refresh) ||
      credential.expires > now + OAUTH_POOL_TOKEN_SKEW_MS
    );
  },
});

export const {
  getPoolConfig: cursorAccountPoolConfig,
  isPoolEnabled: isCursorAccountPoolEnabled,
  autoSwitchThreshold: cursorAutoSwitchThreshold,
  getAccountHealthSnapshot: getCursorAccountHealthSnapshot,
  getAccountLastUsedAt: getCursorAccountLastUsedAt,
  hydrateAccountHealth: hydrateCursorAccountHealth,
  clearAccountCooldown: clearCursorAccountCooldown,
  clearPoolState: clearCursorAccountPoolState,
  getEligibleAccounts: getEligibleCursorAccounts,
  getPoolRetryAfterSeconds: getCursorPoolRetryAfterSeconds,
  bindSessionAffinity: bindCursorSessionAffinity,
  clearSessionAffinityForAccount: clearCursorSessionAffinityForAccount,
  resolveAccountForSession: resolveCursorAccountForSession,
  rotateAccountOnFailure: rotateCursorAccountOnQuota,
  promoteActiveAccount: promoteCursorActiveAccount,
  resetRoutingForManualSelection: resetCursorRoutingForManualSelection,
  formatProviderForLog: formatCursorProviderForLog,
} = router;

export function cursorSessionKeyFromParts(input: {
  clientThreadId?: string | null;
  sessionIdHeader?: string | null;
  threadIdHeader?: string | null;
  promptCacheKey?: string | null;
  cursorConversationId?: string | null;
}): string | null {
  const source =
    input.clientThreadId?.trim() ||
    input.sessionIdHeader?.trim() ||
    input.threadIdHeader?.trim() ||
    input.promptCacheKey?.trim() ||
    input.cursorConversationId?.trim();
  if (!source) return null;
  return createHash("sha256")
    .update("ocx:cursor-pool:")
    .update(source)
    .digest("hex");
}

export function isCursorPoolRotationError(message: string): boolean {
  const outcome = classifyCursorUpstreamOutcome({ message });
  return (
    outcome === "rate-limit" ||
    outcome === "quota-exhausted" ||
    outcome === "overload"
  );
}

export async function getCursorPoolAccessToken(
  accountId: string,
): Promise<string> {
  const { getValidAccessTokenForAccount } = await import("./index");
  return getValidAccessTokenForAccount(PROVIDER, accountId);
}
