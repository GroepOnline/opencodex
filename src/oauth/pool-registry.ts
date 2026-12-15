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
  normalizeAccountPoolStickyLimit,
  normalizeAccountPoolStrategy,
  notePoolRotationFailure,
  notePoolRotationSuccess,
  pickRoundRobinAccount,
  POOL_KEY_ANTHROPIC,
  POOL_KEY_ANTIGRAVITY,
  POOL_KEY_CURSOR,
  seedPoolRotationAccount,
} from "../codex/pool-rotation";
import { classifyCursorUpstreamOutcome } from "../lib/upstream-outcome";
import { getCachedProviderAccountQuota } from "../providers/quota";
import {
  clearRuntimeHealthForProvider,
  clearRuntimeHealthRecord,
  persistRuntimeHealthCooldown,
  registerRuntimeHealthHydrator,
} from "../accounts/runtime-health";
import type {
  OcxAccountPoolRotationStrategy,
  OcxConfig,
  OcxParsedRequest,
} from "../types";
import type {
  OAuthCooldownClearResult,
  ProviderAccount,
  ProviderAccountSet,
} from "./types";
import { isProviderAccountSelectable } from "./account-expiry";
import { getAccountCredential, getAccountSet, setActiveAccount } from "./store";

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

const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 15 * 60_000;
const AFFINITY_IDLE_TTL_MS = 24 * 60 * 60_000;
const MAX_AFFINITY_ENTRIES = 2_000;
const UNKNOWN_USAGE_SCORE = 100;
const DEFAULT_AUTO_SWITCH_THRESHOLD = 80;
const TOKEN_SKEW_MS = 60_000;

/** Cap same-request failover rotations so short Retry-After values cannot loop forever. */
export const OAUTH_POOL_MAX_FAILOVERS_PER_REQUEST = 3;

export interface OAuthAccountPoolConfig {
  enabled?: boolean;
  /** Usage % for new-session pick. Default 80. 0 = disable quota-based pick (active / affinity only). */
  autoSwitchThreshold?: number;
  /** New-session rotation strategy. Default quota. */
  strategy?: OcxAccountPoolRotationStrategy;
  /** Successful new-session binds retained on one round-robin selection. Default 1; range 1..100. */
  stickyLimit?: number;
}

export interface OAuthAccountHealth {
  cooldownUntil: number;
  cooldownSource: "retry-after" | "default";
}

export interface OAuthAccountHealthSnapshot {
  cooldownUntil?: number;
  cooldownSource?: OAuthAccountHealth["cooldownSource"];
}

interface AffinityEntry {
  accountId: string;
  lastUsedAt: number;
}

export type OAuthAccountSelectionReason =
  | "pool-disabled"
  | "affinity"
  | "active"
  | "lowest-usage"
  | "only-eligible"
  | "round-robin"
  | "fill-first"
  | "none"
  | "all-cooled";

export interface OAuthAccountSelection {
  accountId: string | null;
  reason: OAuthAccountSelectionReason;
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

function parseRetryAfterMs(
  value: string | null | undefined,
  now: number,
): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(Math.max(Math.ceil(seconds * 1_000), 1), MAX_COOLDOWN_MS);
    }
  }
  const timestamp = Date.parse(text);
  if (!Number.isFinite(timestamp)) return undefined;
  const delay = timestamp - now;
  return delay > 0 ? Math.min(delay, MAX_COOLDOWN_MS) : undefined;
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
  const preferred = (
    input.clientThreadId ??
    input.sessionIdHeader ??
    input.threadIdHeader ??
    ""
  ).trim();
  if (preferred) return hashIfLong(preferred);
  if (input.promptCacheKeyIsSharedCohort) return null;
  const cacheKey = input.promptCacheKey?.trim() ?? "";
  return cacheKey ? hashIfLong(cacheKey) : null;
}

