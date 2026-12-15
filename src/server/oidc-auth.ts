/**
 * OIDC consumer for the management GUI.
 *
 * When OIDC_ISSUER + OIDC_CLIENT_ID are set, a verified ID token
 * (Authorization Bearer) or an `ocx_oidc` session cookie authorizes human
 * GUI/API use without the separate ocx_admin_* prompt. Authorization-code
 * + PKCE (`GET /oauth/login` → `/oauth/callback`) supports confidential
 * clients via OIDC_CLIENT_SECRET_FILE and public PKCE clients when discovery
 * advertises token_endpoint_auth_methods_supported=["none"].
 *
 * OIDC_RESOURCE optionally sends an RFC 8707 resource indicator on authorize
 * and token exchange. The login transaction is bound to the browser with an
 * HttpOnly flow cookie (state/nonce/PKCE/browserBinding/returnTo).
 * Data-plane /v1/* stays on service-api-token.
 * Fail closed when env is unset, discovery is incompatible, or the token is
 * invalid.
 */

import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import {
  clearOidcSessionStore,
  closeOidcSessionStore,
  deleteOidcSession,
  getOidcSession,
  hashOidcSessionToken,
  pruneOidcSessions,
  putOidcSession,
  updateOidcSessionTokens,
  type StoredOidcSession,
} from "./oidc-session-store";

export type OidcIdentity = {
  email: string;
  sub: string;
  groups?: string[];
};

type Jwk = JsonWebKey & {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
  key_ops?: string[];
};

type OidcDiscovery = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
  introspection_endpoint?: string;
  authorization_response_iss_parameter_supported?: boolean;
  token_endpoint_auth_methods_supported?: string[];
  id_token_signing_alg_values_supported?: string[];
};

type JwksCache = { keys: Jwk[]; fetchedAt: number };
type DiscoveryCache = { discovery: OidcDiscovery; fetchedAt: number };

type PendingFlow = {
  verifier: string;
  nonce: string;
  redirectUri: string;
  browserBinding: string;
  returnTo: string;
  expiresAt: number;
};

type OidcSessionRecord = StoredOidcSession;

const JWKS_TTL_MS = 60 * 60_000;
const DISCOVERY_TTL_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 3_000;
const PENDING_TTL_MS = 10 * 60_000;
const PENDING_LIMIT = 64;
const SESSION_LIMIT = 128;
const SESSION_TTL_CAP_MS = 60 * 60_000;
const REFRESH_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const ACCESS_TOKEN_REFRESH_SKEW_MS = 30_000;
const DEFAULT_REVALIDATION_CACHE_TTL_MS = 30_000;
const DEFAULT_SESSION_PRUNE_INTERVAL_MS = 5 * 60_000;
const SECRET_FILE_MAX_BYTES = 4_096;
const OIDC_COOKIE = "ocx_oidc";
const FLOW_COOKIE = "ocx_oidc_flow";
const OIDC_SCOPES = "openid profile email";

type RevalidationCacheEntry = {
  expiresAt: number;
};

let jwksCache: JwksCache | null = null;
let discoveryCache: DiscoveryCache | null = null;
let lastSessionPruneAt = 0;
const pendingFlows = new Map<string, PendingFlow>();
const inFlightRefreshes = new Map<string, Promise<OidcSessionRecord | null>>();
const revalidationCache = new Map<string, RevalidationCacheEntry>();

type FetchFn = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;
let fetchOverrideForTests: FetchFn | null = null;

type VerifyFn = (req: Request) => Promise<OidcIdentity | null>;
let verifyOverrideForTests: VerifyFn | null = null;

export function resetOidcStateForTests(): void {
  jwksCache = null;
  discoveryCache = null;
  lastSessionPruneAt = 0;
  pendingFlows.clear();
  inFlightRefreshes.clear();
  revalidationCache.clear();
  clearOidcSessionStore();
  fetchOverrideForTests = null;
  verifyOverrideForTests = null;
}

/** Test-only: simulate a proxy restart by dropping in-memory caches and closing SQLite without deleting persisted rows. */
export function resetOidcMemoryCachesForTests(): void {
  jwksCache = null;
  discoveryCache = null;
  lastSessionPruneAt = 0;
  pendingFlows.clear();
  inFlightRefreshes.clear();
  revalidationCache.clear();
  closeOidcSessionStore();
}

export function setOidcFetchForTests(fn: FetchFn | null): void {
  fetchOverrideForTests = fn;
}

export function setVerifyOidcRequestForTests(fn: VerifyFn | null): void {
  verifyOverrideForTests = fn;
}

function oidcFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  return (fetchOverrideForTests ?? fetch)(input, init);
}

