/**
 * Unified opt-in OAuth account pool registry (Anthropic, Cursor, Google Antigravity).
 *
 * Intentionally narrower than the Codex pool (`src/codex/routing.ts`): no mid-session
 * quota rotation, soft-avoid ladders, or probe leases. Affinity is process-local
 * (lost on restart); cooldowns survive proxy restarts through the runtime-health ledger.
 */
import { createHash } from "node:crypto";
import { antigravitySessionId } from "../adapters/google-antigravity-wire";
import { fallbackCodexAccountLogLabel } from "../codex/account-label";
import {
  POOL_KEY_ANTHROPIC,
  POOL_KEY_ANTIGRAVITY,
  POOL_KEY_CURSOR,
} from "../codex/pool-rotation";
import { classifyCursorUpstreamOutcome } from "../lib/upstream-outcome";
import { getCachedProviderAccountQuota } from "../providers/quota";
import type { OcxConfig, OcxParsedRequest } from "../types";
import {
  createOAuthAccountPoolRouter,
  OAUTH_POOL_MAX_FAILOVERS_PER_REQUEST,
  OAUTH_POOL_TOKEN_SKEW_MS,
  type OAuthAccountHealth,
  type OAuthAccountHealthSnapshot,
  type OAuthAccountPoolConfig,
  type OAuthAccountPoolRouter,
  type OAuthAccountSelection,
  type OAuthAccountSelectionReason,
} from "./pool-routing";
import { getAccountCredential, getAccountSet } from "./store";
import type {
  OAuthCooldownClearResult,
  ProviderAccount,
  ProviderAccountSet,
} from "./types";

export {
  OAUTH_POOL_MAX_FAILOVERS_PER_REQUEST,
  type OAuthAccountHealth,
  type OAuthAccountHealthSnapshot,
  type OAuthAccountPoolConfig,
  type OAuthAccountSelection,
  type OAuthAccountSelectionReason,
};

export const OAUTH_POOL_PROVIDERS = [
  "anthropic",
  "cursor",
  "google-antigravity",
] as const;

export type OAuthPoolProvider = (typeof OAUTH_POOL_PROVIDERS)[number];

export function isOAuthPoolProvider(
  provider: string,
): provider is OAuthPoolProvider {
  return (OAUTH_POOL_PROVIDERS as readonly string[]).includes(provider);
}

export interface OAuthPoolCredential {
  accessToken: string;
  projectId?: string;
}

export interface GoogleAntigravityAccountCredential {
  accessToken: string;
  projectId: string;
}

export interface OAuthPoolSessionKeyInput {
  sessionIdHeader?: string | null;
  threadIdHeader?: string | null;
  promptCacheKey?: string | null;
  clientThreadId?: string | null;
  /** When true, prompt_cache_key is a shared Desktop cohort — ignore it for Anthropic affinity. */
  promptCacheKeyIsSharedCohort?: boolean;
  cursorConversationId?: string | null;
  parsed?: Pick<OcxParsedRequest, "context">;
}

export interface RotateOAuthPoolAccountOptions {
  retryAfter?: string | null;
  sessionKey?: string | null;
  now?: number;
}

type CachedQuota = NonNullable<
  ReturnType<typeof getCachedProviderAccountQuota>
>;

export interface OAuthPoolAdapter {
  readonly provider: OAuthPoolProvider;
  readonly poolRotationKey: string;
  readonly maxFailoversPerRequest: number;
  readonly logTag: string;
  readonly rotationReasonLabel: "429" | "quota";
  readonly allCooledLogMessage?: string;
  /** When true, sort eligible accounts lexicographically in pickFillFirst when activeAccountId is unset. */
  readonly sortEligibleWhenActiveUnset: boolean;
  getPoolConfig(config: OcxConfig): OAuthAccountPoolConfig;
  extractUsagePercent(
    quota: CachedQuota | null | undefined,
  ): number | undefined;
  isCredentialUsable(
    account: ProviderAccount,
    set: ProviderAccountSet,
    now: number,
  ): boolean;
  canRefreshAccount(account: ProviderAccount, set: ProviderAccountSet): boolean;
  resolveCredential(accountId: string): Promise<OAuthPoolCredential>;
  buildSessionKey(input: OAuthPoolSessionKeyInput): string | null;
  isRotationError?: (message: string) => boolean;
}

function canRefreshAnthropicFromSet(
  account: ProviderAccount,
  set: ProviderAccountSet,
): boolean {
  if (account.credential.source !== "local-cli") return true;
  return set.activeAccountId === account.id;
}

function hashIfLong(value: string): string {
  return value.length <= 128
    ? value
    : createHash("sha256").update(value).digest("hex");
}

