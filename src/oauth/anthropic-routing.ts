/**
 * Opt-in Anthropic OAuth account pool (#294).
 *
 * Default OFF. When enabled:
 * - Sticky session affinity across requests that share a session key
 * - 429 cools the failed account and fails over to another eligible account
 * - New sessions use `strategy` (default quota): lowest known fiveHour usage (#493),
 *   round-robin, or fill-first — affinity still wins for bound sessions
 *
 * Intentionally narrower than the Codex pool: no mid-session quota rotation,
 * soft-avoid ladders, or probe leases. Anthropic OAuth is ToS-sensitive.
 */
import { createHash } from "node:crypto";
import { POOL_KEY_ANTHROPIC } from "../codex/pool-rotation";
import { getCachedProviderAccountQuota } from "../providers/quota";
import type { OcxConfig } from "../types";
import {
  createOAuthAccountPoolRouter,
  OAUTH_POOL_MAX_FAILOVERS_PER_REQUEST,
  OAUTH_POOL_TOKEN_SKEW_MS,
  type OAuthAccountPoolConfig,
  type OAuthAccountSelection,
  type OAuthAccountSelectionReason,
} from "./pool-routing";
import { getAccountSet } from "./store";
import type { ProviderAccount, ProviderAccountSet } from "./types";

const PROVIDER = "anthropic";

/** Cap same-request 429 rotations so short Retry-After cannot infinite-loop. */
export const ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST =
  OAUTH_POOL_MAX_FAILOVERS_PER_REQUEST;

export type AnthropicAccountPoolConfig = OAuthAccountPoolConfig;
export type AnthropicAccountSelectionReason = OAuthAccountSelectionReason;
export type AnthropicAccountSelection = OAuthAccountSelection;

function canRefreshPoolAccountFromSet(
  account: ProviderAccount,
  set: ProviderAccountSet,
): boolean {
  if (account.credential.source !== "local-cli") return true;
  return set.activeAccountId === account.id;
}

/** Background `local-cli` slots with expired access are not pool-eligible (identity adoption risk). */
function isPoolCredentialUsable(
  account: ProviderAccount,
  set: ProviderAccountSet,
  now: number,
): boolean {
  if (account.credential.source !== "local-cli") return true;
  if (canRefreshPoolAccountFromSet(account, set)) return true;
  return account.credential.expires > now + OAUTH_POOL_TOKEN_SKEW_MS;
}

const router = createOAuthAccountPoolRouter({
  provider: PROVIDER,
  poolKey: POOL_KEY_ANTHROPIC,
  logPrefix: "anthropic-pool",
  rotationEventLabel: "429",
  allCooledWarningMessage:
    "[anthropic-pool] all eligible Anthropic OAuth accounts are in cooldown; returning 429",
  getPoolConfig: (config) => config.anthropicAccountPool,
  readUsagePercent: (accountId) =>
    getCachedProviderAccountQuota(PROVIDER, accountId)?.fiveHourPercent,
  isCredentialUsable: isPoolCredentialUsable,
});

export const {
  getPoolConfig: anthropicAccountPoolConfig,
  isPoolEnabled: isAnthropicAccountPoolEnabled,
  autoSwitchThreshold: anthropicAutoSwitchThreshold,
  getAccountHealthSnapshot: getAnthropicAccountHealthSnapshot,
  getAccountLastUsedAt: getAnthropicAccountLastUsedAt,
  hydrateAccountHealth: hydrateAnthropicAccountHealth,
  clearAccountCooldown: clearAnthropicAccountCooldown,
  clearPoolState: clearAnthropicAccountPoolState,
  getEligibleAccounts: getEligibleAnthropicAccounts,
  getPoolRetryAfterSeconds: getAnthropicPoolRetryAfterSeconds,
  resolveAccountForSession: resolveAnthropicAccountForSession,
  bindSessionAffinity: bindAnthropicSessionAffinity,
  clearSessionAffinityForAccount: clearAnthropicSessionAffinityForAccount,
  rotateAccountOnFailure: rotateAnthropicAccountOn429,
  promoteActiveAccount: promoteAnthropicActiveAccount,
  resetRoutingForManualSelection: resetAnthropicRoutingForManualSelection,
  formatAccountOrdinal: formatAnthropicAccountOrdinal,
} = router;

/**
 * Resolve a bearer for pool traffic without adopting a newer global Claude CLI
 * credential into a background multiauth `local-cli` slot (same fail-closed rule
 * as quota probes).
 */
export async function getAnthropicPoolAccessToken(
  accountId: string,
): Promise<string> {
  const set = getAccountSet(PROVIDER);
  const account = set?.accounts.find((a) => a.id === accountId);
  if (!set || !account) {
    const { OAuthLoginRequiredError } = await import("./index");
    throw new OAuthLoginRequiredError(PROVIDER);
  }
  if (account.credential.expires > Date.now() + OAUTH_POOL_TOKEN_SKEW_MS) {
    return account.credential.access;
  }
  if (!canRefreshPoolAccountFromSet(account, set)) {
    throw new Error(
      "background local-cli token expired; refuse CLI-adopting refresh for pool",
    );
  }
  const { getValidAccessTokenForAccount } = await import("./index");
  return getValidAccessTokenForAccount(PROVIDER, accountId);
}

/**
 * Whether the pool may refresh this account's token. Background `local-cli` slots must not
 * adopt the global Claude CLI credential (same fail-closed rule as quota probes).
 */
export function canRefreshAnthropicPoolAccount(accountId: string): boolean {
  const set = getAccountSet(PROVIDER);
  if (!set) return false;
  const account = set.accounts.find((a) => a.id === accountId);
  if (!account) return false;
  return canRefreshPoolAccountFromSet(account, set);
}

export function formatAnthropicProviderForLog(
  providerName: string,
  accountId: string | null | undefined,
  _config?: OcxConfig,
): string {
  if (!accountId) return providerName;
  return `${providerName}-${formatAnthropicAccountOrdinal(accountId)}`;
}

/**
 * Build a sticky session key from Claude/Responses headers.
 * Prefer true session/thread ids; do not use Desktop shared cache-cohort prompt_cache_key
 * alone (those collide across conversations).
 */
export function anthropicSessionKeyFromParts(input: {
  sessionIdHeader?: string | null;
  threadIdHeader?: string | null;
  promptCacheKey?: string | null;
  clientThreadId?: string | null;
  /** When true, prompt_cache_key is a shared Desktop cohort — ignore it for affinity. */
  promptCacheKeyIsSharedCohort?: boolean;
}): string | null {
  const preferred = (
    input.clientThreadId ??
    input.sessionIdHeader ??
    input.threadIdHeader ??
    ""
  ).trim();
  if (preferred) {
    return preferred.length <= 128
      ? preferred
      : createHash("sha256").update(preferred).digest("hex");
  }
  if (input.promptCacheKeyIsSharedCohort) return null;
  const cacheKey = input.promptCacheKey?.trim() ?? "";
  if (!cacheKey) return null;
  return cacheKey.length <= 128
    ? cacheKey
    : createHash("sha256").update(cacheKey).digest("hex");
}
