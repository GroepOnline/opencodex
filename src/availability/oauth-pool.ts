import type { OcxConfig, OcxProviderConfig } from "../types";
import { isOauthAccountPoolHopStatus } from "./classify";
import {
  bindOAuthSessionAffinity,
  clearOAuthSessionAffinityForAccount,
  formatOAuthProviderForLog,
  getOAuthPoolCredential,
  getOAuthPoolRetryAfterSeconds,
  isOAuthAccountPoolEnabled,
  isOAuthPoolProvider,
  isOAuthPoolRotationError,
  promoteOAuthActiveAccount,
  releaseOAuthSessionAffinity,
  resolveOAuthAccountForSession,
  rotateOAuthPoolAccount,
  type OAuthPoolCredential,
  type OAuthPoolProvider,
} from "../oauth/pool-registry";

export type OauthPoolName = OAuthPoolProvider;

export type OauthPoolHop = {
  accountId: string;
  provider: OcxProviderConfig;
  logProvider: string;
};

export type OauthPoolSelectResult =
  | { kind: "not-pooled" }
  | { kind: "selected"; pool: OauthPoolName; hop: OauthPoolHop }
  | {
      kind: "all-cooled";
      pool: OauthPoolName;
      retryAfterSeconds: number | null;
    }
  | { kind: "none"; pool: OauthPoolName };

function applyPoolCredential(
  routedProvider: OcxProviderConfig,
  credential: OAuthPoolCredential,
): OcxProviderConfig {
  return {
    ...routedProvider,
    apiKey: credential.accessToken,
    ...(credential.projectId ? { project: credential.projectId } : {}),
  };
}

function oauthPoolSelectMiss(
  pool: OauthPoolName,
  reason: string,
  now: number,
): OauthPoolSelectResult {
  if (reason === "all-cooled") {
    return {
      kind: "all-cooled",
      pool,
      retryAfterSeconds: getOAuthPoolRetryAfterSeconds(pool, now),
    };
  }
  return { kind: "none", pool };
}

/**
 * True when every account in this provider's OAuth pool is cooling.
 * Combo/fallback must then record a provider-level cap (`allowPooled`).
 */
export function isOauthAccountPoolExhausted(
  config: OcxConfig,
  providerName: string,
  routedProvider: Pick<OcxProviderConfig, "authMode">,
  now = Date.now(),
): boolean {
  if (routedProvider.authMode !== "oauth") return false;
  if (!isOAuthPoolProvider(providerName)) return false;
  if (!isOAuthAccountPoolEnabled(providerName, config)) return false;
  return (
    resolveOAuthAccountForSession(providerName, null, config, now).reason ===
    "all-cooled"
  );
}

/**
 * First OAuth-pool pick for this attempt. Returns a fetch-ready provider, or
 * not-pooled so the turn uses the single-account token snapshot.
 */
export async function selectOauthPoolCandidate(input: {
  providerName: string;
  config: OcxConfig;
  routedProvider: OcxProviderConfig;
  sessionKey?: string | null;
  now?: number;
}): Promise<OauthPoolSelectResult> {
  if (input.routedProvider.authMode !== "oauth") return { kind: "not-pooled" };
  if (!isOAuthPoolProvider(input.providerName)) return { kind: "not-pooled" };
  const pool = input.providerName;
  if (!isOAuthAccountPoolEnabled(pool, input.config)) {
    return { kind: "not-pooled" };
  }
  const now = input.now ?? Date.now();
  const sessionKey = input.sessionKey;
  const selection = resolveOAuthAccountForSession(
    pool,
    sessionKey,
    input.config,
    now,
  );
  if (!selection.accountId) {
    return oauthPoolSelectMiss(pool, selection.reason, now);
  }
  const credential = await getOAuthPoolCredential(pool, selection.accountId);
  bindOAuthSessionAffinity(pool, sessionKey, selection.accountId, now);
  promoteOAuthActiveAccount(pool, selection.accountId);
  return {
    kind: "selected",
    pool,
    hop: {
      accountId: selection.accountId,
      provider: applyPoolCredential(input.routedProvider, credential),
      logProvider: formatOAuthProviderForLog(pool, selection.accountId),
    },
  };
}

async function resolveOauthPoolRotationHop(
  pool: OauthPoolName,
  input: {
    config: OcxConfig;
    failedAccountId: string;
    routedProvider: OcxProviderConfig;
    retryAfter?: string | null;
    sessionKey?: string | null;
    now?: number;
  },
  releaseMode: "clear-account" | "release-session",
): Promise<OauthPoolHop | null> {
  const nextAccountId = rotateOAuthPoolAccount(
    pool,
    input.config,
    input.failedAccountId,
    {
      retryAfter: input.retryAfter,
      sessionKey: input.sessionKey,
      now: input.now,
    },
  );
  if (!nextAccountId) return null;
  try {
    const credential = await getOAuthPoolCredential(pool, nextAccountId);
    promoteOAuthActiveAccount(pool, nextAccountId);
    return {
      accountId: nextAccountId,
      provider: applyPoolCredential(input.routedProvider, credential),
      logProvider: formatOAuthProviderForLog(pool, nextAccountId),
    };
  } catch {
    if (releaseMode === "release-session") {
      releaseOAuthSessionAffinity(pool, input.sessionKey, nextAccountId);
    } else {
      clearOAuthSessionAffinityForAccount(pool, nextAccountId);
    }
    return null;
  }
}

/**
 * Cool the failed Anthropic OAuth account and return a fetch-ready provider, or null to surface.
 */
export async function resolveAnthropicPoolOutcome(input: {
  config: OcxConfig;
  status: number;
  failedAccountId: string;
  routedProvider: OcxProviderConfig;
  retryAfter?: string | null;
  sessionKey?: string | null;
  now?: number;
}): Promise<OauthPoolHop | null> {
  if (!isOauthAccountPoolHopStatus(input.status)) return null;
  if (!isOAuthAccountPoolEnabled("anthropic", input.config)) return null;
  return resolveOauthPoolRotationHop("anthropic", input, "clear-account");
}

/**
 * Cool the failed Antigravity account and return a fetch-ready provider, or null to surface.
 * Credential failure drops the affinity that rotation just bound.
 */
export async function resolveGoogleAntigravityPoolOutcome(input: {
  config: OcxConfig;
  status: number;
  failedAccountId: string;
  routedProvider: OcxProviderConfig;
  retryAfter?: string | null;
  sessionKey?: string | null;
  now?: number;
}): Promise<OauthPoolHop | null> {
  if (!isOauthAccountPoolHopStatus(input.status)) return null;
  if (!isOAuthAccountPoolEnabled("google-antigravity", input.config)) {
    return null;
  }
  return resolveOauthPoolRotationHop(
    "google-antigravity",
    input,
    "release-session",
  );
}

/**
 * Cool the failed Cursor account on quota/overload copy and return a fetch-ready provider.
 */
export async function resolveCursorPoolOutcome(input: {
  config: OcxConfig;
  message: string;
  failedAccountId: string;
  routedProvider: OcxProviderConfig;
  retryAfter?: string | null;
  sessionKey?: string | null;
  now?: number;
}): Promise<OauthPoolHop | null> {
  if (!isOAuthPoolRotationError("cursor", input.message)) return null;
  return resolveOauthPoolRotationHop("cursor", input, "clear-account");
}