function buildAnthropicSessionKey(
  input: OAuthPoolSessionKeyInput,
): string | null {
  const preferred =
    input.clientThreadId?.trim() ||
    input.sessionIdHeader?.trim() ||
    input.threadIdHeader?.trim() ||
    "";
  if (preferred) return hashIfLong(preferred);
  if (input.promptCacheKeyIsSharedCohort) return null;
  const cacheKey = input.promptCacheKey?.trim() ?? "";
  return cacheKey ? hashIfLong(cacheKey) : null;
}

function buildCursorSessionKey(input: OAuthPoolSessionKeyInput): string | null {
  const promptCacheKey = input.promptCacheKeyIsSharedCohort
    ? undefined
    : input.promptCacheKey?.trim();
  const source =
    input.clientThreadId?.trim() ||
    input.sessionIdHeader?.trim() ||
    input.threadIdHeader?.trim() ||
    promptCacheKey ||
    input.cursorConversationId?.trim();
  if (!source) return null;
  return createHash("sha256")
    .update("ocx:cursor-pool:")
    .update(source)
    .digest("hex");
}

const ANTHROPIC_ADAPTER: OAuthPoolAdapter = {
  provider: "anthropic",
  poolRotationKey: POOL_KEY_ANTHROPIC,
  maxFailoversPerRequest: OAUTH_POOL_MAX_FAILOVERS_PER_REQUEST,
  logTag: "[anthropic-pool]",
  rotationReasonLabel: "429",
  allCooledLogMessage:
    "[anthropic-pool] all eligible Anthropic OAuth accounts are in cooldown; returning 429",
  sortEligibleWhenActiveUnset: true,
  getPoolConfig(config) {
    const raw = config.anthropicAccountPool;
    return raw && typeof raw === "object" ? raw : {};
  },
  extractUsagePercent(quota) {
    return quota?.fiveHourPercent;
  },
  canRefreshAccount: canRefreshAnthropicFromSet,
  isCredentialUsable(account, set, now) {
    if (account.credential.source !== "local-cli") {
      return (
        Boolean(account.credential.refresh.trim()) ||
        account.credential.expires > now + OAUTH_POOL_TOKEN_SKEW_MS
      );
    }
    if (canRefreshAnthropicFromSet(account, set)) return true;
    return account.credential.expires > now + OAUTH_POOL_TOKEN_SKEW_MS;
  },
  async resolveCredential(accountId) {
    const set = getAccountSet("anthropic");
    const account = set?.accounts.find((a) => a.id === accountId);
    if (!set || !account) {
      const { OAuthLoginRequiredError } = await import("./index");
      throw new OAuthLoginRequiredError("anthropic");
    }
    if (account.credential.expires > Date.now() + OAUTH_POOL_TOKEN_SKEW_MS) {
      return { accessToken: account.credential.access };
    }
    if (!canRefreshAnthropicFromSet(account, set)) {
      throw new Error(
        "background local-cli token expired; refuse CLI-adopting refresh for pool",
      );
    }
    const { getValidAccessTokenForAccount } = await import("./index");
    return {
      accessToken: await getValidAccessTokenForAccount("anthropic", accountId),
    };
  },
  buildSessionKey: buildAnthropicSessionKey,
};

const CURSOR_ADAPTER: OAuthPoolAdapter = {
  provider: "cursor",
  poolRotationKey: POOL_KEY_CURSOR,
  maxFailoversPerRequest: OAUTH_POOL_MAX_FAILOVERS_PER_REQUEST,
  logTag: "[cursor-pool]",
  rotationReasonLabel: "quota",
  sortEligibleWhenActiveUnset: false,
  getPoolConfig(config) {
    const raw = config.cursorAccountPool;
    return raw && typeof raw === "object" ? raw : {};
  },
  extractUsagePercent(quota) {
    return (
      quota?.monthlyPercent ?? quota?.fiveHourPercent ?? quota?.weeklyPercent
    );
  },
  canRefreshAccount() {
    return true;
  },
  isCredentialUsable(account, _set, now) {
    const { credential } = account;
    return (
      Boolean(credential.refresh) ||
      credential.expires > now + OAUTH_POOL_TOKEN_SKEW_MS
    );
  },
  async resolveCredential(accountId) {
    const { getValidAccessTokenForAccount } = await import("./index");
    return {
      accessToken: await getValidAccessTokenForAccount("cursor", accountId),
    };
  },
  buildSessionKey: buildCursorSessionKey,
  isRotationError(message) {
    const outcome = classifyCursorUpstreamOutcome({ message });
    return (
      outcome === "rate-limit" ||
      outcome === "quota-exhausted" ||
      outcome === "overload"
    );
  },
};