function buildCursorSessionKey(input: OAuthPoolSessionKeyInput): string | null {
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
    if (account.credential.source !== "local-cli") return true;
    if (canRefreshAnthropicFromSet(account, set)) return true;
    return account.credential.expires > now + TOKEN_SKEW_MS;
  },
  async resolveCredential(accountId) {
    const set = getAccountSet("anthropic");
    const account = set?.accounts.find((a) => a.id === accountId);
    if (!set || !account) {
      const { OAuthLoginRequiredError } = await import("./index");
      throw new OAuthLoginRequiredError("anthropic");
    }
    if (account.credential.expires > Date.now() + TOKEN_SKEW_MS) {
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
      Boolean(credential.refresh) || credential.expires > now + TOKEN_SKEW_MS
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
      Boolean(credential.refresh) || credential.expires > now + TOKEN_SKEW_MS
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

class OAuthPoolEngine {
  readonly adapter: OAuthPoolAdapter;
  private readonly upstreamHealth = new Map<string, OAuthAccountHealth>();
  private readonly sessionAffinity = new Map<string, AffinityEntry>();

  constructor(adapter: OAuthPoolAdapter) {
    this.adapter = adapter;
  }

  poolConfig(config: OcxConfig): OAuthAccountPoolConfig {
    return this.adapter.getPoolConfig(config);
  }

  isEnabled(config: OcxConfig): boolean {
    return this.poolConfig(config).enabled === true;
  }

  autoSwitchThreshold(config: OcxConfig): number {
    const value = this.poolConfig(config).autoSwitchThreshold;
    if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 100
    ) {
      return value;
    }
    return DEFAULT_AUTO_SWITCH_THRESHOLD;
  }

  private poolStrategy(config: OcxConfig): OcxAccountPoolRotationStrategy {
    return normalizeAccountPoolStrategy(this.poolConfig(config).strategy);
  }

  private stickyLimit(config: OcxConfig): number {
    return normalizeAccountPoolStickyLimit(this.poolConfig(config).stickyLimit);
  }

  getHealthSnapshot(
    accountId: string,
    now = Date.now(),
  ): OAuthAccountHealthSnapshot | null {
    const entry = this.upstreamHealth.get(accountId);
    if (!entry) return null;
    if (entry.cooldownUntil <= now) {
      this.upstreamHealth.delete(accountId);
      return null;
    }
    return {
      cooldownUntil: entry.cooldownUntil,
      cooldownSource: entry.cooldownSource,
    };
  }

  getLastUsedAt(accountId: string): number | undefined {
    let latest: number | undefined;
    for (const entry of this.sessionAffinity.values()) {
      if (entry.accountId !== accountId) continue;
      if (latest === undefined || entry.lastUsedAt > latest) {
        latest = entry.lastUsedAt;
      }
    }
    return latest;
  }

  hydrateHealth(
    accountId: string,
    health: OAuthAccountHealth,
    now = Date.now(),
  ): void {
    if (health.cooldownUntil <= now) return;
    this.upstreamHealth.set(accountId, health);
  }

  clearCooldown(accountId: string): OAuthCooldownClearResult {
    const removed = this.upstreamHealth.delete(accountId);
    const persistenceApplied = clearRuntimeHealthRecord({
      provider: this.adapter.provider,
      accountId,
      kind: "cooldown",
    });
    return { cleared: removed, persistenceApplied };
  }

  clearState(): void {
    this.upstreamHealth.clear();
    this.sessionAffinity.clear();
    clearRuntimeHealthForProvider(this.adapter.provider, "cooldown");
  }

  private isCooled(accountId: string, now: number): boolean {
    return this.getHealthSnapshot(accountId, now) !== null;
  }

  private rawUsagePercent(accountId: string): number | undefined {
    const quota = getCachedProviderAccountQuota(
      this.adapter.provider,
      accountId,
    );
    const value = this.adapter.extractUsagePercent(quota);
    return typeof value === "number" && Number.isFinite(value)
      ? value
      : undefined;
  }

  private hasKnownUsage(accountId: string): boolean {
    return this.rawUsagePercent(accountId) !== undefined;
  }

  private usageScore(accountId: string): number {
    const value = this.rawUsagePercent(accountId);
    if (value === undefined) return UNKNOWN_USAGE_SCORE;
    return Math.max(0, Math.min(100, value));
  }

  private isUnderFillFirstThreshold(
    config: OcxConfig,
    accountId: string,
  ): boolean {
    const threshold = this.autoSwitchThreshold(config);
    if (threshold <= 0 || !this.hasKnownUsage(accountId)) return true;
    return this.usageScore(accountId) < threshold;
  }

  private getEligibleFromSet(set: ProviderAccountSet, now: number): string[] {
    return set.accounts
      .filter(
        (account) =>
          isProviderAccountSelectable(account, now) &&
          !this.isCooled(account.id, now) &&
          this.adapter.isCredentialUsable(account, set, now),
      )
      .map((account) => account.id);
  }

  getEligibleAccounts(now = Date.now()): string[] {
    const set = getAccountSet(this.adapter.provider);
    if (!set) return [];
    return this.getEligibleFromSet(set, now);
  }

  getRetryAfterSeconds(now = Date.now()): number | null {
    const set = getAccountSet(this.adapter.provider);
    if (!set) return null;
    let earliest: number | null = null;
    for (const account of set.accounts) {
      const until = this.getHealthSnapshot(account.id, now)?.cooldownUntil;
      if (until && (earliest === null || until < earliest)) earliest = until;
    }
    if (earliest === null || earliest <= now) return null;
    return Math.max(1, Math.ceil((earliest - now) / 1_000));
  }

  private pickLowestUsage(
    eligible: string[],
    excludeId?: string,
  ): string | null {
    const candidates =
      excludeId === undefined
        ? eligible
        : eligible.filter((id) => id !== excludeId);
    if (candidates.length === 0) return null;
    let best = candidates[0]!;
    let bestScore = this.usageScore(best);
    for (let i = 1; i < candidates.length; i++) {
      const id = candidates[i]!;
      const score = this.usageScore(id);
      if (score < bestScore) {
        best = id;
        bestScore = score;
      }
    }
    return best;
  }

  private pickNextFillFirst(
    config: OcxConfig,
    afterId: string,
    eligible: string[],
    set: ProviderAccountSet,
  ): string | null {
    if (eligible.length === 0) return null;
    const ordered = [...eligible].sort((a, b) => a.localeCompare(b));
    const eligibleSet = new Set(eligible);
    const stableAll = set.accounts
      .map((account) => account.id)
      .sort((a, b) => a.localeCompare(b));
    const startIdx = stableAll.indexOf(afterId);
    if (startIdx < 0) {
      return (
        ordered.find((id) => this.isUnderFillFirstThreshold(config, id)) ??
        ordered[0] ??
        null
      );
    }
    let fallback: string | null = null;
    for (let step = 1; step <= stableAll.length; step++) {
      const candidate = stableAll[(startIdx + step) % stableAll.length]!;
      if (!eligibleSet.has(candidate)) continue;
      fallback ??= candidate;
      if (this.isUnderFillFirstThreshold(config, candidate)) return candidate;
    }
    return fallback ?? ordered[0] ?? null;
  }

  private pickFillFirst(
    config: OcxConfig,
    set: ProviderAccountSet,
    eligible: string[],
  ): string | null {
    if (eligible.length === 0) return null;
    const active = set.activeAccountId;
    if (
      active &&
      eligible.includes(active) &&
      this.isUnderFillFirstThreshold(config, active)
    ) {
      return active;
    }
    if (!active) {
      const candidates = this.adapter.sortEligibleWhenActiveUnset
        ? [...eligible].sort((a, b) => a.localeCompare(b))
        : eligible;
      return (
        candidates.find((id) => this.isUnderFillFirstThreshold(config, id)) ??
        candidates[0] ??
        null
      );
    }
    return this.pickNextFillFirst(config, active, eligible, set);
  }

  private pickQuotaAccount(
    config: OcxConfig,
    activeId: string,
    eligible: string[],
  ): OAuthAccountSelection {
    const activeOk = eligible.includes(activeId);
    const threshold = this.autoSwitchThreshold(config);
    if (
      activeOk &&
      (threshold <= 0 ||
        !this.hasKnownUsage(activeId) ||
        this.usageScore(activeId) < threshold)
    ) {
      return { accountId: activeId, reason: "active" };
    }
    if (threshold > 0) {
      const picked = this.pickLowestUsage(eligible);
      if (picked) {
        return {
          accountId: picked,
          reason: activeOk && picked === activeId ? "active" : "lowest-usage",
        };
      }
      return { accountId: null, reason: "none" };
    }
    const picked = this.pickLowestUsage(eligible, activeId);
    return picked
      ? { accountId: picked, reason: "only-eligible" }
      : { accountId: null, reason: "none" };
  }

  private pickNewSessionAccount(
    config: OcxConfig,
    set: ProviderAccountSet,
    eligible: string[],
  ): OAuthAccountSelection {
    const strategy = this.poolStrategy(config);
    if (strategy === "round-robin") {
      const limit = this.stickyLimit(config);
      const picked = pickRoundRobinAccount(
        this.adapter.poolRotationKey,
        eligible,
        limit,
      );
      if (!picked) return { accountId: null, reason: "none" };
      notePoolRotationSuccess(this.adapter.poolRotationKey, picked, limit);
      return { accountId: picked, reason: "round-robin" };
    }
    if (strategy === "fill-first") {
      const picked = this.pickFillFirst(config, set, eligible);
      return picked
        ? { accountId: picked, reason: "fill-first" }
        : { accountId: null, reason: "none" };
    }
    return this.pickQuotaAccount(config, set.activeAccountId, eligible);
  }

  private pickAlternate(
    config: OcxConfig,
    excludeId: string,
    now: number,
  ): string | null {
    const set = getAccountSet(this.adapter.provider);
    if (!set) return null;
    const eligible = this.getEligibleFromSet(set, now).filter(
      (id) => id !== excludeId,
    );
    const strategy = this.poolStrategy(config);
    if (strategy === "round-robin") {
      return pickRoundRobinAccount(
        this.adapter.poolRotationKey,
        eligible,
        this.stickyLimit(config),
      );
    }
    if (strategy === "fill-first") {
      return this.pickNextFillFirst(config, excludeId, eligible, set);
    }
    return this.pickLowestUsage(eligible);
  }

  private pruneExpiredAffinity(now: number): void {
    for (const [key, entry] of this.sessionAffinity) {
      if (now - entry.lastUsedAt > AFFINITY_IDLE_TTL_MS) {
        this.sessionAffinity.delete(key);
      }
    }
    if (this.sessionAffinity.size <= MAX_AFFINITY_ENTRIES) return;
    const sorted = [...this.sessionAffinity.entries()].sort(
      (left, right) => left[1].lastUsedAt - right[1].lastUsedAt,
    );
    const drop = this.sessionAffinity.size - MAX_AFFINITY_ENTRIES;
    for (let i = 0; i < drop; i++) {
      this.sessionAffinity.delete(sorted[i]![0]);
    }
  }

  bindAffinity(
    sessionKey: string | null | undefined,
    accountId: string,
    now = Date.now(),
  ): void {
    const key = sessionKey?.trim();
    if (!key) return;
    this.sessionAffinity.set(key, { accountId, lastUsedAt: now });
    this.pruneExpiredAffinity(now);
  }

  clearAffinityForAccount(accountId: string): void {
    for (const [key, entry] of this.sessionAffinity) {
      if (entry.accountId === accountId) this.sessionAffinity.delete(key);
    }
  }

  releaseAffinity(
    sessionKey: string | null | undefined,
    accountId: string,
  ): void {
    const key = sessionKey?.trim();
    if (!key) return;
    if (this.sessionAffinity.get(key)?.accountId === accountId) {
      this.sessionAffinity.delete(key);
    }
  }

  resolveAccountForSession(
    sessionKey: string | null | undefined,
    config: OcxConfig,
    now = Date.now(),
  ): OAuthAccountSelection {
    this.pruneExpiredAffinity(now);
    const set = getAccountSet(this.adapter.provider);
    if (!set || set.accounts.length === 0) {
      return { accountId: null, reason: "none" };
    }
    if (!this.isEnabled(config)) {
      return { accountId: set.activeAccountId, reason: "pool-disabled" };
    }

    const eligible = this.getEligibleFromSet(set, now);
    const key = sessionKey?.trim() ?? "";
    if (key) {
      const affined = this.sessionAffinity.get(key);
      if (affined && eligible.includes(affined.accountId)) {
        affined.lastUsedAt = now;
        return { accountId: affined.accountId, reason: "affinity" };
      }
      this.sessionAffinity.delete(key);
    }

    const strategy = this.poolStrategy(config);
    if (
      !key &&
      strategy !== "quota" &&
      eligible.includes(set.activeAccountId)
    ) {
      return { accountId: set.activeAccountId, reason: "active" };
    }

    const selection = this.pickNewSessionAccount(config, set, eligible);
    if (!selection.accountId) {
      const anyCooled = set.accounts.some((account) =>
        this.isCooled(account.id, now),
      );
      return { accountId: null, reason: anyCooled ? "all-cooled" : "none" };
    }

    if (key) this.bindAffinity(key, selection.accountId, now);
    return selection;
  }

  rotateAccount(
    config: OcxConfig,
    failedAccountId: string,
    opts: RotateOAuthPoolAccountOptions = {},
  ): string | null {
    if (!this.isEnabled(config)) return null;
    const now = opts.now ?? Date.now();
    const parsedRetry = parseRetryAfterMs(opts.retryAfter, now);
    const health: OAuthAccountHealth = {
      cooldownUntil: now + (parsedRetry ?? DEFAULT_COOLDOWN_MS),
      cooldownSource: parsedRetry ? "retry-after" : "default",
    };
    this.upstreamHealth.set(failedAccountId, health);
    persistRuntimeHealthCooldown({
      provider: this.adapter.provider,
      accountId: failedAccountId,
      until: health.cooldownUntil,
      cooldownSource: health.cooldownSource,
      now,
    });
    this.clearAffinityForAccount(failedAccountId);
    notePoolRotationFailure(this.adapter.poolRotationKey, failedAccountId);

    const next = this.pickAlternate(config, failedAccountId, now);
    if (!next) {
      if (this.adapter.allCooledLogMessage) {
        console.warn(this.adapter.allCooledLogMessage);
      }
      return null;
    }

    this.bindAffinity(opts.sessionKey, next, now);
    console.warn(
      `${this.adapter.logTag} ${this.adapter.rotationReasonLabel} on ${formatOAuthAccountOrdinal(failedAccountId)}; failing over to ${formatOAuthAccountOrdinal(next)}`,
    );
    return next;
  }

  promoteActiveAccount(accountId: string): void {
    void setActiveAccount(this.adapter.provider, accountId).catch(() => {
      /* best-effort */
    });
  }

  resetForManualSelection(accountId: string): void {
    this.sessionAffinity.clear();
    seedPoolRotationAccount(this.adapter.poolRotationKey, accountId);
  }

  canRefreshAccount(accountId: string): boolean {
    const set = getAccountSet(this.adapter.provider);
    if (!set) return false;
    const account = set.accounts.find((a) => a.id === accountId);
    if (!account) return false;
    return this.adapter.canRefreshAccount(account, set);
  }
}

const POOL_ENGINES: Record<OAuthPoolProvider, OAuthPoolEngine> = {
  anthropic: new OAuthPoolEngine(ANTHROPIC_ADAPTER),
  cursor: new OAuthPoolEngine(CURSOR_ADAPTER),
  "google-antigravity": new OAuthPoolEngine(GOOGLE_ANTIGRAVITY_ADAPTER),
};

function engineFor(provider: OAuthPoolProvider): OAuthPoolEngine {
  return POOL_ENGINES[provider];
}

export function getOAuthPoolAdapter(
  provider: OAuthPoolProvider,
): OAuthPoolAdapter {
  return engineFor(provider).adapter;
}

export function getOAuthAccountPoolConfig(
  provider: OAuthPoolProvider,
  config: OcxConfig,
): OAuthAccountPoolConfig {
  return engineFor(provider).poolConfig(config);
}

export function isOAuthAccountPoolEnabled(
  provider: OAuthPoolProvider,
  config: OcxConfig,
): boolean {
  return engineFor(provider).isEnabled(config);
}

export function getOAuthPoolAutoSwitchThreshold(
  provider: OAuthPoolProvider,
  config: OcxConfig,
): number {
  return engineFor(provider).autoSwitchThreshold(config);
}

export function getOAuthPoolMaxFailoversPerRequest(
  provider: OAuthPoolProvider,
): number {
  return engineFor(provider).adapter.maxFailoversPerRequest;
}

export function getOAuthAccountHealthSnapshot(
  provider: OAuthPoolProvider,
  accountId: string,
  now = Date.now(),
): OAuthAccountHealthSnapshot | null {
  return engineFor(provider).getHealthSnapshot(accountId, now);
}

export function getOAuthAccountLastUsedAt(
  provider: OAuthPoolProvider,
  accountId: string,
): number | undefined {
  return engineFor(provider).getLastUsedAt(accountId);
}

export function hydrateOAuthAccountHealth(
  provider: OAuthPoolProvider,
  accountId: string,
  health: OAuthAccountHealth,
  now = Date.now(),
): void {
  engineFor(provider).hydrateHealth(accountId, health, now);
}

export function clearOAuthAccountCooldown(
  provider: OAuthPoolProvider,
  accountId: string,
): OAuthCooldownClearResult {
  return engineFor(provider).clearCooldown(accountId);
}

/** Test / logout helper. */
export function clearOAuthAccountPoolState(provider: OAuthPoolProvider): void {
  engineFor(provider).clearState();
}

export function getEligibleOAuthAccounts(
  provider: OAuthPoolProvider,
  now = Date.now(),
): string[] {
  return engineFor(provider).getEligibleAccounts(now);
}

export function getOAuthPoolRetryAfterSeconds(
  provider: OAuthPoolProvider,
  now = Date.now(),
): number | null {
  return engineFor(provider).getRetryAfterSeconds(now);
}

export function resolveOAuthAccountForSession(
  provider: OAuthPoolProvider,
  sessionKey: string | null | undefined,
  config: OcxConfig,
  now = Date.now(),
): OAuthAccountSelection {
  return engineFor(provider).resolveAccountForSession(sessionKey, config, now);
}

export function bindOAuthSessionAffinity(
  provider: OAuthPoolProvider,
  sessionKey: string | null | undefined,
  accountId: string,
  now = Date.now(),
): void {
  engineFor(provider).bindAffinity(sessionKey, accountId, now);
}

export function clearOAuthSessionAffinityForAccount(
  provider: OAuthPoolProvider,
  accountId: string,
): void {
  engineFor(provider).clearAffinityForAccount(accountId);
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
  engineFor(provider).releaseAffinity(sessionKey, accountId);
}

export function rotateOAuthPoolAccount(
  provider: OAuthPoolProvider,
  config: OcxConfig,
  failedAccountId: string,
  opts: RotateOAuthPoolAccountOptions = {},
): string | null {
  return engineFor(provider).rotateAccount(config, failedAccountId, opts);
}

export function isOAuthPoolRotationError(
  provider: OAuthPoolProvider,
  message: string,
): boolean {
  return engineFor(provider).adapter.isRotationError?.(message) ?? false;
}

export function promoteOAuthActiveAccount(
  provider: OAuthPoolProvider,
  accountId: string,
): void {
  engineFor(provider).promoteActiveAccount(accountId);
}

export function resetOAuthRoutingForManualSelection(
  provider: OAuthPoolProvider,
  accountId: string,
): void {
  engineFor(provider).resetForManualSelection(accountId);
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
  return engineFor(provider).adapter.resolveCredential(accountId);
}

export function canRefreshOAuthPoolAccount(
  provider: OAuthPoolProvider,
  accountId: string,
): boolean {
  return engineFor(provider).canRefreshAccount(accountId);
}

export function buildOAuthPoolSessionKey(
  provider: OAuthPoolProvider,
  input: OAuthPoolSessionKeyInput,
): string | null {
  return engineFor(provider).adapter.buildSessionKey(input);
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

for (const provider of OAUTH_POOL_PROVIDERS) {
  registerRuntimeHealthHydrator(provider, (record) => {
    if (
      record.kind !== "cooldown" ||
      record.scope ||
      typeof record.until !== "number"
    ) {
      return;
    }
    hydrateOAuthAccountHealth(provider, record.accountId, {
      cooldownUntil: record.until,
      cooldownSource:
        record.cooldownSource === "retry-after" ? "retry-after" : "default",
    });
  });
}
