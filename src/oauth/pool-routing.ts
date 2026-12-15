/**
 * Shared OAuth account pool routing state machine for Anthropic, Cursor, and
 * Google Antigravity. Each factory instance owns isolated `upstreamHealth` and
 * `sessionAffinity` maps so state mutations for one provider never affect another.
 */
import {
  clearRuntimeHealthForProvider,
  clearRuntimeHealthRecord,
  persistRuntimeHealthCooldown,
  registerRuntimeHealthHydrator,
} from "../accounts/runtime-health";
import { fallbackCodexAccountLogLabel } from "../codex/account-label";
import {
  normalizeAccountPoolStickyLimit,
  normalizeAccountPoolStrategy,
  notePoolRotationFailure,
  notePoolRotationSuccess,
  pickRoundRobinAccount,
  seedPoolRotationAccount,
} from "../codex/pool-rotation";
import type { OcxAccountPoolRotationStrategy, OcxConfig } from "../types";
import { isProviderAccountSelectable } from "./account-expiry";
import { getAccountSet as getStoreAccountSet, setActiveAccount } from "./store";
import type {
  OAuthCooldownClearResult,
  ProviderAccount,
  ProviderAccountSet,
} from "./types";

export const OAUTH_POOL_DEFAULT_COOLDOWN_MS = 60_000;
export const OAUTH_POOL_MAX_COOLDOWN_MS = 15 * 60_000;
export const OAUTH_POOL_AFFINITY_IDLE_TTL_MS = 24 * 60 * 60_000;
export const OAUTH_POOL_MAX_AFFINITY_ENTRIES = 2_000;
export const OAUTH_POOL_UNKNOWN_USAGE_SCORE = 100;
export const OAUTH_POOL_DEFAULT_AUTO_SWITCH_THRESHOLD = 80;
export const OAUTH_POOL_TOKEN_SKEW_MS = 60_000;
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

export interface OAuthAccountPoolRouterSpec {
  provider: string;
  poolKey: string;
  logPrefix: string;
  rotationEventLabel: string;
  /** Optional warning logged when failover finds no eligible alternate account. */
  allCooledWarningMessage?: string;
  /** Whether fill-first sorts eligible accounts lexicographically when `activeAccountId` is unset. Default `true`. */
  sortEligibleWhenNoActiveInFillFirst?: boolean;
  /** Whether to register a runtime-health hydrator for `provider`. Default `true`. */
  registerHydrator?: boolean;
  /** Optional store reader override for isolated unit tests. */
  getAccountSet?: (provider: string) => ProviderAccountSet | null;
  getPoolConfig: (config: OcxConfig) => OAuthAccountPoolConfig | undefined;
  readUsagePercent: (accountId: string) => number | null | undefined;
  isCredentialUsable: (
    account: ProviderAccount,
    set: ProviderAccountSet,
    now: number,
  ) => boolean;
}

export type OAuthAccountPoolRouter = ReturnType<
  typeof createOAuthAccountPoolRouter
>;

export function parseRetryAfterMs(
  value: string | null | undefined,
  now: number,
): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(
        Math.max(Math.ceil(seconds * 1_000), 1),
        OAUTH_POOL_MAX_COOLDOWN_MS,
      );
    }
  }
  const timestamp = Date.parse(text);
  if (!Number.isFinite(timestamp)) return undefined;
  const delay = timestamp - now;
  return delay > 0 ? Math.min(delay, OAUTH_POOL_MAX_COOLDOWN_MS) : undefined;
}