const GOOGLE_ANTIGRAVITY_ADAPTER: OAuthPoolAdapter = {
  provider: "google-antigravity",
  poolRotationKey: POOL_KEY_ANTIGRAVITY,
  maxFailoversPerRequest: OAUTH_POOL_MAX_FAILOVERS_PER_REQUEST,
  logTag: "[google-antigravity-pool]",
  rotationReasonLabel: "429",
  allCooledLogMessage:
    "[google-antigravity-pool] all eligible accounts are in cooldown; returning 429",
  sortEligibleWhenActiveUnset: true,
  getPoolConfig(config) {
    const raw = config.googleAntigravityAccountPool;
    return raw && typeof raw === "object" ? raw : {};
  },
  extractUsagePercent(quota) {
    return quota?.fiveHourPercent;
  },
  canRefreshAccount() {
    return true;
  },
  isCredentialUsable(account, _set, now) {
    const { credential } = account;
    if (!credential.projectId?.trim()) return false;
    return (
      Boolean(credential.refresh) ||
      credential.expires > now + OAUTH_POOL_TOKEN_SKEW_MS
    );
  },
  async resolveCredential(accountId) {
    const { getValidAccessTokenForAccount, OAuthLoginRequiredError } =
      await import("./index");
    if (!getAccountCredential("google-antigravity", accountId)) {
      throw new OAuthLoginRequiredError("google-antigravity");
    }
    const accessToken = await getValidAccessTokenForAccount(
      "google-antigravity",
      accountId,
    );
    const projectId = getAccountCredential(
      "google-antigravity",
      accountId,
    )?.projectId?.trim();
    if (!projectId) {
      throw new Error(
        "Antigravity account has no Cloud Code Assist project id; re-run `ocx login google-antigravity`",
      );
    }
    return { accessToken, projectId };
  },
  buildSessionKey(input) {
    return input.parsed ? antigravitySessionId(input.parsed) : null;
  },
};

interface RegisteredOAuthPool {
  readonly adapter: OAuthPoolAdapter;
  readonly router: OAuthAccountPoolRouter;
}

function registerPool(adapter: OAuthPoolAdapter): RegisteredOAuthPool {
  const logPrefix = adapter.logTag.replace(/^\[|\]$/g, "");
  const router = createOAuthAccountPoolRouter({
    provider: adapter.provider,
    poolKey: adapter.poolRotationKey,
    logPrefix,
    rotationEventLabel: adapter.rotationReasonLabel,
    allCooledWarningMessage: adapter.allCooledLogMessage,
    sortEligibleWhenNoActiveInFillFirst: adapter.sortEligibleWhenActiveUnset,
    getPoolConfig: (config) => adapter.getPoolConfig(config),
    readUsagePercent: (accountId) =>
      adapter.extractUsagePercent(
        getCachedProviderAccountQuota(adapter.provider, accountId),
      ),
    isCredentialUsable: (account, set, now) =>
      adapter.isCredentialUsable(account, set, now),
  });
  return { adapter, router };
}

const POOL_REGISTRY: Record<OAuthPoolProvider, RegisteredOAuthPool> = {
  anthropic: registerPool(ANTHROPIC_ADAPTER),
  cursor: registerPool(CURSOR_ADAPTER),
  "google-antigravity": registerPool(GOOGLE_ANTIGRAVITY_ADAPTER),
};

function entryFor(provider: OAuthPoolProvider): RegisteredOAuthPool {
  return POOL_REGISTRY[provider];
}

export function getOAuthPoolAdapter(
  provider: OAuthPoolProvider,
): OAuthPoolAdapter {
  return entryFor(provider).adapter;
}

export function getOAuthAccountPoolConfig(
  provider: OAuthPoolProvider,
  config: OcxConfig,
): OAuthAccountPoolConfig {
  return entryFor(provider).router.getPoolConfig(config);
}

export function isOAuthAccountPoolEnabled(
  provider: OAuthPoolProvider,
  config: OcxConfig,
): boolean {
  return entryFor(provider).router.isPoolEnabled(config);
}

export function getOAuthPoolAutoSwitchThreshold(
  provider: OAuthPoolProvider,
  config: OcxConfig,
): number {
  return entryFor(provider).router.autoSwitchThreshold(config);
}

export function getOAuthPoolMaxFailoversPerRequest(
  provider: OAuthPoolProvider,
): number {
  return entryFor(provider).adapter.maxFailoversPerRequest;
}

export function getOAuthAccountHealthSnapshot(
  provider: OAuthPoolProvider,
  accountId: string,
  now = Date.now(),
): OAuthAccountHealthSnapshot | null {
  return entryFor(provider).router.getAccountHealthSnapshot(accountId, now);
}

export function getOAuthAccountLastUsedAt(
  provider: OAuthPoolProvider,
  accountId: string,
): number | undefined {
  return entryFor(provider).router.getAccountLastUsedAt(accountId);
}