export function oidcIssuer(): string | null {
  const raw = Bun.env.OIDC_ISSUER?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export function oidcClientId(): string | null {
  const raw = Bun.env.OIDC_CLIENT_ID?.trim();
  return raw || null;
}

export function oidcConfigured(): boolean {
  return !!oidcIssuer() && !!oidcClientId();
}

export function oidcResource(): string | null {
  const raw = Bun.env.OIDC_RESOURCE?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.hash
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function oidcRedirectUri(): string | null {
  const raw = Bun.env.OIDC_REDIRECT_URI?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const loopbackHttp =
      parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
    if (
      (parsed.protocol !== "https:" && !loopbackHttp) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.pathname !== "/oauth/callback"
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function normalizeIssuer(value: string): string {
  return value.endsWith("/") ? value : `${value}/`;
}

function issuerEquals(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  return normalizeIssuer(actual) === normalizeIssuer(expected);
}

function loopbackHostnames(): Set<string> {
  return new Set(["localhost", "127.0.0.1", "::1"]);
}

function isLoopbackHostname(hostname: string): boolean {
  return loopbackHostnames().has(
    hostname.trim().toLowerCase().replace(/\.$/, ""),
  );
}

export function oidcTrustedHosts(): Set<string> {
  const hosts = new Set<string>();
  const raw = Bun.env.OIDC_ALLOWED_HOSTS?.trim() || "";
  for (const part of raw.split(",")) {
    const host = part.trim().toLowerCase().replace(/\.$/, "");
    if (host) hosts.add(host);
  }
  const redirect = oidcRedirectUri();
  if (redirect) {
    try {
      const hostname = new URL(redirect).hostname.toLowerCase();
      hosts.add(hostname);
      if (isLoopbackHostname(hostname)) {
        for (const extra of loopbackHostnames()) hosts.add(extra);
      }
    } catch {
      /* ignore unparseable redirect */
    }
  }
  return hosts;
}

export function isOidcTrustedHost(hostname: string | undefined): boolean {
  if (!hostname) return false;
  return oidcTrustedHosts().has(
    hostname.trim().toLowerCase().replace(/\.$/, ""),
  );
}

export function oidcCodeFlowConfigured(): boolean {
  return oidcConfigured() && !!oidcRedirectUri();
}

export function oidcRequiredGroups(): Set<string> | null {
  const raw = Bun.env.OIDC_REQUIRED_GROUPS;
  if (raw === undefined) return null;
  const groups = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return new Set(groups);
}

function groupsSatisfyRequirement(
  groups: readonly string[] | undefined,
  required: Set<string> | null,
): boolean {
  if (!required) return true;
  if (required.size === 0 || !groups?.length) return false;
  return groups.some((group) => required.has(group));
}

function parseGroupsClaim(raw: unknown): string[] | undefined | null {
  if (raw === undefined) return undefined;
  if (
    !Array.isArray(raw) ||
    raw.length > 64 ||
    raw.some((entry) => typeof entry !== "string" || !entry.trim())
  ) {
    return null;
  }
  return [...new Set(raw.map((entry) => entry.trim()))];
}

function readClientSecret(): string | null {
  const path = Bun.env.OIDC_CLIENT_SECRET_FILE?.trim();
  if (!path) return null;
  try {
    const stat = lstatSync(path);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size > SECRET_FILE_MAX_BYTES
    ) {
      return null;
    }
    const secret = readFileSync(path, "utf8").trim();
    return secret.length > 0 ? secret : null;
  } catch {
    return null;
  }
}

function requestHostname(req: Request): string | undefined {
  const host = req.headers.get("Host");
  if (!host) return undefined;
  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function requestIsHttps(req: Request): boolean {
  const forwarded = req.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (forwarded === "https") return true;
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

function discoveryUrl(issuer: string): string {
  return `${normalizeIssuer(issuer)}.well-known/openid-configuration`;
}

type OidcErrorKind = "transient" | "permanent";

class OidcRemoteError extends Error {
  readonly kind: OidcErrorKind;
  readonly status?: number;
  readonly oauthError?: string;

  constructor(
    message: string,
    kind: OidcErrorKind,
    options?: { status?: number; oauthError?: string },
  ) {
    super(message);
    this.name = "OidcRemoteError";
    this.kind = kind;
    this.status = options?.status;
    this.oauthError = options?.oauthError;
  }
}

function isPermanentOidcError(error: unknown): boolean {
  return error instanceof OidcRemoteError && error.kind === "permanent";
}

function isTransientOidcError(error: unknown): boolean {
  return error instanceof OidcRemoteError && error.kind === "transient";
}

const PERMANENT_OAUTH_400_ERRORS = new Set([
  "invalid_grant",
  "invalid_client",
  "invalid_token",
]);

function classifyOidcHttpError(
  status: number,
  oauthError?: string,
): OidcErrorKind {
  if (status === 401 || status === 403) return "permanent";
  if (
    status === 400 &&
    oauthError &&
    PERMANENT_OAUTH_400_ERRORS.has(oauthError)
  ) {
    return "permanent";
  }
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
    return "transient";
  }
  return "transient";
}

async function readOauthErrorCode(
  response: Response,
): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { error?: unknown } | null;
    if (body && typeof body === "object" && typeof body.error === "string") {
      const code = body.error.trim();
      if (code && /^[a-z0-9_.-]{1,64}$/i.test(code)) {
        return code;
      }
    }
  } catch {
    /* non-JSON or empty error body */
  }
  return undefined;
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await oidcFetch(url, {
        ...init,
        headers: { Accept: "application/json", ...(init?.headers ?? {}) },
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof OidcRemoteError) throw error;
      const aborted =
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError");
      throw new OidcRemoteError(
        aborted ? "OIDC fetch timed out" : "OIDC fetch network error",
        "transient",
      );
    }
    if (!response.ok) {
      const oauthError =
        response.status === 400
          ? await readOauthErrorCode(response)
          : undefined;
      const kind = classifyOidcHttpError(response.status, oauthError);
      throw new OidcRemoteError(`OIDC fetch failed: ${response.status}`, kind, {
        status: response.status,
        ...(oauthError ? { oauthError } : {}),
      });
    }
    try {
      return await response.json();
    } catch {
      throw new OidcRemoteError(
        "OIDC fetch returned invalid JSON",
        "transient",
        {
          status: response.status,
        },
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

async function loadDiscovery(): Promise<OidcDiscovery> {
  const issuer = oidcIssuer();
  if (!issuer) throw new Error("OIDC issuer is not configured");
  const now = Date.now();
  if (discoveryCache && now - discoveryCache.fetchedAt < DISCOVERY_TTL_MS) {
    return discoveryCache.discovery;
  }
  const body = (await fetchJson(
    discoveryUrl(issuer),
  )) as Partial<OidcDiscovery>;
  const discovery = parseDiscoveryDocument(body, issuer);
  discoveryCache = { discovery, fetchedAt: now };
  return discovery;
}

type OidcTokenAuthMode = "client_secret_basic" | "none";

function tokenEndpointAuthMode(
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

async function loadJwks(): Promise<Jwk[]> {
  const now = Date.now();
  if (jwksCache && now - jwksCache.fetchedAt < JWKS_TTL_MS)
    return jwksCache.keys;
  const discovery = await loadDiscovery();
  const body = (await fetchJson(discovery.jwks_uri)) as { keys?: Jwk[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  if (keys.length === 0) throw new Error("OIDC JWKS empty");
  jwksCache = { keys, fetchedAt: now };
  return keys;
}

function decodeJwtPart(part: string): unknown {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

function audMatches(claim: unknown, expected: string): boolean {
  if (typeof claim === "string") return claim === expected;
  if (Array.isArray(claim)) return claim.some((entry) => entry === expected);
  return false;
}

function identityFromPayload(payload: {
  email?: unknown;
  preferred_username?: unknown;
  sub?: unknown;
  groups?: unknown;
}): OidcIdentity | null {
  const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!sub) return null;
  const emailRaw =
    (typeof payload.email === "string" && payload.email.trim()) ||
    (typeof payload.preferred_username === "string" &&
      payload.preferred_username.trim()) ||
    "";
  if (!emailRaw) return null;
  const groups = parseGroupsClaim(payload.groups);
  if (groups === null) return null;
  return {
    email: emailRaw.toLowerCase(),
    sub,
    ...(groups !== undefined ? { groups } : {}),
  };
}

type OidcJwtHeader = { alg?: string; kid?: string };
type OidcJwtPayload = {
  aud?: unknown;
  iss?: string;
  exp?: number;
  iat?: number;
  nbf?: number;
  azp?: string;
  nonce?: string;
  email?: unknown;
  preferred_username?: unknown;
  sub?: unknown;
  groups?: unknown;
};

function parseOidcJwt(token: string): {
  headerB64: string;
  payloadB64: string;
  signatureB64: string;
  header: OidcJwtHeader;
  payload: OidcJwtPayload;
} | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts;
  try {
    return {
      headerB64,
      payloadB64,
      signatureB64,
      header: decodeJwtPart(headerB64) as OidcJwtHeader,
      payload: decodeJwtPart(payloadB64) as OidcJwtPayload,
    };
  } catch {
    return null;
  }
}

function oidcClaimsMatch(
  payload: OidcJwtPayload,
  issuer: string,
  clientId: string,
  expectedNonce?: string,
): boolean {
  if (
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    payload.exp * 1000 <= Date.now()
  ) {
    return false;
  }
  if (
    typeof payload.iat !== "number" ||
    !Number.isFinite(payload.iat) ||
    payload.iat * 1000 > Date.now() + 30_000
  ) {
    return false;
  }
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== "number" ||
      !Number.isFinite(payload.nbf) ||
      payload.nbf * 1000 > Date.now())
  ) {
    return false;
  }
  if (payload.azp !== undefined && payload.azp !== clientId) return false;
  if (
    Array.isArray(payload.aud) &&
    payload.aud.length > 1 &&
    payload.azp !== clientId
  ) {
    return false;
  }
  if (!issuerEquals(payload.iss, issuer)) return false;
  if (!audMatches(payload.aud, clientId)) return false;
  if (expectedNonce && payload.nonce !== expectedNonce) return false;
  return true;
}

async function verifyOidcSignature(
  headerB64: string,
  payloadB64: string,
  signatureB64: string,
  kid: string,
  alg: "RS256" | "ES256",
): Promise<boolean> {
  const keys = await loadJwks();
  const jwk = keys.find((key) => key.kid === kid);
  if (!jwk) return false;
  if (jwk.alg && jwk.alg !== alg) return false;
  if (jwk.use && jwk.use !== "sig") return false;
  if (jwk.key_ops && !jwk.key_ops.includes("verify")) return false;

  const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = Buffer.from(signatureB64, "base64url");

  if (alg === "RS256") {
    if (jwk.kty !== "RSA") return false;
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, data);
  }

  if (jwk.kty !== "EC" || jwk.crv !== "P-256") return false;
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    signature,
    data,
  );
}

type IdTokenVerifyResult =
  { ok: true; identity: OidcIdentity } | { ok: false; transient: boolean };

async function verifyOidcIdTokenInternal(
  token: string,
  expectedNonce?: string,
  options?: { isGroupCheckSkipped?: boolean },
): Promise<IdTokenVerifyResult> {
  const issuer = oidcIssuer();
  const clientId = oidcClientId();
  if (!issuer || !clientId) return { ok: false, transient: false };

  const parsed = parseOidcJwt(token);
  const alg = parsed?.header.alg;
  if (!parsed || (alg !== "RS256" && alg !== "ES256") || !parsed.header.kid) {
    return { ok: false, transient: false };
  }
  if (!oidcClaimsMatch(parsed.payload, issuer, clientId, expectedNonce)) {
    return { ok: false, transient: false };
  }
  const identity = identityFromPayload(parsed.payload);
  if (!identity) return { ok: false, transient: false };
  if (
    !options?.isGroupCheckSkipped &&
    !groupsSatisfyRequirement(identity.groups, oidcRequiredGroups())
  ) {
    return { ok: false, transient: false };
  }

  try {
    const discovery = await loadDiscovery();
    const advertised = discovery.id_token_signing_alg_values_supported;
    if (advertised?.length && !advertised.includes(alg)) {
      return { ok: false, transient: false };
    }
    const ok = await verifyOidcSignature(
      parsed.headerB64,
      parsed.payloadB64,
      parsed.signatureB64,
      parsed.header.kid,
      alg,
    );
    return ok ? { ok: true, identity } : { ok: false, transient: false };
  } catch (error) {
    console.warn(
      "OIDC verification failed",
      error instanceof Error ? error.message : "unknown error",
    );
    return { ok: false, transient: isTransientOidcError(error) };
  }
}

export async function verifyOidcIdToken(
  token: string,
  expectedNonce?: string,
  options?: { isGroupCheckSkipped?: boolean },
): Promise<OidcIdentity | null> {
  const result = await verifyOidcIdTokenInternal(token, expectedNonce, options);
  return result.ok ? result.identity : null;
}

function extractOidcBearer(req: Request): string | null {
  const header = req.headers.get("authorization")?.trim();
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function extractOidcCookie(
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

function pruneMaps(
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

type SessionCheckResult = "active" | "permanent_failure" | "transient_error";

function oidcRevalidationCacheTtlMs(): number {
  const raw = Bun.env.OIDC_REVALIDATION_CACHE_TTL_MS?.trim();
  if (!raw) return DEFAULT_REVALIDATION_CACHE_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_REVALIDATION_CACHE_TTL_MS;
  }
  return Math.min(Math.floor(parsed), SESSION_TTL_CAP_MS);
}

function oidcSessionPruneIntervalMs(): number {
  const raw = Bun.env.OIDC_SESSION_PRUNE_INTERVAL_MS?.trim();
  if (!raw) return DEFAULT_SESSION_PRUNE_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_SESSION_PRUNE_INTERVAL_MS;
  }
  return Math.floor(parsed);
}

function maybePruneOidcSessions(now: number): void {
  if (lastSessionPruneAt === 0) {
    lastSessionPruneAt = now;
    return;
  }
  if (now - lastSessionPruneAt < oidcSessionPruneIntervalMs()) {
    return;
  }
  lastSessionPruneAt = now;
  pruneOidcSessions(now);
}

function cachePositiveRevalidation(
  key: string,
  session: OidcSessionRecord,
  now: number,
): void {
  const ttlMs = oidcRevalidationCacheTtlMs();
  if (ttlMs <= 0) return;
  let expiresAt = Math.min(now + ttlMs, session.expiresAt);
  if (typeof session.accessTokenExpiresAt === "number") {
    expiresAt = Math.min(expiresAt, session.accessTokenExpiresAt);
  }
  if (expiresAt <= now) return;
  if (revalidationCache.has(key)) {
    revalidationCache.delete(key);
  } else {
    pruneMaps(revalidationCache, SESSION_LIMIT, now);
  }
  revalidationCache.set(key, { expiresAt });
}

function evictRevalidationCache(key: string): void {
  revalidationCache.delete(key);
}

function deleteSessionAndEvictCache(token: string): void {
  evictRevalidationCache(hashOidcSessionToken(token));
  deleteOidcSession(token);
}

async function introspectAccessToken(
  endpoint: string,
  clientId: string,
  secret: string,
  accessToken: string,
  expectedSub: string,
): Promise<SessionCheckResult> {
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
    const isActive =
      result.active === true &&
      (result.sub === undefined || result.sub === expectedSub) &&
      (result.client_id === undefined || result.client_id === clientId);
    return isActive ? "active" : "permanent_failure";
  } catch (error) {
    return isPermanentOidcError(error)
      ? "permanent_failure"
      : "transient_error";
  }
}

async function verifyUserinfoSession(
  endpoint: string,
  accessToken: string,
  expectedSub: string,
  requiredGroups: Set<string> | null,
): Promise<SessionCheckResult> {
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
      return "permanent_failure";
    }
    const groups = parseGroupsClaim(info.groups);
    if (groups === null) return "permanent_failure";
    return groupsSatisfyRequirement(groups, requiredGroups)
      ? "active"
      : "permanent_failure";
  } catch (error) {
    // Central revocation / group revalidation via /oauth/userinfo is fail-closed.
    return isPermanentOidcError(error)
      ? "permanent_failure"
      : "transient_error";
  }
}

async function sessionStillActive(
  session: OidcSessionRecord,
): Promise<SessionCheckResult> {
  const requiredGroups = oidcRequiredGroups();
  if (!session.accessToken) {
    // Fail closed when OIDC_REQUIRED_GROUPS is enforced: cannot revalidate
    // central revocation or group membership without an access token.
    return requiredGroups === null ? "active" : "permanent_failure";
  }
  let discovery: OidcDiscovery;
  try {
    discovery = await loadDiscovery();
  } catch (error) {
    return isPermanentOidcError(error)
      ? "permanent_failure"
      : "transient_error";
  }
  const secret = readClientSecret();
  const clientId = oidcClientId();
  if (discovery.introspection_endpoint && secret && clientId) {
    const introspectResult = await introspectAccessToken(
      discovery.introspection_endpoint,
      clientId,
      secret,
      session.accessToken,
      session.identity.sub,
    );
    if (introspectResult !== "active") return introspectResult;
    if (requiredGroups === null) return "active";
    // Introspection alone does not revalidate OIDC_REQUIRED_GROUPS; require
    // userinfo revalidation fail-closed when group enforcement is active.
    if (!discovery.userinfo_endpoint) return "permanent_failure";
    return verifyUserinfoSession(
      discovery.userinfo_endpoint,
      session.accessToken,
      session.identity.sub,
      requiredGroups,
    );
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
  return requiredGroups === null ? "active" : "permanent_failure";
}

type TokenExchangeResult = {
  idToken: string;
  accessToken?: string;
  refreshToken?: string;
  accessTokenExpiresAt?: number;
};

function parseAccessTokenExpiresAt(
  tokenResponse: {
    expires_in?: unknown;
    access_token?: unknown;
  },
  idToken: string | undefined,
  now: number,
): number | undefined {
  if (
    typeof tokenResponse.expires_in === "number" &&
    Number.isFinite(tokenResponse.expires_in) &&
    tokenResponse.expires_in > 0
  ) {
    return now + Math.floor(tokenResponse.expires_in * 1000);
  }
  if (typeof tokenResponse.access_token === "string") {
    const accessExp = idTokenExpSeconds(tokenResponse.access_token);
    if (accessExp !== undefined) return accessExp * 1000;
  }
  if (idToken) {
    const idExp = idTokenExpSeconds(idToken);
    if (idExp !== undefined) return idExp * 1000;
  }
  return undefined;
}

function buildTokenEndpointHeaders(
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

async function performSessionRefresh(
  token: string,
  now: number,
): Promise<OidcSessionRecord | null> {
  const key = hashOidcSessionToken(token);
  evictRevalidationCache(key);

  const clientId = oidcClientId();
  const current = getOidcSession(token, now);
  if (!clientId || !current) {
    return null;
  }
  if (!current.refreshToken) {
    deleteSessionAndEvictCache(token);
    return null;
  }

  let refreshed: Awaited<ReturnType<typeof requestRefreshToken>>;
  try {
    refreshed = await requestRefreshToken(current.refreshToken, clientId, now);
  } catch (error) {
    if (isPermanentOidcError(error)) {
      deleteSessionAndEvictCache(token);
    }
    return null;
  }

  let nextIdentity = current.identity;
  if (refreshed.idToken) {
    const verifiedResult = await verifyOidcIdTokenInternal(
      refreshed.idToken,
      undefined,
      {
        isGroupCheckSkipped: true,
      },
    );
    if (!verifiedResult.ok) {
      if (!verifiedResult.transient) {
        deleteSessionAndEvictCache(token);
      }
      return null;
    }
    if (verifiedResult.identity.sub !== current.identity.sub) {
      deleteSessionAndEvictCache(token);
      return null;
    }
    nextIdentity = {
      ...current.identity,
      email: verifiedResult.identity.email,
      ...(verifiedResult.identity.groups !== undefined
        ? { groups: verifiedResult.identity.groups }
        : {}),
    };
  }

  const nextExpiresAt = Math.max(
    current.expiresAt,
    now + REFRESH_SESSION_TTL_MS,
  );
  const updated = updateOidcSessionTokens(
    token,
    {
      identity: nextIdentity,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken ?? current.refreshToken,
      accessTokenExpiresAt: refreshed.accessTokenExpiresAt,
      expiresAt: nextExpiresAt,
    },
    now,
  );
  if (!updated) return null;

  const activeCheck = await sessionStillActive(updated);
  if (activeCheck === "active") {
    cachePositiveRevalidation(key, updated, now);
    return updated;
  }
  if (activeCheck === "permanent_failure") {
    deleteSessionAndEvictCache(token);
  }
  return null;
}

function refreshSessionSingleFlight(
  token: string,
  now: number,
): Promise<OidcSessionRecord | null> {
  const key = hashOidcSessionToken(token);
  const existing = inFlightRefreshes.get(key);
  if (existing) return existing;

  const task = performSessionRefresh(token, now)
    .catch((error) => {
      if (isPermanentOidcError(error)) {
        deleteSessionAndEvictCache(token);
      } else {
        evictRevalidationCache(key);
      }
      return null;
    })
    .finally(() => {
      inFlightRefreshes.delete(key);
    });
  inFlightRefreshes.set(key, task);
  return task;
}

async function lookupSession(
  token: string,
  now = Date.now(),
): Promise<OidcIdentity | null> {
  const key = hashOidcSessionToken(token);
  const inFlight = inFlightRefreshes.get(key);
  if (inFlight) {
    const refreshed = await inFlight;
    return refreshed && refreshed.expiresAt > now ? refreshed.identity : null;
  }

  maybePruneOidcSessions(now);
  const session = getOidcSession(token, now);
  if (!session || session.expiresAt <= now) {
    evictRevalidationCache(key);
    if (session) deleteOidcSession(token);
    return null;
  }

  const accessExpiring =
    typeof session.accessTokenExpiresAt === "number" &&
    session.accessTokenExpiresAt <= now + ACCESS_TOKEN_REFRESH_SKEW_MS;
  if (accessExpiring && session.refreshToken) {
    evictRevalidationCache(key);
    const refreshed = await refreshSessionSingleFlight(token, now);
    return refreshed?.identity ?? null;
  }

  const cached = revalidationCache.get(key);
  if (cached) {
    if (cached.expiresAt > now) {
      return session.identity;
    }
    revalidationCache.delete(key);
  }

  const activeCheck = await sessionStillActive(session);
  if (activeCheck === "active") {
    cachePositiveRevalidation(key, session, now);
    return session.identity;
  }
  if (activeCheck === "transient_error") {
    return null;
  }

  evictRevalidationCache(key);
  if (session.refreshToken) {
    const refreshed = await refreshSessionSingleFlight(token, now);
    return refreshed?.identity ?? null;
  }

  deleteSessionAndEvictCache(token);
  return null;
}

export async function verifyOidcRequest(
  req: Request,
): Promise<OidcIdentity | null> {
  if (verifyOverrideForTests) return verifyOverrideForTests(req);
  if (!oidcConfigured() || !isOidcTrustedHost(requestHostname(req))) {
    return null;
  }

  const cookie = extractOidcCookie(req);
  if (cookie) {
    const identity = await lookupSession(cookie);
    if (identity) return identity;
  }

  const bearer = extractOidcBearer(req);
  if (bearer?.startsWith("ocx_oidc_")) return lookupSession(bearer);
  if (bearer?.includes(".")) return verifyOidcIdToken(bearer);
  return null;
}

function securityHeaders(): Record<string, string> {
  return {
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "Cache-Control": "no-store",
  };
}

function textResponse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      ...securityHeaders(),
    },
  });
}

