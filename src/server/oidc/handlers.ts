import { createHash, randomBytes } from "node:crypto";
import {
  oidcAllowedGroups,
  readOidcRolePolicy,
  resolveOidcRoleFromGroups,
} from "../management-rbac";
import { deleteOidcSession, getOidcSession } from "../oidc-session-store";
import {
  callbackSessionRedirect,
  consumePendingFlow,
  exchangeAuthorizationCode,
  pruneMaps,
  readCallbackQuery,
  readPendingFlow,
  resolveCallbackGroups,
  verifyCallbackAccessTokenResource,
} from "./callback-helpers";
import {
  currentNow,
  FLOW_COOKIE,
  groupsSatisfyRequirement,
  OIDC_SCOPES,
  oidcClientId,
  oidcConfigured,
  oidcIssuer,
  oidcRedirectUri,
  oidcResource,
  oidcState,
  PENDING_LIMIT,
  PENDING_TTL_MS,
  type OidcDiscovery,
  type OidcIdentity,
  type PendingFlow,
  type TokenExchangeResult,
} from "./config";
import {
  isTransientOidcError,
  loadDiscovery,
  tokenEndpointAuthMode,
} from "./discovery";
import {
  clearCookies,
  clearFlowErrorResponse,
  hostAllowedForFlow,
  oidcErrorResponse,
  redirectResponse,
  requireOidcCodeFlow,
  safeOidcReturnTo,
  sessionCookie,
  textResponse,
} from "./error-page";
import { verifyOidcIdTokenDetailed } from "./jwt";
import { extractOidcBearer, extractOidcCookie } from "./verify";

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export async function handleOidcAuthorize(req: Request): Promise<Response> {
  const gated = requireOidcCodeFlow(
    req,
    "OIDC login is not available on this host",
  );
  if (gated) return gated;

  const redirectUri = oidcRedirectUri();
  const clientId = oidcClientId();
  if (!redirectUri || !clientId) {
    return oidcErrorResponse(
      req,
      503,
      "OIDC authorization-code flow is not configured",
    );
  }
  if (Bun.env.OIDC_RESOURCE?.trim() && !oidcResource()) {
    return oidcErrorResponse(req, 503, "OIDC resource indicator is invalid");
  }

  try {
    const discovery = await loadDiscovery();
    if (!tokenEndpointAuthMode(discovery)) {
      return oidcErrorResponse(
        req,
        503,
        "OIDC token endpoint authentication is not supported",
      );
    }
    pruneMaps(oidcState.pendingFlows, PENDING_LIMIT);
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const browserBinding = randomBytes(32).toString("base64url");
    const requestedReturn = new URL(req.url).searchParams.get("return_to");
    const returnTo = safeOidcReturnTo(requestedReturn);
    oidcState.pendingFlows.set(state, {
      browserBinding,
      returnTo,
      verifier,
      nonce,
      redirectUri,
      expiresAt: Date.now() + PENDING_TTL_MS,
    });
    const authorize = new URL(discovery.authorization_endpoint);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", clientId);
    authorize.searchParams.set("redirect_uri", redirectUri);
    authorize.searchParams.set("scope", OIDC_SCOPES);
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("nonce", nonce);
    authorize.searchParams.set("code_challenge", pkceChallenge(verifier));
    authorize.searchParams.set("code_challenge_method", "S256");
    const resource = oidcResource();
    if (resource) authorize.searchParams.set("resource", resource);
    return redirectResponse(
      authorize.toString(),
      sessionCookie(
        req,
        browserBinding,
        Math.floor(PENDING_TTL_MS / 1000),
        FLOW_COOKIE,
      ),
    );
  } catch (error) {
    process.stderr.write(
      `OIDC authorize start failed: ${error instanceof Error ? error.message : "unknown error"}\n`,
    );
    return oidcErrorResponse(req, 502, "OIDC discovery failed");
  }
}

