import { randomBytes } from "node:crypto";
import { putOidcSession } from "../oidc-session-store";
import {
  FLOW_COOKIE,
  issuerEquals,
  oidcResource,
  oidcState,
  PENDING_LIMIT,
  readClientSecret,
  REFRESH_SESSION_TTL_MS,
  SESSION_LIMIT,
  SESSION_TTL_CAP_MS,
  type OidcDiscovery,
  type OidcIdentity,
  type PendingFlow,
  type SessionActiveCheckResult,
  type TokenExchangeResult,
} from "./config";
import {
  buildTokenEndpointHeaders,
  fetchJson,
  isTransientOidcError,
  loadDiscovery,
  tokenEndpointAuthMode,
} from "./discovery";
import {
  oidcErrorResponse,
  redirectResponse,
  sessionCookie,
} from "./error-page";
import { idTokenExpSeconds, parseAccessTokenExpiresAt } from "./jwt";
import {
  cgPlaneValid,
  checkAccessTokenResourceLocally,
  idTokenHasMatchingResource,
  parseGroupsFromPayload,
  userinfoResourceValid,
} from "./resource";
import { introspectAccessToken } from "./session-active";
import { extractOidcCookie } from "./verify";

export function pruneMaps(
  map: Map<string, { expiresAt: number }>,
  limit: number,
  now = Date.now(),
): void {
  for (const [key, record] of map) {
    if (record.expiresAt <= now) map.delete(key);
  }
  while (map.size >= limit) {
    const oldest = map.keys().next().value as string | undefined;
    if (!oldest) break;
    map.delete(oldest);
  }
}

function mintSession(
  identity: OidcIdentity,
  tokens: {
    idToken?: string;
    accessToken?: string;
    refreshToken?: string;
    accessTokenExpiresAt?: number;
  },
  expSeconds?: number,
): {
  token: string;
  maxAge: number;
} {
  const now = Date.now();
  const token = `ocx_oidc_${randomBytes(32).toString("base64url")}`;
  const fromToken =
    typeof expSeconds === "number"
      ? Math.max(0, expSeconds * 1000 - now)
      : SESSION_TTL_CAP_MS;
  const ttl = tokens.refreshToken
    ? REFRESH_SESSION_TTL_MS
    : Math.min(fromToken, SESSION_TTL_CAP_MS);
  putOidcSession(
    token,
    {
      identity,
      ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
      ...(tokens.accessToken ? { accessToken: tokens.accessToken } : {}),
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      ...(typeof tokens.accessTokenExpiresAt === "number"
        ? { accessTokenExpiresAt: tokens.accessTokenExpiresAt }
        : {}),
      expiresAt: now + ttl,
    },
    SESSION_LIMIT,
    now,
  );
  return { token, maxAge: Math.max(1, Math.floor(ttl / 1000)) };
}

export function readCallbackQuery(
  req: Request,
  expectedIssuer: string,
  requireIss: boolean,
):
  | { ok: true; code: string; state: string }
  | { ok: false; response: Response } {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return {
      ok: false,
      response: oidcErrorResponse(req, 400, "OIDC callback URL is invalid"),
    };
  }
  const iss = url.searchParams.get("iss")?.trim();
  if ((iss !== undefined || requireIss) && !issuerEquals(iss, expectedIssuer)) {
    return {
      ok: false,
      response: oidcErrorResponse(req, 400, "OIDC callback issuer mismatch"),
    };
  }
  if (url.searchParams.get("error")) {
    return {
      ok: false,
      response: oidcErrorResponse(req, 400, "OIDC authorization was denied"),
    };
  }
  const code = url.searchParams.get("code")?.trim();
  const state = url.searchParams.get("state")?.trim();
  if (!code || !state) {
    return {
      ok: false,
      response: oidcErrorResponse(
        req,
        400,
        "OIDC callback is missing code or state",
      ),
    };
  }
  return { ok: true, code, state };
}

export function readPendingFlow(
  req: Request,
  state: string,
): PendingFlow | Response {
  pruneMaps(oidcState.pendingFlows, PENDING_LIMIT);
  const pending = oidcState.pendingFlows.get(state);
  if (
    !pending ||
    extractOidcCookie(req, FLOW_COOKIE) !== pending.browserBinding
  ) {
    return oidcErrorResponse(req, 400, "OIDC callback state is invalid");
  }
  return pending;
}

export function consumePendingFlow(state: string): void {
  oidcState.pendingFlows.delete(state);
}