function redirectResponse(
  location: string,
  cookies?: string | string[],
): Response {
  const headers = new Headers({ Location: location, ...securityHeaders() });
  if (typeof cookies === "string") headers.append("Set-Cookie", cookies);
  else if (cookies) {
    for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  }
  return new Response(null, { status: 302, headers });
}

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function sessionCookie(
  req: Request,
  token: string,
  maxAge: number,
  name = OIDC_COOKIE,
): string {
  const secure =
    oidcRedirectUri()?.startsWith("https:") || requestIsHttps(req)
      ? "; Secure"
      : "";
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function clearCookies(req: Request): string[] {
  return [
    sessionCookie(req, "", 0, OIDC_COOKIE),
    sessionCookie(req, "", 0, FLOW_COOKIE),
  ];
}

function requestHostMatchesRedirect(req: Request, redirect: string): boolean {
  const requestHost = req.headers.get("host")?.toLowerCase();
  if (!requestHost) return false;
  const redirectUrl = new URL(redirect);
  if (requestHost === redirectUrl.host.toLowerCase()) return true;
  try {
    const parsed = new URL(`http://${requestHost}`);
    if (parsed.hostname.toLowerCase() !== redirectUrl.hostname.toLowerCase()) {
      return false;
    }
    const requestPort = parsed.port || (requestIsHttps(req) ? "443" : "80");
    const redirectPort =
      redirectUrl.port || (redirectUrl.protocol === "https:" ? "443" : "80");
    return requestPort === redirectPort;
  } catch {
    return false;
  }
}

function hostAllowedForFlow(req: Request): boolean {
  const hostname = requestHostname(req);
  if (!hostname || !isOidcTrustedHost(hostname)) return false;
  const redirect = oidcRedirectUri();
  if (!redirect) return false;
  if (requestHostMatchesRedirect(req, redirect)) return true;
  // Loopback canaries bind a random port while redirect stays on :10100.
  return (
    isLoopbackHostname(hostname) &&
    isLoopbackHostname(new URL(redirect).hostname)
  );
}

function returnToHasUnsafeChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (value[i] === "\\" || code < 32 || code === 127) return true;
  }
  return false;
}