async function authorizeCallbackIdentity(params: {
  req: Request;
  state: string;
  pending: PendingFlow;
  identity: OidcIdentity;
  tokens: TokenExchangeResult;
  clientId: string;
  discovery: OidcDiscovery;
}): Promise<Response | null> {
  const { req, state, pending, identity, tokens, clientId, discovery } = params;
  const policy = readOidcRolePolicy();
  if (!policy.isConfigured) {
    consumePendingFlow(state);
    return clearFlowErrorResponse(
      req,
      403,
      "OIDC authorization policy is not configured",
      {
        accountEmail: identity.email,
        denialReason: "unconfigured_policy",
        guidance:
          "This OpenCodex deployment does not have an OIDC role group policy configured yet. Ask your OpenCodex administrator to configure role groups, or sign out and switch accounts.",
      },
    );
  }
  const resourceCheck = await verifyCallbackAccessTokenResource({
    idToken: tokens.idToken,
    accessToken: tokens.accessToken,
    expectedSub: identity.sub,
    clientId,
    discovery,
  });
  if (resourceCheck.status === "transient_error") {
    pending.completionStarted = false;
    return oidcErrorResponse(
      req,
      503,
      "OIDC token verification is temporarily unavailable",
      { retryAfterSeconds: resourceCheck.retryAfterSeconds },
    );
  }
  if (resourceCheck.status !== "active") {
    consumePendingFlow(state);
    return clearFlowErrorResponse(req, 403, "OIDC token resource mismatch", {
      accountEmail: identity.email,
      denialReason: "resource_mismatch",
      guidance:
        "Your identity token was not issued for this OpenCodex instance. Sign out and switch accounts, or ask an OpenCodex owner to verify the OIDC client configuration.",
    });
  }
  let groups: string[] | undefined;
  try {
    groups = await resolveCallbackGroups(
      identity,
      tokens.accessToken,
      discovery,
    );
  } catch (error) {
    if (isTransientOidcError(error)) {
      pending.completionStarted = false;
      return oidcErrorResponse(
        req,
        503,
        "OIDC group verification is temporarily unavailable",
        { retryAfterSeconds: error.retryAfterSeconds },
      );
    }
    throw error;
  }
  const role = resolveOidcRoleFromGroups(groups, policy);
  if (!role || !groupsSatisfyRequirement(groups, oidcAllowedGroups(policy))) {
    consumePendingFlow(state);
    return clearFlowErrorResponse(req, 403, "OIDC group membership required", {
      accountEmail: identity.email,
      denialReason: "missing_group",
      guidance:
        "Your account does not belong to an authorized OpenCodex role group. Ask an OpenCodex owner to grant you viewer, operator, or owner group access, or sign out and switch to an authorized account.",
    });
  }
  if (groups !== undefined) identity.groups = groups;
  identity.role = role;
  return null;
}

export async function handleOidcCallback(req: Request): Promise<Response> {
  const gated = requireOidcCodeFlow(
    req,
    "OIDC callback is not available on this host",
  );
  if (gated) return gated;

  const issuer = oidcIssuer();
  if (!issuer) {
    return oidcErrorResponse(req, 503, "OIDC issuer is not configured");
  }

  let discovery: OidcDiscovery;
  try {
    discovery = await loadDiscovery();
  } catch {
    return oidcErrorResponse(req, 503, "OIDC discovery unavailable");
  }
  const requireIss =
    discovery.authorization_response_iss_parameter_supported === true;

  const query = readCallbackQuery(req, issuer, requireIss);
  if (!query.ok) return query.response;

  const pending = readPendingFlow(req, query.state);
  if (pending instanceof Response) return pending;

  const clientId = oidcClientId();
  if (!clientId) {
    consumePendingFlow(query.state);
    return clearFlowErrorResponse(req, 503, "OIDC client id is not configured");
  }

  try {
    let tokens = pending.tokens;
    if (!tokens) {
      if (pending.exchangeStarted) {
        return oidcErrorResponse(
          req,
          409,
          "OIDC callback token exchange is already in progress",
        );
      }
      pending.exchangeStarted = true;
      try {
        tokens = await exchangeAuthorizationCode(pending, query.code, clientId);
        pending.tokens = tokens;
      } catch (error) {
        consumePendingFlow(query.state);
        throw error;
      }
    }

    const verified = await verifyOidcIdTokenDetailed(
      tokens.idToken,
      pending.nonce,
      { isGroupCheckSkipped: true },
    );
    if (verified.status === "upstream_unavailable") {
      return oidcErrorResponse(
        req,
        503,
        "OIDC identity verification is temporarily unavailable",
        { retryAfterSeconds: verified.retryAfterSeconds },
      );
    }
    if (verified.status !== "authenticated") {
      consumePendingFlow(query.state);
      return clearFlowErrorResponse(req, 401, "OIDC identity token is invalid");
    }
    if (pending.completionStarted) {
      return oidcErrorResponse(
        req,
        409,
        "OIDC callback completion is already in progress",
      );
    }
    pending.completionStarted = true;
    const identity = verified.identity;
    const authError = await authorizeCallbackIdentity({
      req,
      state: query.state,
      pending,
      identity,
      tokens,
      clientId,
      discovery,
    });
    if (authError) return authError;
    consumePendingFlow(query.state);
    return callbackSessionRedirect(req, pending, identity, tokens);
  } catch (error) {
    consumePendingFlow(query.state);
    process.stderr.write(
      `OIDC callback failed: ${error instanceof Error ? error.message : "unknown error"}\n`,
    );
    return clearFlowErrorResponse(req, 502, "OIDC token exchange failed");
  }
}

