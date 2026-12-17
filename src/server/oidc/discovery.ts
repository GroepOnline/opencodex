import {
  currentNow,
  DISCOVERY_TTL_MS,
  FETCH_TIMEOUT_MS,
  issuerEquals,
  JWKS_TTL_MS,
  MAX_RETRY_AFTER_SECONDS,
  normalizeIssuer,
  oidcFetch,
  oidcIssuer,
  oidcState,
  readClientSecret,
  type Jwk,
  type OidcDiscovery,
  type OidcTokenAuthMode,
} from "./config";

function discoveryUrl(issuer: string): string {
  return `${normalizeIssuer(issuer)}.well-known/openid-configuration`;
}

export type OidcRemoteErrorKind = "transient" | "permanent";

export class OidcRemoteError extends Error {
  readonly kind: OidcRemoteErrorKind;
  readonly status?: number;
  readonly retryAfterSeconds?: number;
  readonly oauthError?: string;

  constructor(
    kind: OidcRemoteErrorKind,
    message: string,
    options?: {
      status?: number;
      retryAfterSeconds?: number;
      oauthError?: string;
    },
  ) {
    super(message);
    this.name = "OidcRemoteError";
    this.kind = kind;
    this.status = options?.status;
    this.retryAfterSeconds = options?.retryAfterSeconds;
    this.oauthError = options?.oauthError;
  }
}

export function isTransientOidcError(error: unknown): error is OidcRemoteError {
  return error instanceof OidcRemoteError && error.kind === "transient";
}

function parseRetryAfterSeconds(
  header: string | null,
  now = currentNow(),
): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(MAX_RETRY_AFTER_SECONDS, parsed);
    }
    return undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const deltaSeconds = Math.ceil((dateMs - now) / 1000);
    if (deltaSeconds > 0) {
      return Math.min(MAX_RETRY_AFTER_SECONDS, deltaSeconds);
    }
  }
  return undefined;
}

async function parseOAuthErrorCode(
  response: Response,
): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { error?: unknown } | null;
    if (body && typeof body === "object" && typeof body.error === "string") {
      const code = body.error.trim();
      return code || undefined;
    }
  } catch {
    /* response body may not be JSON */
  }
  return undefined;
}

export async function fetchJson(
  url: string,
  init?: RequestInit,
): Promise<unknown> {
  const controller = new AbortController();
  const timeoutMs = oidcState.fetchTimeoutOverrideForTests ?? FETCH_TIMEOUT_MS;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await oidcFetch(url, {
        ...init,
        headers: { Accept: "application/json", ...(init?.headers ?? {}) },
        signal: controller.signal,
      });
    } catch {
      throw new OidcRemoteError(
        "transient",
        controller.signal.aborted
          ? "OIDC fetch timed out"
          : "OIDC fetch network error",
      );
    }
    if (!response.ok) {
      if (response.status === 429 || response.status >= 500) {
        const retryAfterSeconds = parseRetryAfterSeconds(
          response.headers.get("Retry-After"),
        );
        throw new OidcRemoteError(
          "transient",
          `OIDC fetch failed: ${response.status}`,
          {
            status: response.status,
            retryAfterSeconds,
          },
        );
      }
      const oauthError = await parseOAuthErrorCode(response);
      throw new OidcRemoteError(
        "permanent",
        `OIDC fetch failed: ${response.status}`,
        {
          status: response.status,
          oauthError,
        },
      );
    }
    try {
      return await response.json();
    } catch {
      throw new OidcRemoteError(
        "transient",
        "OIDC fetch returned invalid JSON",
      );
    }
  } finally {
    clearTimeout(timeout);
  }
}

function assertTrustedIssuerEndpoint(endpoint: string, issuer: string): void {
  const url = new URL(endpoint);
  const issuerUrl = new URL(issuer);
  if (
    url.protocol !== "https:" ||
    url.origin !== issuerUrl.origin ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error("OIDC endpoint is not on the trusted issuer origin");
  }
}

function filterStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseDiscoveryDocument(
  body: Partial<OidcDiscovery>,
  issuer: string,
): OidcDiscovery {
  if (
    typeof body.issuer !== "string" ||
    typeof body.authorization_endpoint !== "string" ||
    typeof body.token_endpoint !== "string" ||
    typeof body.jwks_uri !== "string"
  ) {
    throw new Error("OIDC discovery document is incomplete");
  }
  if (!issuerEquals(body.issuer, issuer)) {
    throw new Error("OIDC discovery issuer mismatch");
  }
  const endpoints = [
    body.authorization_endpoint,
    body.token_endpoint,
    body.jwks_uri,
    body.userinfo_endpoint,
    body.end_session_endpoint,
    body.introspection_endpoint,
  ];
  for (const endpoint of endpoints) {
    if (endpoint) assertTrustedIssuerEndpoint(endpoint, issuer);
  }
  const tokenAuthMethods = filterStringArray(
    body.token_endpoint_auth_methods_supported,
  );
  const signingAlgs = filterStringArray(
    body.id_token_signing_alg_values_supported,
  );
  return {
    issuer: body.issuer,
    authorization_endpoint: body.authorization_endpoint,
    token_endpoint: body.token_endpoint,
    jwks_uri: body.jwks_uri,
    userinfo_endpoint: optionalString(body.userinfo_endpoint),
    introspection_endpoint: optionalString(body.introspection_endpoint),
    end_session_endpoint: optionalString(body.end_session_endpoint),
    ...(body.authorization_response_iss_parameter_supported === true
      ? { authorization_response_iss_parameter_supported: true }
      : {}),
    ...(tokenAuthMethods
      ? { token_endpoint_auth_methods_supported: tokenAuthMethods }
      : {}),
    ...(signingAlgs
      ? { id_token_signing_alg_values_supported: signingAlgs }
      : {}),
  };
}

export async function loadDiscovery(): Promise<OidcDiscovery> {
  const issuer = oidcIssuer();
  if (!issuer) throw new Error("OIDC issuer is not configured");
  const now = Date.now();
  if (
    oidcState.discoveryCache &&
    now - oidcState.discoveryCache.fetchedAt < DISCOVERY_TTL_MS
  ) {
    return oidcState.discoveryCache.discovery;
  }
  const body = (await fetchJson(
    discoveryUrl(issuer),
  )) as Partial<OidcDiscovery>;
  const discovery = parseDiscoveryDocument(body, issuer);
  oidcState.discoveryCache = { discovery, fetchedAt: now };
  return discovery;
}

export function tokenEndpointAuthMode(
  discovery: OidcDiscovery,
): OidcTokenAuthMode | null {
  const methods = discovery.token_endpoint_auth_methods_supported;
  const secret = readClientSecret();

  if (methods?.includes("client_secret_basic") && secret) {
    return "client_secret_basic";
  }
  if (methods?.includes("none")) return "none";

  // OIDC providers predating RFC 8414 metadata commonly omit the field.
  // Preserve the existing confidential-client behavior only when a secret is
  // configured; never silently downgrade a secretless client to public.
  if ((!methods || methods.length === 0) && secret) {
    return "client_secret_basic";
  }
  return null;
}

export async function loadJwks(): Promise<Jwk[]> {
  const now = Date.now();
  if (oidcState.jwksCache && now - oidcState.jwksCache.fetchedAt < JWKS_TTL_MS)
    return oidcState.jwksCache.keys;
  const discovery = await loadDiscovery();
  const body = (await fetchJson(discovery.jwks_uri)) as { keys?: Jwk[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  if (keys.length === 0) throw new Error("OIDC JWKS empty");
  oidcState.jwksCache = { keys, fetchedAt: now };
  return keys;
}

export function buildTokenEndpointHeaders(
  mode: OidcTokenAuthMode,
  clientId: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
  };
  if (mode === "client_secret_basic") {
    const secret = readClientSecret();
    if (!secret) throw new Error("OIDC client secret is unavailable");
    const credentials = Buffer.from(`${clientId}:${secret}`, "utf8").toString(
      "base64",
    );
    headers.Authorization = `Basic ${credentials}`;
  }
  return headers;
}