export function safeOidcReturnTo(value: string | null | undefined): string {
  const requested = value || "/";
  if (
    requested.startsWith("/") &&
    !requested.startsWith("//") &&
    !returnToHasUnsafeChars(requested)
  ) {
    return requested;
  }
  return "/";
}

export function oidcShouldChallengeDashboard(req: Request): boolean {
  if (!oidcCodeFlowConfigured()) return false;
  const hostname = requestHostname(req);
  return (
    !!hostname && isOidcTrustedHost(hostname) && !isLoopbackHostname(hostname)
  );
}

export function oidcDashboardChallengeResponse(req: Request): Response {
  let path = "/";
  try {
    const url = new URL(req.url);
    path = `${url.pathname}${url.search}`;
  } catch {
    /* default */
  }
  return redirectResponse(
    `/oauth/login?return_to=${encodeURIComponent(safeOidcReturnTo(path))}`,
  );
}

function requireOidcCodeFlow(
  req: Request,
  unavailableMessage: string,
): Response | null {
  if (!oidcConfigured()) return textResponse(404, "OIDC is not configured");
  if (!oidcCodeFlowConfigured()) {
    return textResponse(503, "OIDC authorization-code flow is not configured");
  }
  if (!hostAllowedForFlow(req)) {
    return textResponse(403, unavailableMessage);
  }
  return null;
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
    return textResponse(503, "OIDC authorization-code flow is not configured");
  }
  if (Bun.env.OIDC_RESOURCE?.trim() && !oidcResource()) {
    return textResponse(503, "OIDC resource indicator is invalid");
  }

  try {
    const discovery = await loadDiscovery();
    if (!tokenEndpointAuthMode(discovery)) {
      return textResponse(
        503,
        "OIDC token endpoint authentication is not supported",
      );
    }
    pruneMaps(pendingFlows, PENDING_LIMIT);
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const browserBinding = randomBytes(32).toString("base64url");
    const requestedReturn = new URL(req.url).searchParams.get("return_to");
    const returnTo = safeOidcReturnTo(requestedReturn);
    pendingFlows.set(state, {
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
    console.warn(
      "OIDC authorize start failed",
      error instanceof Error ? error.message : "unknown error",
    );
    return textResponse(502, "OIDC discovery failed");
  }
}

function mintSession(
  identity: OidcIdentity,
  tokens: {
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
  lastSessionPruneAt = now;
  return { token, maxAge: Math.max(1, Math.floor(ttl / 1000)) };
}

function idTokenExpSeconds(token: string): number | undefined {
  try {
    const payload = decodeJwtPart(token.split(".")[1] ?? "") as {
      exp?: number;
    };
    return typeof payload.exp === "number" ? payload.exp : undefined;
  } catch {
    return undefined;
  }
}

function readCallbackQuery(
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
      response: textResponse(400, "OIDC callback URL is invalid"),
    };
  }
  const iss = url.searchParams.get("iss")?.trim();
  if ((iss !== undefined || requireIss) && !issuerEquals(iss, expectedIssuer)) {
    return {
      ok: false,
      response: textResponse(400, "OIDC callback issuer mismatch"),
    };
  }
  if (url.searchParams.get("error")) {
    return {
      ok: false,
      response: textResponse(400, "OIDC authorization was denied"),
    };
  }
  const code = url.searchParams.get("code")?.trim();
  const state = url.searchParams.get("state")?.trim();
  if (!code || !state) {
    return {
      ok: false,
      response: textResponse(400, "OIDC callback is missing code or state"),
    };
  }
  return { ok: true, code, state };
}

