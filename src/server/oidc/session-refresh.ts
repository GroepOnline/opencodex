import { resolveOidcRoleFromGroups } from "../management-rbac";
import {
  deleteOidcSession,
  getOidcSession,
  hashOidcSessionToken,
  recordOidcSessionTransientError,
  touchOidcSessionVerified,
  updateOidcSessionTokens,
} from "../oidc-session-store";
import {
  ACCESS_TOKEN_REFRESH_SKEW_MS,
  currentNow,
  evictSessionValidation,
  oidcClientId,
  oidcResource,
  oidcSessionRevalidateTtlMs,
  oidcState,
  REFRESH_SESSION_TTL_MS,
  SESSION_LIMIT,
  type OidcIdentity,
  type OidcSessionRecord,
  type RefreshResult,
  type SessionActiveCheckResult,
} from "./config";
import {
  buildTokenEndpointHeaders,
  fetchJson,
  isTransientOidcError,
  loadDiscovery,
  tokenEndpointAuthMode,
} from "./discovery";
import { parseAccessTokenExpiresAt, verifyOidcIdTokenDetailed } from "./jwt";
import { sessionStillActive } from "./session-active";

async function requestRefreshToken(
  refreshToken: string,
  clientId: string,
  now: number,
): Promise<{
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  accessTokenExpiresAt?: number;
}> {
  const discovery = await loadDiscovery();
  const mode = tokenEndpointAuthMode(discovery);
  if (!mode) {
    throw new Error("OIDC token endpoint authentication is not supported");
  }
  const headers = buildTokenEndpointHeaders(mode, clientId);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
  });
  const resource = oidcResource();
  if (resource) body.set("resource", resource);

  const tokenResponse = (await fetchJson(discovery.token_endpoint, {
    method: "POST",
    headers,
    body,
  })) as {
    access_token?: unknown;
    refresh_token?: unknown;
    id_token?: unknown;
    expires_in?: unknown;
  };
  const accessToken =
    typeof tokenResponse.access_token === "string" && tokenResponse.access_token
      ? tokenResponse.access_token
      : "";
  if (!accessToken) {
    throw new Error("OIDC refresh response missing access_token");
  }
  const idToken =
    typeof tokenResponse.id_token === "string" && tokenResponse.id_token
      ? tokenResponse.id_token
      : undefined;
  const rotatedRefresh =
    typeof tokenResponse.refresh_token === "string" &&
    tokenResponse.refresh_token
      ? tokenResponse.refresh_token
      : undefined;
  return {
    accessToken,
    ...(rotatedRefresh ? { refreshToken: rotatedRefresh } : {}),
    ...(idToken ? { idToken } : {}),
    accessTokenExpiresAt: parseAccessTokenExpiresAt(
      tokenResponse,
      idToken,
      now,
    ),
  };
}

function computeRevalidationExpiry(
  session: OidcSessionRecord,
  verifiedAt: number,
  ttlMs: number,
): number {
  let validUntil = Math.min(verifiedAt + ttlMs, session.expiresAt);
  if (typeof session.accessTokenExpiresAt === "number") {
    validUntil = Math.min(
      validUntil,
      session.accessTokenExpiresAt - ACCESS_TOKEN_REFRESH_SKEW_MS,
    );
  }
  return validUntil;
}

export function cacheSessionValidation(
  key: string,
  session: OidcSessionRecord,
  verifiedAt: number,
): void {
  const ttlMs = oidcSessionRevalidateTtlMs();
  if (ttlMs <= 0) return;
  const now = currentNow();
  const validUntil = computeRevalidationExpiry(session, verifiedAt, ttlMs);
  if (validUntil <= now) return;

  oidcState.sessionValidationCache.delete(key);
  if (oidcState.sessionValidationCache.size >= SESSION_LIMIT) {
    for (const [entryKey, entry] of oidcState.sessionValidationCache) {
      if (entry.validUntil <= now)
        oidcState.sessionValidationCache.delete(entryKey);
    }
    if (oidcState.sessionValidationCache.size >= SESSION_LIMIT) {
      const oldest = oidcState.sessionValidationCache.keys().next().value;
      if (oldest !== undefined) oidcState.sessionValidationCache.delete(oldest);
    }
  }
  oidcState.sessionValidationCache.set(key, {
    identity: session.identity,
    validUntil,
  });
}