function oidcPostLogoutRedirectUri(
  redirectUri = oidcRedirectUri(),
): string | null {
  if (!redirectUri) return null;
  try {
    return new URL("/", redirectUri).toString();
  } catch {
    return null;
  }
}

export function handleOidcClientMetadata(req: Request): Response {
  const gated = requireOidcCodeFlow(
    req,
    "OIDC client metadata is not available on this host",
  );
  if (gated) return gated;
  const clientId = oidcClientId();
  const redirectUri = oidcRedirectUri();
  if (!clientId || !redirectUri) {
    return textResponse(404, "OIDC client metadata is not configured");
  }
  const origin = new URL(redirectUri).origin;
  if (clientId !== `${origin}/oauth/client.json`) {
    return textResponse(404, "OIDC client metadata is not configured");
  }
  const postLogoutRedirectUri = oidcPostLogoutRedirectUri(redirectUri);
  return new Response(
    JSON.stringify({
      client_id: clientId,
      client_name: "OpenCodex",
      client_uri: `${origin}/`,
      redirect_uris: [redirectUri],
      ...(postLogoutRedirectUri
        ? { post_logout_redirect_uris: [postLogoutRedirectUri] }
        : {}),
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: OIDC_SCOPES,
      token_endpoint_auth_method: "none",
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

export async function handleOidcLogout(req: Request): Promise<Response> {
  if (!hostAllowedForFlow(req)) {
    return oidcErrorResponse(
      req,
      403,
      "OIDC logout is not available on this host",
      { title: "Sign-out unavailable" },
    );
  }
  const now = currentNow();
  const cookie = extractOidcCookie(req);
  let idTokenHint: string | undefined;
  if (cookie) {
    idTokenHint = getOidcSession(cookie, now)?.idToken;
    deleteOidcSession(cookie);
  }
  const bearer = extractOidcBearer(req);
  if (bearer?.startsWith("ocx_oidc_")) {
    if (!idTokenHint) {
      idTokenHint = getOidcSession(bearer, now)?.idToken;
    }
    deleteOidcSession(bearer);
  }

  const location = oidcPostLogoutRedirectUri() ?? "/";

  if (oidcConfigured()) {
    try {
      const discovery = await loadDiscovery();
      const clientId = oidcClientId();
      if (discovery.end_session_endpoint && clientId) {
        const endSession = new URL(discovery.end_session_endpoint);
        endSession.searchParams.set("client_id", clientId);
        endSession.searchParams.set("post_logout_redirect_uri", location);
        if (idTokenHint) {
          endSession.searchParams.set("id_token_hint", idTokenHint);
        }
        return redirectResponse(endSession.toString(), clearCookies(req));
      }
    } catch {
      /* local cookie clear is enough */
    }
  }
  return redirectResponse(location, clearCookies(req));
}
