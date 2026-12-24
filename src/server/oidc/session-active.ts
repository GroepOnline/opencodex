import {
  readOidcRolePolicy,
  resolveOidcRoleFromGroups,
  type OidcRolePolicy,
} from "../management-rbac";
import {
  oidcClientId,
  oidcResource,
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
import {
  cgPlaneValid,
  checkAccessTokenResourceLocally,
  introspectionResourceValid,
  parseGroupsFromPayload,
  userinfoResourceValid,
} from "./resource";

export async function introspectAccessToken(params: {
  endpoint: string;
  clientId: string;
  secret: string;
  accessToken: string;
  expectedSub: string;
  expectedResource: string | null;
}): Promise<SessionActiveCheckResult> {
  try {
    const credentials = Buffer.from(
      `${params.clientId}:${params.secret}`,
      "utf8",
    ).toString("base64");
    const result = (await fetchJson(params.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        token: params.accessToken,
        token_type_hint: "access_token",
      }),
    })) as {
      active?: unknown;
      sub?: unknown;
      client_id?: unknown;
      aud?: unknown;
      resource?: unknown;
    };
    const resourceOk = introspectionResourceValid(
      result,
      params.expectedResource,
    );
    const active =
      result.active === true &&
      resourceOk &&
      (result.sub === undefined || result.sub === params.expectedSub) &&
      (result.client_id === undefined || result.client_id === params.clientId);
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

async function verifyUserinfoSession(params: {
  endpoint: string;
  accessToken: string;
  expectedSub: string;
  expectedResource: string | null;
  isResourceClaimRequired: boolean;
  policy: OidcRolePolicy;
}): Promise<SessionActiveCheckResult> {
  if (!params.policy.isConfigured) {
    return {
      status: "forbidden",
      reason: "OIDC authorization policy is not configured",
    };
  }
  try {
    const info = (await fetchJson(params.endpoint, {
      headers: { Authorization: `Bearer ${params.accessToken}` },
    })) as {
      sub?: unknown;
      groups?: unknown;
      cg_groups?: unknown;
      cg_plane?: unknown;
      resource?: unknown;
      error?: unknown;
    };
    if (
      !info ||
      typeof info !== "object" ||
      Array.isArray(info) ||
      "error" in info ||
      info.sub !== params.expectedSub ||
      !cgPlaneValid(info.cg_plane) ||
      !userinfoResourceValid(
        info,
        params.expectedResource,
        params.isResourceClaimRequired,
      )
    ) {
      return { status: "revoked" };
    }
    const groups = parseGroupsFromPayload(info);
    if (groups === null) return { status: "revoked" };
    const role = resolveOidcRoleFromGroups(groups, params.policy);
    if (!role) {
      return { status: "forbidden", reason: "OIDC group membership required" };
    }
    return {
      status: "active",
      ...(groups !== undefined ? { groups } : {}),
      role,
    };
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
  if (userinfo.status === "client_auth_error") return userinfo;
  if (introspect.status === "forbidden") return introspect;
  if (userinfo.status === "forbidden") return userinfo;
  if (introspect.status === "transient_error") return introspect;
  if (userinfo.status === "transient_error") return userinfo;
  return {
    status: "active",
    ...(userinfo.groups !== undefined ? { groups: userinfo.groups } : {}),
    ...(userinfo.role !== undefined ? { role: userinfo.role } : {}),
  };
}

export async function sessionStillActive(
  session: OidcSessionRecord,
): Promise<SessionActiveCheckResult> {
  const policy = readOidcRolePolicy();
  if (!policy.isConfigured) {
    return {
      status: "forbidden",
      reason: "OIDC authorization policy is not configured",
    };
  }
  if (!session.accessToken) {
    return { status: "revoked" };
  }
  const expectedResource = oidcResource();
  const localResourceCheck = checkAccessTokenResourceLocally(
    session.accessToken,
    expectedResource,
  );
  if (localResourceCheck === "mismatch") {
    return { status: "revoked" };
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
    if (!discovery.userinfo_endpoint) return { status: "revoked" };
    const [introspect, userinfo] = await Promise.all([
      introspectAccessToken({
        endpoint: discovery.introspection_endpoint,
        clientId,
        secret,
        accessToken: session.accessToken,
        expectedSub: session.identity.sub,
        expectedResource,
      }),
      verifyUserinfoSession({
        endpoint: discovery.userinfo_endpoint,
        accessToken: session.accessToken,
        expectedSub: session.identity.sub,
        expectedResource,
        isResourceClaimRequired: false,
        policy,
      }),
    ]);
    return combineParallelActiveChecks(introspect, userinfo);
  }
  if (discovery.userinfo_endpoint) {
    return verifyUserinfoSession({
      endpoint: discovery.userinfo_endpoint,
      accessToken: session.accessToken,
      expectedSub: session.identity.sub,
      expectedResource,
      isResourceClaimRequired: localResourceCheck === "needs_introspection",
      policy,
    });
  }
  return { status: "revoked" };
}