export async function exchangeAuthorizationCode(
  pending: PendingFlow,
  code: string,
  clientId: string,
): Promise<TokenExchangeResult> {
  const discovery = await loadDiscovery();
  const mode = tokenEndpointAuthMode(discovery);
  if (!mode) {
    throw new Error("OIDC token endpoint authentication is not supported");
  }

  const headers = buildTokenEndpointHeaders(mode, clientId);

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: pending.redirectUri,
    client_id: clientId,
    code_verifier: pending.verifier,
  });
  const resource = oidcResource();
  if (resource) body.set("resource", resource);

  const now = Date.now();
  const tokenResponse = (await fetchJson(discovery.token_endpoint, {
    method: "POST",
    headers,
    body,
  })) as {
    id_token?: unknown;
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
  };
  const idToken =
    typeof tokenResponse.id_token === "string" ? tokenResponse.id_token : "";
  const accessToken =
    typeof tokenResponse.access_token === "string" && tokenResponse.access_token
      ? tokenResponse.access_token
      : undefined;
  const refreshToken =
    typeof tokenResponse.refresh_token === "string" &&
    tokenResponse.refresh_token
      ? tokenResponse.refresh_token
      : undefined;
  const accessTokenExpiresAt = parseAccessTokenExpiresAt(
    tokenResponse,
    idToken || undefined,
    now,
  );
  return {
    idToken,
    ...(accessToken ? { accessToken } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(accessTokenExpiresAt !== undefined ? { accessTokenExpiresAt } : {}),
  };
}

export function callbackSessionRedirect(
  req: Request,
  pending: PendingFlow,
  identity: OidcIdentity,
  tokens: TokenExchangeResult,
): Response {
  const session = mintSession(
    identity,
    {
      idToken: tokens.idToken || undefined,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
    },
    idTokenExpSeconds(tokens.idToken),
  );
  return redirectResponse(pending.returnTo, [
    sessionCookie(req, session.token, session.maxAge),
    sessionCookie(req, "", 0, FLOW_COOKIE),
  ]);
}

export async function resolveCallbackGroups(
  identity: OidcIdentity,
  accessToken: string | undefined,
  discovery: OidcDiscovery,
): Promise<string[] | undefined> {
  if (identity.groups !== undefined) return identity.groups;
  if (!accessToken || !discovery.userinfo_endpoint) return undefined;
  const info = (await fetchJson(discovery.userinfo_endpoint, {
    headers: { Authorization: `Bearer ${accessToken}` },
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
    info.sub !== identity.sub ||
    !cgPlaneValid(info.cg_plane) ||
    !userinfoResourceValid(info, oidcResource(), false)
  ) {
    return undefined;
  }
  const parsed = parseGroupsFromPayload(info);
  return parsed ?? undefined;
}

async function verifyCallbackUserinfoResource(params: {
  endpoint: string;
  accessToken: string;
  expectedSub: string;
  expectedResource: string;
}): Promise<SessionActiveCheckResult> {
  try {
    const info = (await fetchJson(params.endpoint, {
      headers: { Authorization: `Bearer ${params.accessToken}` },
    })) as {
      sub?: unknown;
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
      !userinfoResourceValid(info, params.expectedResource, true)
    ) {
      return { status: "revoked" };
    }
    return { status: "active" };
  } catch (error) {
    if (isTransientOidcError(error)) {
      return {
        status: "transient_error",
        retryAfterSeconds: error.retryAfterSeconds,
      };
    }
    return { status: "revoked" };
  }
}

export async function verifyCallbackAccessTokenResource(params: {
  idToken?: string;
  accessToken: string | undefined;
  expectedSub: string;
  clientId: string;
  discovery: OidcDiscovery;
}): Promise<SessionActiveCheckResult> {
  const expectedResource = oidcResource();
  if (!expectedResource) return { status: "active" };
  if (!params.accessToken) return { status: "revoked" };
  const localCheck = checkAccessTokenResourceLocally(
    params.accessToken,
    expectedResource,
  );
  if (localCheck === "mismatch") {
    return { status: "revoked" };
  }
  const secret = readClientSecret();
  if (params.discovery.introspection_endpoint && secret) {
    return introspectAccessToken({
      endpoint: params.discovery.introspection_endpoint,
      clientId: params.clientId,
      secret,
      accessToken: params.accessToken,
      expectedSub: params.expectedSub,
      expectedResource,
    });
  }
  if (localCheck === "needs_introspection") {
    if (
      !idTokenHasMatchingResource(params.idToken, expectedResource) ||
      !params.discovery.userinfo_endpoint
    ) {
      return { status: "revoked" };
    }
    return verifyCallbackUserinfoResource({
      endpoint: params.discovery.userinfo_endpoint,
      accessToken: params.accessToken,
      expectedSub: params.expectedSub,
      expectedResource,
    });
  }
  return { status: "active" };
}