export function createOAuthAccountPoolRouter(spec: OAuthAccountPoolRouterSpec) {
  const {
    provider,
    poolKey,
    logPrefix,
    rotationEventLabel,
    allCooledWarningMessage,
    sortEligibleWhenNoActiveInFillFirst = true,
    registerHydrator = true,
    getAccountSet = getStoreAccountSet,
  } = spec;

  const upstreamHealth = new Map<string, OAuthAccountHealth>();
  const sessionAffinity = new Map<string, AffinityEntry>();

  function getPoolConfig(config: OcxConfig): OAuthAccountPoolConfig {
    const raw = spec.getPoolConfig(config);
    return raw && typeof raw === "object" ? raw : {};
  }

  function isPoolEnabled(config: OcxConfig): boolean {
    return getPoolConfig(config).enabled === true;
  }

  function autoSwitchThreshold(config: OcxConfig): number {
    const value = getPoolConfig(config).autoSwitchThreshold;
    return typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 100
      ? value
      : OAUTH_POOL_DEFAULT_AUTO_SWITCH_THRESHOLD;
  }

  const poolStrategy = (config: OcxConfig): OcxAccountPoolRotationStrategy =>
    normalizeAccountPoolStrategy(getPoolConfig(config).strategy);

  const stickyLimit = (config: OcxConfig): number =>
    normalizeAccountPoolStickyLimit(getPoolConfig(config).stickyLimit);

  function getAccountHealthSnapshot(
    accountId: string,
    now = Date.now(),
  ): OAuthAccountHealthSnapshot | null {
    const entry = upstreamHealth.get(accountId);
    if (!entry) return null;
    if (entry.cooldownUntil <= now) {
      upstreamHealth.delete(accountId);
      return null;
    }
    return {
      cooldownUntil: entry.cooldownUntil,
      cooldownSource: entry.cooldownSource,
    };
  }

  function getAccountLastUsedAt(accountId: string): number | undefined {
    let latest: number | undefined;
    for (const entry of sessionAffinity.values()) {
      if (entry.accountId !== accountId) continue;
      if (latest === undefined || entry.lastUsedAt > latest)
        latest = entry.lastUsedAt;
    }
    return latest;
  }

  function hydrateAccountHealth(
    accountId: string,
    health: OAuthAccountHealth,
    now = Date.now(),
  ): void {
    if (health.cooldownUntil <= now) return;
    upstreamHealth.set(accountId, health);
  }

  function clearAccountCooldown(accountId: string): OAuthCooldownClearResult {
    const removed = upstreamHealth.delete(accountId);
    const persistenceApplied = clearRuntimeHealthRecord({
      provider,
      accountId,
      kind: "cooldown",
    });
    return { cleared: removed, persistenceApplied };
  }

  function clearPoolState(): void {
    upstreamHealth.clear();
    sessionAffinity.clear();
    clearRuntimeHealthForProvider(provider, "cooldown");
  }

  const isCooled = (accountId: string, now: number): boolean =>
    getAccountHealthSnapshot(accountId, now) !== null;

  const isAccountEligible = (
    account: ProviderAccount,
    set: ProviderAccountSet,
    now: number,
  ): boolean =>
    isProviderAccountSelectable(account, now) &&
    !isCooled(account.id, now) &&
    spec.isCredentialUsable(account, set, now);

  function hasKnownUsage(accountId: string): boolean {
    const value = spec.readUsagePercent(accountId);
    return typeof value === "number" && Number.isFinite(value);
  }

  function usageScore(accountId: string): number {
    const value = spec.readUsagePercent(accountId);
    return typeof value === "number" && Number.isFinite(value)
      ? Math.max(0, Math.min(100, value))
      : OAUTH_POOL_UNKNOWN_USAGE_SCORE;
  }

  const getEligibleAccountsFromSet = (
    set: ProviderAccountSet,
    now: number,
  ): string[] =>
    set.accounts
      .filter((account) => isAccountEligible(account, set, now))
      .map((account) => account.id);

  function getEligibleAccounts(now = Date.now()): string[] {
    const set = getAccountSet(provider);
    return set ? getEligibleAccountsFromSet(set, now) : [];
  }

  function getPoolRetryAfterSeconds(now = Date.now()): number | null {
    const set = getAccountSet(provider);
    if (!set) return null;
    let earliest: number | null = null;
    for (const account of set.accounts) {
      const until = getAccountHealthSnapshot(account.id, now)?.cooldownUntil;
      if (until && (earliest === null || until < earliest)) earliest = until;
    }
    return earliest && earliest > now
      ? Math.max(1, Math.ceil((earliest - now) / 1_000))
      : null;
  }

  function pickLowestUsage(
    eligible: string[],
    excludeId?: string,
  ): string | null {
    const candidates =
      excludeId === undefined
        ? eligible
        : eligible.filter((id) => id !== excludeId);
    if (candidates.length === 0) return null;
    return candidates.reduce((best, id) =>
      usageScore(id) < usageScore(best) ? id : best,
    );
  }

  function isUnderFillFirstThreshold(
    config: OcxConfig,
    accountId: string,
  ): boolean {
    const threshold = autoSwitchThreshold(config);
    return (
      threshold <= 0 ||
      !hasKnownUsage(accountId) ||
      usageScore(accountId) < threshold
    );
  }

  function pickNextFillFirstAccount(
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
        ordered.find((id) => isUnderFillFirstThreshold(config, id)) ??
        ordered[0] ??
        null
      );
    }
    let fallback: string | null = null;
    for (let step = 1; step <= stableAll.length; step++) {
      const candidate = stableAll[(startIdx + step) % stableAll.length]!;
      if (!eligibleSet.has(candidate)) continue;
      fallback ??= candidate;
      if (isUnderFillFirstThreshold(config, candidate)) return candidate;
    }
    return fallback ?? ordered[0] ?? null;
  }

  function pickFillFirstAccount(
    config: OcxConfig,
    set: ProviderAccountSet,
    eligible: string[],
  ): string | null {
    if (eligible.length === 0) return null;
    const active = set.activeAccountId;
    if (
      active &&
      eligible.includes(active) &&
      isUnderFillFirstThreshold(config, active)
    ) {
      return active;
    }
    if (!active) {
      const candidates = sortEligibleWhenNoActiveInFillFirst
        ? [...eligible].sort((a, b) => a.localeCompare(b))
        : eligible;
      return (
        candidates.find((id) => isUnderFillFirstThreshold(config, id)) ??
        candidates[0] ??
        null
      );
    }
    return pickNextFillFirstAccount(config, active, eligible, set);
  }

  function pickAlternateAccount(
    config: OcxConfig,
    excludeId: string,
    now: number,
  ): string | null {
    const set = getAccountSet(provider);
    if (!set) return null;
    const eligible = getEligibleAccountsFromSet(set, now).filter(
      (id) => id !== excludeId,
    );
    const strategy = poolStrategy(config);
    if (strategy === "round-robin") {
      return pickRoundRobinAccount(poolKey, eligible, stickyLimit(config));
    }
    if (strategy === "fill-first") {
      return pickNextFillFirstAccount(config, excludeId, eligible, set);
    }
    return pickLowestUsage(eligible);
  }

  function pruneExpiredAffinity(now: number): void {
    for (const [key, entry] of sessionAffinity) {
      if (now - entry.lastUsedAt > OAUTH_POOL_AFFINITY_IDLE_TTL_MS) {
        sessionAffinity.delete(key);
      }
    }
    if (sessionAffinity.size <= OAUTH_POOL_MAX_AFFINITY_ENTRIES) return;
    const sorted = [...sessionAffinity.entries()].sort(
      (a, b) => a[1].lastUsedAt - b[1].lastUsedAt,
    );
    const drop = sessionAffinity.size - OAUTH_POOL_MAX_AFFINITY_ENTRIES;
    for (let i = 0; i < drop; i++) sessionAffinity.delete(sorted[i]![0]);
  }

  function bindSessionAffinity(
    sessionKey: string | null | undefined,
    accountId: string,
    now = Date.now(),
  ): void {
    const key = sessionKey?.trim();
    if (!key) return;
    sessionAffinity.set(key, { accountId, lastUsedAt: now });
    pruneExpiredAffinity(now);
  }

  function clearSessionAffinityForAccount(accountId: string): void {
    for (const [key, entry] of sessionAffinity) {
      if (entry.accountId === accountId) sessionAffinity.delete(key);
    }
  }

  function releaseSessionAffinity(
    sessionKey: string | null | undefined,
    accountId: string,
  ): void {
    const key = sessionKey?.trim();
    if (key && sessionAffinity.get(key)?.accountId === accountId) {
      sessionAffinity.delete(key);
    }
  }

  function resolveAccountForSession(
    sessionKey: string | null | undefined,
    config: OcxConfig,
    now = Date.now(),
  ): OAuthAccountSelection {
    pruneExpiredAffinity(now);
    const set = getAccountSet(provider);
    if (!set || set.accounts.length === 0)
      return { accountId: null, reason: "none" };
    if (!isPoolEnabled(config)) {
      return { accountId: set.activeAccountId, reason: "pool-disabled" };
    }

    const key = sessionKey?.trim() ?? "";
    if (key) {
      const affined = sessionAffinity.get(key);
      if (
        affined &&
        now - affined.lastUsedAt <= OAUTH_POOL_AFFINITY_IDLE_TTL_MS
      ) {
        const affinedAccount = set.accounts.find(
          (a) => a.id === affined.accountId,
        );
        if (affinedAccount && isAccountEligible(affinedAccount, set, now)) {
          affined.lastUsedAt = now;
          return { accountId: affined.accountId, reason: "affinity" };
        }
        sessionAffinity.delete(key);
      }
    }

    const strategy = poolStrategy(config);
    if (!key && strategy !== "quota") {
      const activeAccount = set.accounts.find(
        (a) => a.id === set.activeAccountId,
      );
      if (activeAccount && isAccountEligible(activeAccount, set, now)) {
        return { accountId: set.activeAccountId, reason: "active" };
      }
    }

    const eligible = getEligibleAccountsFromSet(set, now);
    let accountId: string | null = null;
    let reason: OAuthAccountSelectionReason = "none";

    if (strategy === "round-robin") {
      const limit = stickyLimit(config);
      accountId = pickRoundRobinAccount(poolKey, eligible, limit);
      if (accountId) {
        notePoolRotationSuccess(poolKey, accountId, limit);
        reason = "round-robin";
      }
    } else if (strategy === "fill-first") {
      accountId = pickFillFirstAccount(config, set, eligible);
      if (accountId) reason = "fill-first";
    } else {
      const threshold = autoSwitchThreshold(config);
      const activeOk = eligible.includes(set.activeAccountId);
      if (activeOk && isUnderFillFirstThreshold(config, set.activeAccountId)) {
        accountId = set.activeAccountId;
        reason = "active";
      } else if (threshold > 0) {
        accountId = pickLowestUsage(eligible);
        if (accountId) {
          reason =
            activeOk && accountId === set.activeAccountId
              ? "active"
              : "lowest-usage";
        }
      } else {
        accountId = pickLowestUsage(eligible, set.activeAccountId);
        if (accountId) reason = "only-eligible";
      }
    }

    if (!accountId) {
      const anyCooled = set.accounts.some((a) => isCooled(a.id, now));
      return { accountId: null, reason: anyCooled ? "all-cooled" : "none" };
    }

    if (key) bindSessionAffinity(key, accountId, now);
    return { accountId, reason };
  }

  function rotateAccountOnFailure(
    config: OcxConfig,
    failedAccountId: string,
    retryAfterHeader: string | null | undefined,
    sessionKey?: string | null,
    now = Date.now(),
  ): string | null {
    if (!isPoolEnabled(config)) return null;

    const parsedRetryAfter = parseRetryAfterMs(retryAfterHeader, now);
    const health: OAuthAccountHealth = {
      cooldownUntil: now + (parsedRetryAfter ?? OAUTH_POOL_DEFAULT_COOLDOWN_MS),
      cooldownSource: parsedRetryAfter ? "retry-after" : "default",
    };
    upstreamHealth.set(failedAccountId, health);
    persistRuntimeHealthCooldown({
      provider,
      accountId: failedAccountId,
      until: health.cooldownUntil,
      cooldownSource: health.cooldownSource,
      now,
    });
    clearSessionAffinityForAccount(failedAccountId);
    notePoolRotationFailure(poolKey, failedAccountId);

    const next = pickAlternateAccount(config, failedAccountId, now);
    if (!next) {
      if (allCooledWarningMessage) console.warn(allCooledWarningMessage);
      return null;
    }

    bindSessionAffinity(sessionKey, next, now);
    console.warn(
      `[${logPrefix}] ${rotationEventLabel} on ${formatAccountOrdinal(failedAccountId)}; failing over to ${formatAccountOrdinal(next)}`,
    );
    return next;
  }

  function promoteActiveAccount(accountId: string): void {
    void setActiveAccount(provider, accountId).catch(() => {
      /* best-effort */
    });
  }

  function resetRoutingForManualSelection(accountId: string): void {
    sessionAffinity.clear();
    seedPoolRotationAccount(poolKey, accountId);
  }

  const formatAccountOrdinal = (accountId: string): string =>
    fallbackCodexAccountLogLabel(accountId);

  const formatProviderForLog = (
    accountId: string | null | undefined,
  ): string =>
    accountId ? `${provider}-${formatAccountOrdinal(accountId)}` : provider;

  if (registerHydrator) {
    registerRuntimeHealthHydrator(provider, (record) => {
      if (
        record.kind !== "cooldown" ||
        record.scope ||
        typeof record.until !== "number"
      )
        return;
      hydrateAccountHealth(record.accountId, {
        cooldownUntil: record.until,
        cooldownSource:
          record.cooldownSource === "retry-after" ? "retry-after" : "default",
      });
    });
  }

  return {
    getPoolConfig,
    isPoolEnabled,
    autoSwitchThreshold,
    getAccountHealthSnapshot,
    getAccountLastUsedAt,
    hydrateAccountHealth,
    clearAccountCooldown,
    clearPoolState,
    getEligibleAccounts,
    getPoolRetryAfterSeconds,
    resolveAccountForSession,
    bindSessionAffinity,
    clearSessionAffinityForAccount,
    releaseSessionAffinity,
    rotateAccountOnFailure,
    promoteActiveAccount,
    resetRoutingForManualSelection,
    formatAccountOrdinal,
    formatProviderForLog,
  };
}