function consumePendingFlow(
  req: Request,
  state: string,
): PendingFlow | Response {
  pruneMaps(pendingFlows, PENDING_LIMIT);
  const pending = pendingFlows.get(state);
  if (
    !pending ||
    extractOidcCookie(req, FLOW_COOKIE) !== pending.browserBinding
  ) {
    return textResponse(400, "OIDC callback state is invalid");
  }
  pendingFlows.delete(state);
  return pending;
}

async function exchangeAuthorizationCode(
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

function callbackSessionRedirect(
  req: Request,
  pending: PendingFlow,
  identity: OidcIdentity,
  tokens: TokenExchangeResult,
): Response {
  const session = mintSession(
    identity,
    {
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

function clearFlowTextResponse(
  req: Request,
  status: number,
  message: string,
): Response {
  const headers = new Headers({
    "Content-Type": "text/plain; charset=utf-8",
    ...securityHeaders(),
  });
  headers.append("Set-Cookie", sessionCookie(req, "", 0, FLOW_COOKIE));
  return new Response(message, { status, headers });
}

async function resolveCallbackGroups(
  identity: OidcIdentity,
  accessToken: string | undefined,
  discovery: OidcDiscovery,
): Promise<string[] | undefined> {
  if (identity.groups !== undefined) return identity.groups;
  if (!accessToken || !discovery.userinfo_endpoint) return undefined;
  const info = (await fetchJson(discovery.userinfo_endpoint, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })) as { sub?: unknown; groups?: unknown; error?: unknown };
  if (
    !info ||
    typeof info !== "object" ||
    Array.isArray(info) ||
    "error" in info ||
    info.sub !== identity.sub
  ) {
    return undefined;
  }
  const parsed = parseGroupsClaim(info.groups);
  return parsed ?? undefined;
}

export async function handleOidcCallback(req: Request): Promise<Response> {
  const gated = requireOidcCodeFlow(
    req,
    "OIDC callback is not available on this host",
  );
  if (gated) return gated;

  const issuer = oidcIssuer();
  if (!issuer) return textResponse(503, "OIDC issuer is not configured");

  let discovery: OidcDiscovery;
  try {
    discovery = await loadDiscovery();
  } catch {
    return textResponse(503, "OIDC discovery unavailable");
  }
  const requireIss =
    discovery.authorization_response_iss_parameter_supported === true;

  const query = readCallbackQuery(req, issuer, requireIss);
  if (!query.ok) return query.response;

  const pending = consumePendingFlow(req, query.state);
  if (pending instanceof Response) return pending;

  const clientId = oidcClientId();
  if (!clientId) {
    return clearFlowTextResponse(req, 503, "OIDC client id is not configured");
  }

  try {
    const tokens = await exchangeAuthorizationCode(
      pending,
      query.code,
      clientId,
    );
    const identity = await verifyOidcIdToken(tokens.idToken, pending.nonce, {
      isGroupCheckSkipped: true,
    });
    if (!identity) {
      return clearFlowTextResponse(req, 401, "OIDC identity token is invalid");
    }
    const requiredGroups = oidcRequiredGroups();
    if (requiredGroups) {
      const groups = await resolveCallbackGroups(
        identity,
        tokens.accessToken,
        discovery,
      );
      if (!groupsSatisfyRequirement(groups, requiredGroups)) {
        return clearFlowTextResponse(
          req,
          403,
          "OIDC group membership required",
        );
      }
      if (groups !== undefined) identity.groups = groups;
    }
    return callbackSessionRedirect(req, pending, identity, tokens);
  } catch (error) {
    console.warn(
      "OIDC callback failed",
      error instanceof Error ? error.message : "unknown error",
    );
    return clearFlowTextResponse(req, 502, "OIDC token exchange failed");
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
  return new Response(
    JSON.stringify({
      client_id: clientId,
      client_name: "OpenCodex",
      client_uri: `${origin}/`,
      redirect_uris: [redirectUri],
      post_logout_redirect_uris: [`${origin}/`],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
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
    return textResponse(403, "OIDC logout is not available on this host");
  }
  const cookie = extractOidcCookie(req);
  if (cookie) deleteSessionAndEvictCache(cookie);
  const bearer = extractOidcBearer(req);
  if (bearer?.startsWith("ocx_oidc_")) deleteSessionAndEvictCache(bearer);

  let location = "/";
  const redirect = oidcRedirectUri();
  if (redirect) {
    try {
      location = new URL("/", redirect).toString();
    } catch {
      location = "/";
    }
  }

  if (oidcConfigured()) {
    try {
      const discovery = await loadDiscovery();
      const clientId = oidcClientId();
      if (discovery.end_session_endpoint && clientId) {
        const endSession = new URL(discovery.end_session_endpoint);
        endSession.searchParams.set("client_id", clientId);
        endSession.searchParams.set("post_logout_redirect_uri", location);
        return redirectResponse(endSession.toString(), clearCookies(req));
      }
    } catch {
      /* local cookie clear is enough */
    }
  }
  return redirectResponse(location, clearCookies(req));
}
