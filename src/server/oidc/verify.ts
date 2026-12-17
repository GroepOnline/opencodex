import {
  readOidcRolePolicy,
  resolveOidcRoleFromGroups,
} from "../management-rbac";
import {
  deleteOidcSession,
  getOidcSession,
  hashOidcSessionToken,
} from "../oidc-session-store";
import {
  ACCESS_TOKEN_REFRESH_SKEW_MS,
  currentNow,
  DEFAULT_RETRY_AFTER_SECONDS,
  evictSessionValidation,
  isOidcTrustedHost,
  OIDC_COOKIE,
  oidcConfigured,
  oidcState,
  requestHostname,
  type OidcIdentity,
  type OidcVerificationResult,
  type RefreshResult,
} from "./config";
import { verifyOidcIdToken, verifyOidcIdTokenDetailed } from "./jwt";
import {
  hasFreshRevalidation,
  refreshSessionSingleFlight,
  validateSessionSingleFlight,
} from "./session-refresh";

export { verifyOidcIdToken, verifyOidcIdTokenDetailed };

export function extractOidcBearer(req: Request): string | null {
  const header = req.headers.get("authorization")?.trim();
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export function extractOidcCookie(
  req: Request,
  cookieName = OIDC_COOKIE,
): string | null {
  const cookie = req.headers.get("cookie") || req.headers.get("Cookie") || "";
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === cookieName && rest.length) {
      const value = rest.join("=").trim();
      if (value) return value;
    }
  }
  return null;
}

export function oidcBrowserSessionPresent(req: Request): boolean {
  const cookie = extractOidcCookie(req);
  if (cookie?.startsWith("ocx_oidc_")) return true;
  const bearer = extractOidcBearer(req);
  return !!bearer?.startsWith("ocx_oidc_");
}

function refreshResultToVerification(
  refreshed: RefreshResult,
  now: number,
): OidcVerificationResult {
  if (refreshed.status === "refreshed" && refreshed.session.expiresAt > now) {
    return {
      status: "authenticated",
      identity: { ...refreshed.session.identity, role: refreshed.role },
      role: refreshed.role,
    };
  }
  if (refreshed.status === "forbidden") {
    return { status: "forbidden", reason: refreshed.reason };
  }
  if (refreshed.status === "client_auth_error") {
    return {
      status: "upstream_unavailable",
      retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
      reason: "client_auth_error",
      httpStatus: refreshed.httpStatus,
    };
  }
  if (refreshed.status === "transient_error") {
    return {
      status: "upstream_unavailable",
      retryAfterSeconds:
        refreshed.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS,
    };
  }
  return { status: "unauthenticated" };
}

async function lookupSession(
  token: string,
  now = currentNow(),
): Promise<OidcVerificationResult> {
  const policy = readOidcRolePolicy();
  if (!policy.isConfigured) {
    return {
      status: "forbidden",
      reason: "OIDC authorization policy is not configured",
    };
  }
  const key = hashOidcSessionToken(token);
  const inFlight = oidcState.inFlightRefreshes.get(key);
  if (inFlight) {
    return refreshResultToVerification(await inFlight, now);
  }

  // Always check authoritative session existence in SQLite before accepting
  // any cached revalidation state so capacity-evicted or deleted sessions
  // fail closed immediately.
  const session = getOidcSession(token, now);
  if (!session || session.expiresAt <= now) {
    evictSessionValidation(key);
    return { status: "unauthenticated" };
  }

  const accessExpiring =
    typeof session.accessTokenExpiresAt === "number" &&
    session.accessTokenExpiresAt <= now + ACCESS_TOKEN_REFRESH_SKEW_MS;
  if (accessExpiring && session.refreshToken) {
    const refreshed = await refreshSessionSingleFlight(token, now);
    return refreshResultToVerification(refreshed, now);
  }

  if (hasFreshRevalidation(key, session, now)) {
    const cachedRole = resolveOidcRoleFromGroups(
      session.identity.groups,
      policy,
    );
    if (!cachedRole) {
      evictSessionValidation(key);
      deleteOidcSession(token);
      return { status: "forbidden", reason: "OIDC group membership required" };
    }
    return {
      status: "authenticated",
      identity: { ...session.identity, role: cachedRole },
      role: cachedRole,
    };
  }

  const activeCheck = await validateSessionSingleFlight(
    key,
    token,
    session,
    now,
  );
  if (activeCheck.status === "active") {
    const refreshedGroups = activeCheck.groups ?? session.identity.groups;
    const role =
      activeCheck.role ?? resolveOidcRoleFromGroups(refreshedGroups, policy);
    if (!role) {
      deleteOidcSession(token);
      return { status: "forbidden", reason: "OIDC group membership required" };
    }
    const updatedIdentity: OidcIdentity = {
      email: session.identity.email,
      sub: session.identity.sub,
      ...(refreshedGroups !== undefined ? { groups: refreshedGroups } : {}),
      role,
    };
    return { status: "authenticated", identity: updatedIdentity, role };
  }
  if (activeCheck.status === "forbidden") {
    deleteOidcSession(token);
    return { status: "forbidden", reason: activeCheck.reason };
  }
  if (activeCheck.status === "client_auth_error") {
    return {
      status: "upstream_unavailable",
      retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
      reason: "client_auth_error",
      httpStatus: activeCheck.httpStatus,
    };
  }
  if (activeCheck.status === "transient_error") {
    return {
      status: "upstream_unavailable",
      retryAfterSeconds:
        activeCheck.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS,
    };
  }

  if (session.refreshToken && getOidcSession(token, currentNow())) {
    const refreshed = await refreshSessionSingleFlight(token, now);
    return refreshResultToVerification(refreshed, now);
  }

  deleteOidcSession(token);
  return { status: "unauthenticated" };
}

export async function verifyOidcRequestDetailed(
  req: Request,
): Promise<OidcVerificationResult> {
  if (oidcState.verifyOverrideForTests) {
    const identity = await oidcState.verifyOverrideForTests(req);
    if (!identity) return { status: "unauthenticated" };
    const role = identity.role ?? "owner";
    return {
      status: "authenticated",
      identity: { ...identity, role },
      role,
    };
  }
  if (!oidcConfigured() || !isOidcTrustedHost(requestHostname(req))) {
    return { status: "unauthenticated" };
  }

  const cookie = extractOidcCookie(req);
  if (cookie) {
    const result = await lookupSession(cookie);
    if (result.status !== "unauthenticated") return result;
  }

  const bearer = extractOidcBearer(req);
  if (bearer?.startsWith("ocx_oidc_")) return lookupSession(bearer);
  if (bearer?.includes(".")) return verifyOidcIdTokenDetailed(bearer);
  return { status: "unauthenticated" };
}

export async function verifyOidcRequest(
  req: Request,
): Promise<OidcIdentity | null> {
  const result = await verifyOidcRequestDetailed(req);
  return result.status === "authenticated" ? result.identity : null;
}