export function hydrateOAuthAccountHealth(
  provider: OAuthPoolProvider,
  accountId: string,
  health: OAuthAccountHealth,
  now = Date.now(),
): void {
  entryFor(provider).router.hydrateAccountHealth(accountId, health, now);
}

export function clearOAuthAccountCooldown(
  provider: OAuthPoolProvider,
  accountId: string,
): OAuthCooldownClearResult {
  return entryFor(provider).router.clearAccountCooldown(accountId);
}

/** Test / logout helper. */
export function clearOAuthAccountPoolState(provider: OAuthPoolProvider): void {
  entryFor(provider).router.clearPoolState();
}

export function getEligibleOAuthAccounts(
  provider: OAuthPoolProvider,
  now = Date.now(),
): string[] {
  return entryFor(provider).router.getEligibleAccounts(now);
}

export function getOAuthPoolRetryAfterSeconds(
  provider: OAuthPoolProvider,
  now = Date.now(),
): number | null {
  return entryFor(provider).router.getPoolRetryAfterSeconds(now);
}

export function resolveOAuthAccountForSession(
  provider: OAuthPoolProvider,
  sessionKey: string | null | undefined,
  config: OcxConfig,
  now = Date.now(),
): OAuthAccountSelection {
  return entryFor(provider).router.resolveAccountForSession(
    sessionKey,
    config,
    now,
  );
}

export function bindOAuthSessionAffinity(
  provider: OAuthPoolProvider,
  sessionKey: string | null | undefined,
  accountId: string,
  now = Date.now(),
): void {
  entryFor(provider).router.bindSessionAffinity(sessionKey, accountId, now);
}

export function clearOAuthSessionAffinityForAccount(
  provider: OAuthPoolProvider,
  accountId: string,
): void {
  entryFor(provider).router.clearSessionAffinityForAccount(accountId);
}

/**
 * Drop a session's binding to `accountId`, leaving other sessions untouched and
 * ignoring a session that has already moved to a different account.
 */
export function releaseOAuthSessionAffinity(
  provider: OAuthPoolProvider,
  sessionKey: string | null | undefined,
  accountId: string,
): void {
  entryFor(provider).router.releaseSessionAffinity(sessionKey, accountId);
}

export function rotateOAuthPoolAccount(
  provider: OAuthPoolProvider,
  config: OcxConfig,
  failedAccountId: string,
  opts: RotateOAuthPoolAccountOptions = {},
): string | null {
  return entryFor(provider).router.rotateAccountOnFailure(
    config,
    failedAccountId,
    opts.retryAfter,
    opts.sessionKey,
    opts.now,
  );
}

export function isOAuthPoolRotationError(
  provider: OAuthPoolProvider,
  message: string,
): boolean {
  return entryFor(provider).adapter.isRotationError?.(message) ?? false;
}

export function promoteOAuthActiveAccount(
  provider: OAuthPoolProvider,
  accountId: string,
): void {
  entryFor(provider).router.promoteActiveAccount(accountId);
}

export function resetOAuthRoutingForManualSelection(
  provider: OAuthPoolProvider,
  accountId: string,
): void {
  entryFor(provider).router.resetRoutingForManualSelection(accountId);
}

export function getOAuthPoolCredential(
  provider: "google-antigravity",
  accountId: string,
): Promise<GoogleAntigravityAccountCredential>;
export function getOAuthPoolCredential(
  provider: OAuthPoolProvider,
  accountId: string,
): Promise<OAuthPoolCredential>;
export function getOAuthPoolCredential(
  provider: OAuthPoolProvider,
  accountId: string,
): Promise<OAuthPoolCredential> {
  return entryFor(provider).adapter.resolveCredential(accountId);
}

export function canRefreshOAuthPoolAccount(
  provider: OAuthPoolProvider,
  accountId: string,
): boolean {
  const set = getAccountSet(provider);
  if (!set) return false;
  const account = set.accounts.find((a) => a.id === accountId);
  if (!account) return false;
  return entryFor(provider).adapter.canRefreshAccount(account, set);
}

export function buildOAuthPoolSessionKey(
  provider: OAuthPoolProvider,
  input: OAuthPoolSessionKeyInput,
): string | null {
  return entryFor(provider).adapter.buildSessionKey(input);
}

export function formatOAuthAccountOrdinal(accountId: string): string {
  return fallbackCodexAccountLogLabel(accountId);
}

export function formatOAuthProviderForLog(
  provider: OAuthPoolProvider,
  accountId: string | null | undefined,
  providerName: string = provider,
): string {
  if (!accountId) return providerName;
  return `${providerName}-${formatOAuthAccountOrdinal(accountId)}`;
}