export function hasFreshRevalidation(
  key: string,
  session: OidcSessionRecord,
  now: number,
): boolean {
  const ttlMs = oidcSessionRevalidateTtlMs();
  if (ttlMs <= 0) return false;
  const cached = oidcState.sessionValidationCache.get(key);
  if (cached) {
    if (cached.validUntil > now) return true;
    oidcState.sessionValidationCache.delete(key);
  }
  if (
    typeof session.lastVerifiedAt === "number" &&
    session.lastVerifiedAt > 0
  ) {
    const validUntil = computeRevalidationExpiry(
      session,
      session.lastVerifiedAt,
      ttlMs,
    );
    if (validUntil > now) {
      cacheSessionValidation(key, session, session.lastVerifiedAt);
      return true;
    }
  }
  return false;
}

async function performSessionRefresh(
  token: string,
  now: number,
): Promise<RefreshResult> {
  const clientId = oidcClientId();
  const current = getOidcSession(token, now);
  if (!clientId || !current || !current.refreshToken) {
    deleteOidcSession(token);
    return { status: "revoked" };
  }

  let refreshed: Awaited<ReturnType<typeof requestRefreshToken>>;
  try {
    refreshed = await requestRefreshToken(current.refreshToken, clientId, now);
  } catch (error) {
    if (isTransientOidcError(error)) {
      recordOidcSessionTransientError(token, now);
      return {
        status: "transient_error",
        retryAfterSeconds: error.retryAfterSeconds,
      };
    }
    deleteOidcSession(token);
    return { status: "revoked" };
  }

  const nextExpiresAt = Math.max(
    current.expiresAt,
    now + REFRESH_SESSION_TTL_MS,
  );
  let nextIdentity = current.identity;
  if (refreshed.idToken) {
    const verified = await verifyOidcIdTokenDetailed(
      refreshed.idToken,
      undefined,
      {
        isGroupCheckSkipped: true,
        fallbackEmail: current.identity.email,
      },
    );
    if (verified.status === "upstream_unavailable") {
      const preserved = updateOidcSessionTokens(
        token,
        {
          identity: current.identity,
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken ?? current.refreshToken,
          accessTokenExpiresAt: refreshed.accessTokenExpiresAt,
          expiresAt: nextExpiresAt,
        },
        now,
      );
      if (!preserved) return { status: "revoked" };
      recordOidcSessionTransientError(token, now);
      return {
        status: "transient_error",
        retryAfterSeconds: verified.retryAfterSeconds,
      };
    }
    if (
      verified.status !== "authenticated" ||
      verified.identity.sub !== current.identity.sub
    ) {
      deleteOidcSession(token);
      return { status: "revoked" };
    }
    const { groups: _previousGroups, ...identityWithoutGroups } =
      current.identity;
    nextIdentity = {
      ...identityWithoutGroups,
      email: verified.identity.email,
      ...(verified.identity.groups !== undefined
        ? { groups: verified.identity.groups }
        : {}),
    };
  }

  const updated = updateOidcSessionTokens(
    token,
    {
      identity: nextIdentity,
      ...(refreshed.idToken ? { idToken: refreshed.idToken } : {}),
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken ?? current.refreshToken,
      accessTokenExpiresAt: refreshed.accessTokenExpiresAt,
      expiresAt: nextExpiresAt,
      transientErrorCount: 0,
    },
    now,
  );
  if (!updated) return { status: "revoked" };

  const activeCheck = await sessionStillActive(updated);
  if (activeCheck.status === "client_auth_error") {
    return {
      status: "client_auth_error",
      httpStatus: activeCheck.httpStatus,
    };
  }
  if (activeCheck.status === "transient_error") {
    recordOidcSessionTransientError(token, now);
    return {
      status: "transient_error",
      retryAfterSeconds: activeCheck.retryAfterSeconds,
    };
  }
  if (activeCheck.status === "forbidden") {
    deleteOidcSession(token);
    return { status: "forbidden", reason: activeCheck.reason };
  }
  if (activeCheck.status !== "active") {
    deleteOidcSession(token);
    return { status: "revoked" };
  }

  const refreshedGroups = activeCheck.groups ?? updated.identity.groups;
  const resolvedRole =
    activeCheck.role ?? resolveOidcRoleFromGroups(refreshedGroups);
  if (!resolvedRole) {
    deleteOidcSession(token);
    return { status: "forbidden", reason: "OIDC group membership required" };
  }
  const verifiedIdentity: OidcIdentity = {
    email: updated.identity.email,
    sub: updated.identity.sub,
    ...(refreshedGroups !== undefined ? { groups: refreshedGroups } : {}),
    role: resolvedRole,
  };
  const persisted = updateOidcSessionTokens(
    token,
    {
      identity: verifiedIdentity,
      lastVerifiedAt: now,
      transientErrorCount: 0,
    },
    now,
  );
  const key = hashOidcSessionToken(token);
  const verifiedSession: OidcSessionRecord = persisted ?? {
    ...updated,
    identity: verifiedIdentity,
    lastVerifiedAt: now,
    transientErrorCount: 0,
  };
  cacheSessionValidation(key, verifiedSession, now);
  return { status: "refreshed", session: verifiedSession, role: resolvedRole };
}

