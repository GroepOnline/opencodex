/**
 * Opt-in Google Antigravity OAuth account pool.
 *
 * This is deliberately narrower than Codex routing. It keeps process-local session
 * affinity, persists cooldowns across proxy restarts through the runtime-health
 * ledger, and rotates only after an explicit upstream 429 response.
 */
import { antigravitySessionId } from "../adapters/google-antigravity-wire";
import { POOL_KEY_ANTIGRAVITY } from "../codex/pool-rotation";
import { getCachedProviderAccountQuota } from "../providers/quota";
import type { OcxParsedRequest } from "../types";
import {
  createOAuthAccountPoolRouter,
  OAUTH_POOL_MAX_FAILOVERS_PER_REQUEST,
  OAUTH_POOL_TOKEN_SKEW_MS,
  type OAuthAccountPoolConfig,
  type OAuthAccountSelection,
  type OAuthAccountSelectionReason,
} from "./pool-routing";
import { getAccountCredential } from "./store";

const PROVIDER = "google-antigravity";

/** Cap same-request 429 rotations so short Retry-After values cannot loop forever. */
export const GOOGLE_ANTIGRAVITY_POOL_MAX_FAILOVERS_PER_REQUEST =
  OAUTH_POOL_MAX_FAILOVERS_PER_REQUEST;

export type GoogleAntigravityAccountPoolConfig = OAuthAccountPoolConfig;
export type GoogleAntigravityAccountSelectionReason =
  OAuthAccountSelectionReason;
export type GoogleAntigravityAccountSelection = OAuthAccountSelection;

export interface GoogleAntigravityAccountCredential {
  accessToken: string;
  projectId: string;
}

const router = createOAuthAccountPoolRouter({
  provider: PROVIDER,
  poolKey: POOL_KEY_ANTIGRAVITY,
  logPrefix: "google-antigravity-pool",
  rotationEventLabel: "429",
  allCooledWarningMessage:
    "[google-antigravity-pool] all eligible accounts are in cooldown; returning 429",
  getPoolConfig: (config) => config.googleAntigravityAccountPool,
  readUsagePercent: (accountId) =>
    getCachedProviderAccountQuota(PROVIDER, accountId)?.fiveHourPercent,
  isCredentialUsable: (account, _set, now) => {
    const { credential } = account;
    if (!credential.projectId?.trim()) return false;
    return (
      Boolean(credential.refresh) ||
      credential.expires > now + OAUTH_POOL_TOKEN_SKEW_MS
    );
  },
});

export const {
  getPoolConfig: googleAntigravityAccountPoolConfig,
  isPoolEnabled: isGoogleAntigravityAccountPoolEnabled,
  autoSwitchThreshold: googleAntigravityAutoSwitchThreshold,
  getAccountHealthSnapshot: getGoogleAntigravityAccountHealthSnapshot,
  getAccountLastUsedAt: getGoogleAntigravityAccountLastUsedAt,
  hydrateAccountHealth: hydrateGoogleAntigravityAccountHealth,
  clearAccountCooldown: clearGoogleAntigravityAccountCooldown,
  clearPoolState: clearGoogleAntigravityAccountPoolState,
  getEligibleAccounts: getEligibleGoogleAntigravityAccounts,
  getPoolRetryAfterSeconds: getGoogleAntigravityPoolRetryAfterSeconds,
  bindSessionAffinity: bindGoogleAntigravitySessionAffinity,
  clearSessionAffinityForAccount:
    clearGoogleAntigravitySessionAffinityForAccount,
  releaseSessionAffinity: releaseGoogleAntigravitySessionAffinity,
  resolveAccountForSession: resolveGoogleAntigravityAccountForSession,
  rotateAccountOnFailure: rotateGoogleAntigravityAccountOn429,
  promoteActiveAccount: promoteGoogleAntigravityActiveAccount,
  resetRoutingForManualSelection:
    resetGoogleAntigravityRoutingForManualSelection,
  formatAccountOrdinal: formatGoogleAntigravityAccountOrdinal,
  formatProviderForLog: formatGoogleAntigravityProviderForLog,
} = router;

export function googleAntigravitySessionKey(
  parsed: Pick<OcxParsedRequest, "context">,
): string {
  return antigravitySessionId(parsed);
}

/**
 * Resolve the token and project from the same account. Refresh may update projectId,
 * so the credential is re-read after token resolution.
 */
export async function getGoogleAntigravityPoolCredential(
  accountId: string,
): Promise<GoogleAntigravityAccountCredential> {
  const { getValidAccessTokenForAccount, OAuthLoginRequiredError } =
    await import("./index");
  if (!getAccountCredential(PROVIDER, accountId)) {
    throw new OAuthLoginRequiredError(PROVIDER);
  }
  const accessToken = await getValidAccessTokenForAccount(PROVIDER, accountId);
  const projectId = getAccountCredential(
    PROVIDER,
    accountId,
  )?.projectId?.trim();
  if (!projectId) {
    throw new Error(
      "Antigravity account has no Cloud Code Assist project id; re-run `ocx login google-antigravity`",
    );
  }
  return { accessToken, projectId };
}
