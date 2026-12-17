import {
  groupsSatisfyRequirement,
  oidcClientId,
  oidcRequiredGroups,
  parseGroupsClaim,
  readClientSecret,
  type OidcDiscovery,
  type OidcSessionRecord,
  type SessionActiveCheckResult,
} from "./config";
import {
  fetchJson,
  isTransientOidcError,
  loadDiscovery,
  OidcRemoteError,
} from "./discovery";

async function introspectAccessToken(
  endpoint: string,
  clientId: string,
  secret: string,
  accessToken: string,
  expectedSub: string,
): Promise<SessionActiveCheckResult> {
  try {
    const credentials = Buffer.from(`${clientId}:${secret}`, "utf8").toString(
      "base64",
    );
    const result = (await fetchJson(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        token: accessToken,
        token_type_hint: "access_token",
      }),
    })) as { active?: unknown; sub?: unknown; client_id?: unknown };
    const active =
      result.active === true &&
      (result.sub === undefined || result.sub === expectedSub) &&
      (result.client_id === undefined || result.client_id === clientId);
    return active ? { status: "active" } : { status: "revoked" };
  } catch (error) {
    if (isTransientOidcError(error)) {
      return {
        status: "transient_error",
        retryAfterSeconds: error.retryAfterSeconds,
      };
    }
    if (
      error instanceof OidcRemoteError &&
      (error.status === 401 || error.status === 403)
    ) {
      // Introspection authenticates this client rather than the end-user token.
      // HTTP 401/403 indicates permanent client credential or policy misconfiguration
      // rather than a transient IdP outage or end-user session revocation.
      process.stderr.write(
        `[oidc] Introspection endpoint rejected client credentials (HTTP ${error.status}); verify OIDC_CLIENT_ID and OIDC_CLIENT_SECRET configuration\n`,
      );
      return { status: "client_auth_error", httpStatus: error.status };
    }
    return { status: "revoked" };
  }
}

async function verifyUserinfoSession(
  endpoint: string,
  accessToken: string,
  expectedSub: string,
  requiredGroups: Set<string> | null,
): Promise<SessionActiveCheckResult> {
  try {
    const info = (await fetchJson(endpoint, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })) as { sub?: unknown; groups?: unknown; error?: unknown };
    if (
      !info ||
      typeof info !== "object" ||
      Array.isArray(info) ||
      "error" in info ||
      info.sub !== expectedSub
    ) {
      return { status: "revoked" };
    }
    const groups =
      requiredGroups === null ? undefined : parseGroupsClaim(info.groups);
    if (groups === null) return { status: "revoked" };
    return groupsSatisfyRequirement(groups, requiredGroups)
      ? { status: "active" }
      : { status: "revoked" };
  } catch (error) {
    if (isTransientOidcError(error)) {
      return {
        status: "transient_error",
        retryAfterSeconds: error.retryAfterSeconds,
      };
    }
    // Central revocation / group revalidation via /oauth/userinfo is fail-closed.
    return { status: "revoked" };
  }
}

function combineParallelActiveChecks(
  introspect: SessionActiveCheckResult,
  userinfo: SessionActiveCheckResult,
): SessionActiveCheckResult {
  if (introspect.status === "revoked" || userinfo.status === "revoked") {
    return { status: "revoked" };
  }
  if (introspect.status === "client_auth_error") return introspect;
  if (introspect.status === "transient_error") return introspect;
  if (userinfo.status === "transient_error") return userinfo;
  return { status: "active" };
}

export async function sessionStillActive(
  session: OidcSessionRecord,
): Promise<SessionActiveCheckResult> {
  const requiredGroups = oidcRequiredGroups();
  if (!session.accessToken) {
    // Fail closed when OIDC_REQUIRED_GROUPS is enforced: cannot revalidate
    // central revocation or group membership without an access token.
    return requiredGroups === null
      ? { status: "active" }
      : { status: "revoked" };
  }
  let discovery: OidcDiscovery;
  try {
    discovery = await loadDiscovery();
  } catch (error) {
    if (isTransientOidcError(error)) {
      return {
        status: "transient_error",
        retryAfterSeconds: error.retryAfterSeconds,
      };
    }
    return { status: "revoked" };
  }
  const secret = readClientSecret();
  const clientId = oidcClientId();
  if (discovery.introspection_endpoint && secret && clientId) {
    if (requiredGroups === null) {
      return introspectAccessToken(
        discovery.introspection_endpoint,
        clientId,
        secret,
        session.accessToken,
        session.identity.sub,
      );
    }
    // Introspection alone does not revalidate OIDC_REQUIRED_GROUPS; require
    // userinfo revalidation fail-closed when group enforcement is active.
    if (!discovery.userinfo_endpoint) return { status: "revoked" };
    const [introspect, userinfo] = await Promise.all([
      introspectAccessToken(
        discovery.introspection_endpoint,
        clientId,
        secret,
        session.accessToken,
        session.identity.sub,
      ),
      verifyUserinfoSession(
        discovery.userinfo_endpoint,
        session.accessToken,
        session.identity.sub,
        requiredGroups,
      ),
    ]);
    return combineParallelActiveChecks(introspect, userinfo);
  }
  if (discovery.userinfo_endpoint) {
    return verifyUserinfoSession(
      discovery.userinfo_endpoint,
      session.accessToken,
      session.identity.sub,
      requiredGroups,
    );
  }
  // Fail closed when OIDC_REQUIRED_GROUPS is enforced and neither revocation
  // nor userinfo endpoint is advertised by discovery.
  return requiredGroups === null ? { status: "active" } : { status: "revoked" };
}