function sameSessionValidationState(
  left: OidcSessionRecord,
  right: OidcSessionRecord,
): boolean {
  return (
    left.idToken === right.idToken &&
    left.accessToken === right.accessToken &&
    left.refreshToken === right.refreshToken &&
    left.accessTokenExpiresAt === right.accessTokenExpiresAt &&
    left.expiresAt === right.expiresAt &&
    JSON.stringify(left.identity) === JSON.stringify(right.identity)
  );
}

export function validateSessionSingleFlight(
  key: string,
  token: string,
  session: OidcSessionRecord,
  now: number,
): Promise<SessionActiveCheckResult> {
  const existing = oidcState.inFlightValidations.get(key);
  if (existing) return existing;

  const task = sessionStillActive(session)
    .then((result): SessionActiveCheckResult => {
      const stillCurrent = oidcState.inFlightValidations.get(key) === task;
      if (result.status === "active") {
        const current = getOidcSession(token, currentNow());
        if (!current) {
          oidcState.sessionValidationCache.delete(key);
          return { status: "revoked" };
        }
        if (!sameSessionValidationState(current, session)) {
          oidcState.sessionValidationCache.delete(key);
          return result;
        }
        const verifiedAt = currentNow();
        const refreshedGroups = result.groups ?? session.identity.groups;
        const refreshedRole =
          result.role ??
          resolveOidcRoleFromGroups(refreshedGroups) ??
          undefined;
        const updatedIdentity: OidcIdentity = {
          email: session.identity.email,
          sub: session.identity.sub,
          ...(refreshedGroups !== undefined ? { groups: refreshedGroups } : {}),
          ...(refreshedRole !== undefined ? { role: refreshedRole } : {}),
        };
        const identityChanged =
          JSON.stringify(updatedIdentity) !== JSON.stringify(session.identity);
        if (identityChanged) {
          updateOidcSessionTokens(
            token,
            {
              identity: updatedIdentity,
              lastVerifiedAt: verifiedAt,
              transientErrorCount: 0,
            },
            verifiedAt,
          );
        } else {
          touchOidcSessionVerified(token, verifiedAt);
        }
        cacheSessionValidation(
          key,
          { ...session, identity: updatedIdentity },
          verifiedAt,
        );
        return result;
      }
      oidcState.sessionValidationCache.delete(key);
      if (result.status === "transient_error" && stillCurrent) {
        recordOidcSessionTransientError(token, now);
      }
      return result;
    })
    .catch((error): SessionActiveCheckResult => {
      oidcState.sessionValidationCache.delete(key);
      if (isTransientOidcError(error)) {
        if (oidcState.inFlightValidations.get(key) === task) {
          recordOidcSessionTransientError(token, now);
        }
        return {
          status: "transient_error",
          retryAfterSeconds: error.retryAfterSeconds,
        };
      }
      return { status: "revoked" };
    })
    .finally(() => {
      if (oidcState.inFlightValidations.get(key) === task) {
        oidcState.inFlightValidations.delete(key);
      }
    });
  oidcState.inFlightValidations.set(key, task);
  return task;
}

export function refreshSessionSingleFlight(
  token: string,
  now: number,
): Promise<RefreshResult> {
  const key = hashOidcSessionToken(token);
  const existing = oidcState.inFlightRefreshes.get(key);
  if (existing) return existing;
  evictSessionValidation(key);

  const task = performSessionRefresh(token, now)
    .catch((error): RefreshResult => {
      if (isTransientOidcError(error)) {
        recordOidcSessionTransientError(token, now);
        return {
          status: "transient_error",
          retryAfterSeconds: error.retryAfterSeconds,
        };
      }
      deleteOidcSession(token);
      return { status: "revoked" };
    })
    .finally(() => {
      oidcState.inFlightRefreshes.delete(key);
    });
  oidcState.inFlightRefreshes.set(key, task);
  return task;
}
