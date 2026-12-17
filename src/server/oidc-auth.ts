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
  putOidcSession,
  recordOidcSessionTransientError,
  setOidcPruneIntervalForTests,
  setOidcSessionDeleteListener,
  touchOidcSessionVerified,
  updateOidcSessionTokens,
  type StoredOidcSession,
} from "./oidc-session-store";
import {
  oidcAllowedGroups,
  readOidcRolePolicy,
  resolveOidcRoleFromGroups,
  type ManagementRole,
  type OidcRolePolicy,
} from "./management-rbac";

export type OidcIdentity = {
  email: string;
  sub: string;
  groups?: string[];
  role?: ManagementRole;
};

export type OidcVerificationResult =
  | { status: "authenticated"; identity: OidcIdentity; role: ManagementRole }
  | { status: "forbidden"; reason: string }
  | { status: "unauthenticated" }
  | { status: "upstream_unavailable"; retryAfterSeconds: number };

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
  exchangeStarted?: boolean;
  tokens?: TokenExchangeResult;
  completionStarted?: boolean;
};

type OidcSessionRecord = StoredOidcSession;

type SessionValidationCacheEntry = {
  identity: OidcIdentity;
  validUntil: number;
};

const JWKS_TTL_MS = 60 * 60_000;
const DISCOVERY_TTL_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 3_000;
const PENDING_TTL_MS = 10 * 60_000;
const PENDING_LIMIT = 64;
const SESSION_LIMIT = 128;
const SESSION_TTL_CAP_MS = 60 * 60_000;
const REFRESH_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const ACCESS_TOKEN_REFRESH_SKEW_MS = 30_000;
const DEFAULT_SESSION_REVALIDATE_TTL_MS = 15_000;
const MAX_SESSION_REVALIDATE_TTL_MS = 5 * 60_000;
const DEFAULT_RETRY_AFTER_SECONDS = 5;
const MAX_RETRY_AFTER_SECONDS = 300;
const SECRET_FILE_MAX_BYTES = 4_096;
const OIDC_COOKIE = "ocx_oidc";
const FLOW_COOKIE = "ocx_oidc_flow";
const OIDC_SCOPES = "openid profile email";

type SessionActiveCheckResult =
  | { status: "active"; groups?: string[]; role?: ManagementRole }
  | { status: "forbidden"; reason: string }
  | { status: "revoked" }
  | { status: "transient_error"; retryAfterSeconds?: number };

type RefreshResult =
  | { status: "refreshed"; session: OidcSessionRecord; role: ManagementRole }
  | { status: "forbidden"; reason: string }
  | { status: "revoked" }
  | { status: "transient_error"; retryAfterSeconds?: number };

let jwksCache: JwksCache | null = null;
let discoveryCache: DiscoveryCache | null = null;
const pendingFlows = new Map<string, PendingFlow>();
const inFlightRefreshes = new Map<string, Promise<RefreshResult>>();
const sessionValidationCache = new Map<string, SessionValidationCacheEntry>();
const inFlightValidations = new Map<
  string,
  Promise<SessionActiveCheckResult>
>();

function evictSessionValidation(key: string): void {
  sessionValidationCache.delete(key);
  inFlightValidations.delete(key);
}

setOidcSessionDeleteListener(evictSessionValidation);

type FetchFn = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;
let fetchOverrideForTests: FetchFn | null = null;
let fetchTimeoutOverrideForTests: number | null = null;
let nowOverrideForTests: (() => number) | null = null;

type VerifyFn = (req: Request) => Promise<OidcIdentity | null>;
let verifyOverrideForTests: VerifyFn | null = null;

function currentNow(): number {
  return nowOverrideForTests ? nowOverrideForTests() : Date.now();
}

export function resetOidcStateForTests(): void {
  jwksCache = null;
  discoveryCache = null;
  pendingFlows.clear();
  inFlightRefreshes.clear();
  sessionValidationCache.clear();
  inFlightValidations.clear();
  setOidcSessionDeleteListener(evictSessionValidation);
  setOidcPruneIntervalForTests(null);
  clearOidcSessionStore();
  fetchOverrideForTests = null;
  fetchTimeoutOverrideForTests = null;
  nowOverrideForTests = null;
  verifyOverrideForTests = null;
}

/** Test-only: simulate a proxy restart by dropping in-memory caches and closing SQLite without deleting persisted rows. */
export function resetOidcMemoryCachesForTests(): void {
  jwksCache = null;
  discoveryCache = null;
  pendingFlows.clear();
  inFlightRefreshes.clear();
  sessionValidationCache.clear();
  inFlightValidations.clear();
  closeOidcSessionStore();
}

export function setOidcFetchForTests(fn: FetchFn | null): void {
  fetchOverrideForTests = fn;
}

export function setOidcFetchTimeoutForTests(ms: number | null): void {
  fetchTimeoutOverrideForTests =
    typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function setOidcNowForTests(fn: (() => number) | null): void {
  nowOverrideForTests = fn;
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

export function oidcSessionRevalidateTtlMs(): number {
  const raw =
    Bun.env.OIDC_SESSION_REVALIDATE_TTL_MS?.trim() ||
    Bun.env.OIDC_REVALIDATION_TTL_MS?.trim();
  if (!raw) return DEFAULT_SESSION_REVALIDATE_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.min(MAX_SESSION_REVALIDATE_TTL_MS, Math.floor(parsed));
}

export function oidcCodeFlowConfigured(): boolean {
  return oidcConfigured() && !!oidcRedirectUri();
}

export function oidcRequiredGroups(): Set<string> {
  return oidcAllowedGroups();
}

function groupsSatisfyRequirement(
  groups: readonly string[] | undefined,
  required: Set<string> | null,
): boolean {
  if (!required || required.size === 0 || !groups?.length) return false;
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

function parseGroupsFromPayload(payload: {
  groups?: unknown;
  cg_groups?: unknown;
}): string[] | undefined | null {
  const standard = parseGroupsClaim(payload.groups);
  if (standard === null) return null;
  const cgGroups = parseGroupsClaim(payload.cg_groups);
  if (cgGroups === null) return null;
  if (standard === undefined && cgGroups === undefined) return undefined;
  return [...new Set([...(standard ?? []), ...(cgGroups ?? [])])];
}

function normalizeResourceUrl(value: string): string {
  const trimmed = value.trim();
  try {
    return new URL(trimmed).toString();
  } catch {
    return trimmed;
  }
}

function resourceClaimMatches(
  claim: unknown,
  expectedResource: string,
): boolean {
  const expected = normalizeResourceUrl(expectedResource);
  if (typeof claim === "string") {
    return normalizeResourceUrl(claim) === expected;
  }
  if (Array.isArray(claim)) {
    return claim.some(
      (entry) =>
        typeof entry === "string" && normalizeResourceUrl(entry) === expected,
    );
  }
  return false;
}

function explicitOidcExpectedPlane(): string | null {
  const raw = Bun.env.OIDC_EXPECTED_PLANE?.trim();
  return raw || null;
}

function cgPlaneValid(cgPlane: unknown): boolean {
  const explicit = explicitOidcExpectedPlane();
  if (cgPlane === undefined) return explicit === null;
  if (typeof cgPlane !== "string") return false;
  return cgPlane.trim() === (explicit ?? "internal");
}

function jwtResourceValid(
  payload: OidcJwtPayload,
  expectedResource: string | null,
  clientId: string,
): boolean {
  if (!cgPlaneValid(payload.cg_plane)) return false;
  if (!expectedResource) return true;
  if (
    payload.resource !== undefined &&
    !resourceClaimMatches(payload.resource, expectedResource)
  ) {
    return false;
  }
  if (Array.isArray(payload.aud)) {
    const hasExtraAud = payload.aud.some((entry) => entry !== clientId);
    if (hasExtraAud && !resourceClaimMatches(payload.aud, expectedResource)) {
      return false;
    }
  }
  return true;
}

type LocalAccessTokenResourceCheck =
  "verified" | "mismatch" | "needs_introspection";

function checkAccessTokenResourceLocally(
  accessToken: string,
  expectedResource: string | null,
): LocalAccessTokenResourceCheck {
  if (!expectedResource) return "verified";
  const parsed = parseOidcJwt(accessToken);
  if (!parsed) return "needs_introspection";
  if (!cgPlaneValid(parsed.payload.cg_plane)) return "mismatch";
  if (parsed.payload.resource !== undefined) {
    return resourceClaimMatches(parsed.payload.resource, expectedResource)
      ? "verified"
      : "mismatch";
  }
  if (parsed.payload.aud !== undefined) {
    return resourceClaimMatches(parsed.payload.aud, expectedResource)
      ? "verified"
      : "mismatch";
  }
  return "needs_introspection";
}

/**
 * Validates RFC 7662 / RFC 8707 resource binding on an introspection response
 * when `OIDC_RESOURCE` is configured:
 * - If `resource` is present, it must match `expectedResource` (allowing `aud`
 *   to carry `client_id` or additional audiences).
 * - Otherwise, `aud` must be present and match `expectedResource`.
 * - If neither `resource` nor `aud` is present, fail closed (`false`) because
 *   resource binding cannot be confirmed.
 */
function introspectionResourceValid(
  result: { aud?: unknown; resource?: unknown },
  expectedResource: string | null,
): boolean {
  if (!expectedResource) return true;
  if (result.resource !== undefined) {
    return resourceClaimMatches(result.resource, expectedResource);
  }
  if (result.aud !== undefined) {
    return resourceClaimMatches(result.aud, expectedResource);
  }
  return false;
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

type OidcRemoteErrorKind = "transient" | "permanent";

class OidcRemoteError extends Error {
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

function isTransientOidcError(error: unknown): error is OidcRemoteError {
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

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const controller = new AbortController();
  const timeoutMs = fetchTimeoutOverrideForTests ?? FETCH_TIMEOUT_MS;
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

function identityFromPayload(
  payload: {
    email?: unknown;
    preferred_username?: unknown;
    sub?: unknown;
    groups?: unknown;
    cg_groups?: unknown;
  },
  options?: { fallbackEmail?: string },
): OidcIdentity | null {
  const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!sub) return null;
  const payloadEmail =
    typeof payload.email === "string" ? payload.email.trim() : "";
  const preferredUsername =
    typeof payload.preferred_username === "string"
      ? payload.preferred_username.trim()
      : "";
  const fallbackEmail = options?.fallbackEmail?.trim() ?? "";
  const emailRaw = payloadEmail || fallbackEmail || preferredUsername;
  if (!emailRaw) return null;
  const groups = parseGroupsFromPayload(payload);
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
  resource?: unknown;
  cg_plane?: unknown;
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
  cg_groups?: unknown;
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
  if (!jwtResourceValid(payload, oidcResource(), clientId)) return false;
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

type OidcIdTokenVerificationOptions = {
  isGroupCheckSkipped?: boolean;
  fallbackEmail?: string;
};

async function verifyOidcIdTokenDetailed(
  token: string,
  expectedNonce?: string,
  options?: OidcIdTokenVerificationOptions,
): Promise<OidcVerificationResult> {
  const issuer = oidcIssuer();
  const clientId = oidcClientId();
  if (!issuer || !clientId) return { status: "unauthenticated" };

  const parsed = parseOidcJwt(token);
  const alg = parsed?.header.alg;
  if (!parsed || (alg !== "RS256" && alg !== "ES256") || !parsed.header.kid) {
    return { status: "unauthenticated" };
  }
  if (!oidcClaimsMatch(parsed.payload, issuer, clientId, expectedNonce)) {
    return { status: "unauthenticated" };
  }
  const identity = identityFromPayload(parsed.payload, {
    fallbackEmail: options?.fallbackEmail,
  });
  if (!identity) return { status: "unauthenticated" };

  try {
    const discovery = await loadDiscovery();
    const advertised = discovery.id_token_signing_alg_values_supported;
    if (advertised?.length && !advertised.includes(alg)) {
      return { status: "unauthenticated" };
    }
    const ok = await verifyOidcSignature(
      parsed.headerB64,
      parsed.payloadB64,
      parsed.signatureB64,
      parsed.header.kid,
      alg,
    );
    if (!ok) return { status: "unauthenticated" };
    if (options?.isGroupCheckSkipped) {
      const resolved = resolveOidcRoleFromGroups(identity.groups);
      return {
        status: "authenticated",
        identity: resolved ? { ...identity, role: resolved } : identity,
        role: resolved ?? "viewer",
      };
    }
    const policy = readOidcRolePolicy();
    if (!policy.isConfigured) {
      return {
        status: "forbidden",
        reason: "OIDC authorization policy is not configured",
      };
    }
    const role = resolveOidcRoleFromGroups(identity.groups, policy);
    if (
      !role ||
      !groupsSatisfyRequirement(identity.groups, oidcAllowedGroups(policy))
    ) {
      return { status: "forbidden", reason: "OIDC group membership required" };
    }
    return {
      status: "authenticated",
      identity: { ...identity, role },
      role,
    };
  } catch (error) {
    console.warn(
      "OIDC verification failed",
      error instanceof Error ? error.message : "unknown error",
    );
    if (isTransientOidcError(error)) {
      return {
        status: "upstream_unavailable",
        retryAfterSeconds:
          error.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS,
      };
    }
    return { status: "unauthenticated" };
  }
}

export async function verifyOidcIdToken(
  token: string,
  expectedNonce?: string,
  options?: { isGroupCheckSkipped?: boolean },
): Promise<OidcIdentity | null> {
  const result = await verifyOidcIdTokenDetailed(token, expectedNonce, options);
  return result.status === "authenticated" ? result.identity : null;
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

async function introspectAccessToken(params: {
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
      // Client authentication/configuration failure is an upstream problem and
      // must not be treated as proof that every user session was revoked.
      return { status: "transient_error" };
    }
    return { status: "revoked" };
  }
}

async function verifyUserinfoSession(params: {
  endpoint: string;
  accessToken: string;
  expectedSub: string;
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
      error?: unknown;
    };
    if (
      !info ||
      typeof info !== "object" ||
      Array.isArray(info) ||
      "error" in info ||
      info.sub !== params.expectedSub ||
      !cgPlaneValid(info.cg_plane)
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

async function sessionStillActive(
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
    // Fail closed: cannot revalidate revocation or group/role membership
    // without an access token.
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
    // Introspection alone does not revalidate group membership or role demotions;
    // require userinfo revalidation fail-closed alongside introspection.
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
        policy,
      }),
    ]);
    return combineParallelActiveChecks(introspect, userinfo);
  }
  if (discovery.userinfo_endpoint) {
    if (localResourceCheck === "needs_introspection") {
      // Fail closed: opaque access tokens (or JWTs without resource/aud claims)
      // cannot confirm OIDC_RESOURCE binding without introspection.
      return { status: "revoked" };
    }
    return verifyUserinfoSession({
      endpoint: discovery.userinfo_endpoint,
      accessToken: session.accessToken,
      expectedSub: session.identity.sub,
      policy,
    });
  }
  // Fail closed when neither introspection nor userinfo endpoint is advertised.
  return { status: "revoked" };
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

function cacheSessionValidation(
  key: string,
  session: OidcSessionRecord,
  verifiedAt: number,
): void {
  const ttlMs = oidcSessionRevalidateTtlMs();
  if (ttlMs <= 0) return;
  const now = currentNow();
  const validUntil = computeRevalidationExpiry(session, verifiedAt, ttlMs);
  if (validUntil <= now) return;

  sessionValidationCache.delete(key);
  if (sessionValidationCache.size >= SESSION_LIMIT) {
    for (const [entryKey, entry] of sessionValidationCache) {
      if (entry.validUntil <= now) sessionValidationCache.delete(entryKey);
    }
    if (sessionValidationCache.size >= SESSION_LIMIT) {
      const oldest = sessionValidationCache.keys().next().value;
      if (oldest !== undefined) sessionValidationCache.delete(oldest);
    }
  }
  sessionValidationCache.set(key, {
    identity: session.identity,
    validUntil,
  });
}

function hasFreshRevalidation(
  key: string,
  session: OidcSessionRecord,
  now: number,
): boolean {
  const ttlMs = oidcSessionRevalidateTtlMs();
  if (ttlMs <= 0) return false;
  const cached = sessionValidationCache.get(key);
  if (cached) {
    if (cached.validUntil > now) return true;
    sessionValidationCache.delete(key);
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

function sameSessionValidationState(
  left: OidcSessionRecord,
  right: OidcSessionRecord,
): boolean {
  return (
    left.accessToken === right.accessToken &&
    left.refreshToken === right.refreshToken &&
    left.accessTokenExpiresAt === right.accessTokenExpiresAt &&
    left.expiresAt === right.expiresAt &&
    JSON.stringify(left.identity) === JSON.stringify(right.identity)
  );
}

function validateSessionSingleFlight(
  key: string,
  token: string,
  session: OidcSessionRecord,
  now: number,
): Promise<SessionActiveCheckResult> {
  const existing = inFlightValidations.get(key);
  if (existing) return existing;

  const task = sessionStillActive(session)
    .then((result): SessionActiveCheckResult => {
      const stillCurrent = inFlightValidations.get(key) === task;
      if (result.status === "active") {
        const current = getOidcSession(token, currentNow());
        if (!current) {
          sessionValidationCache.delete(key);
          return { status: "revoked" };
        }
        if (!sameSessionValidationState(current, session)) {
          sessionValidationCache.delete(key);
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
      sessionValidationCache.delete(key);
      if (result.status === "transient_error" && stillCurrent) {
        recordOidcSessionTransientError(token, now);
      }
      return result;
    })
    .catch((error): SessionActiveCheckResult => {
      sessionValidationCache.delete(key);
      if (isTransientOidcError(error)) {
        if (inFlightValidations.get(key) === task) {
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
      if (inFlightValidations.get(key) === task) {
        inFlightValidations.delete(key);
      }
    });
  inFlightValidations.set(key, task);
  return task;
}

function refreshSessionSingleFlight(
  token: string,
  now: number,
): Promise<RefreshResult> {
  const key = hashOidcSessionToken(token);
  evictSessionValidation(key);
  const existing = inFlightRefreshes.get(key);
  if (existing) return existing;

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
      inFlightRefreshes.delete(key);
    });
  inFlightRefreshes.set(key, task);
  return task;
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
  const inFlight = inFlightRefreshes.get(key);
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
  if (verifyOverrideForTests) {
    const identity = await verifyOverrideForTests(req);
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

function securityHeaders(): Record<string, string> {
  return {
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "Cache-Control": "no-store",
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function wantsHtmlResponse(req: Request): boolean {
  const accept = req.headers.get("accept")?.toLowerCase() ?? "";
  return accept.includes("text/html");
}

function defaultOidcErrorTitle(status: number): string {
  if (status === 403) return "Access denied";
  if (status >= 500) return "Sign-in temporarily unavailable";
  return "Sign-in could not be completed";
}

function renderOidcErrorHtml(
  status: number,
  title: string,
  message: string,
): string {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const safeStatus = escapeHtml(String(status));
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${safeTitle} — opencodex</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 24px;
    background: light-dark(#faf9f5, #141413);
    color: light-dark(#1b1c1a, #f2f1ed);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    line-height: 1.5;
  }
  .card {
    width: 100%;
    max-width: 440px;
    background: light-dark(#ffffff, #1e1f1d);
    border: 1px solid light-dark(#c4c7c7, #363836);
    border-radius: 12px;
    padding: 24px;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.08);
  }
  .eyebrow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 12px;
    font-size: 12px;
    font-weight: 600;
    color: light-dark(#5f5e5e, #a8a8a4);
  }
  .status {
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid light-dark(#c4c7c7, #363836);
    font-variant-numeric: tabular-nums;
  }
  h1 {
    margin: 0 0 8px;
    font-size: 20px;
    line-height: 1.3;
    font-weight: 600;
  }
  p {
    margin: 0 0 20px;
    font-size: 14px;
    color: light-dark(#444748, #c4c7c7);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
  }
  a {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 9px 16px;
    border-radius: 8px;
    font-size: 14px;
    font-weight: 500;
    text-decoration: none;
  }
  .primary {
    background: light-dark(#000000, #f2f1ed);
    color: light-dark(#ffffff, #141413);
  }
  .secondary {
    border: 1px solid light-dark(#c4c7c7, #363836);
    color: light-dark(#1b1c1a, #f2f1ed);
  }
</style>
</head>
<body>
  <main class="card" role="main">
    <div class="eyebrow">
      <span>opencodex</span>
      <span class="status">HTTP ${safeStatus}</span>
    </div>
    <h1>${safeTitle}</h1>
    <p>${safeMessage}</p>
    <div class="actions">
      <a class="primary" href="/oauth/login">Sign in again</a>
      <a class="secondary" href="/">Back to dashboard</a>
    </div>
  </main>
</body>
</html>`;
}

function oidcErrorResponse(
  req: Request,
  status: number,
  message: string,
  options?: {
    isClearFlowCookie?: boolean;
    title?: string;
    retryAfterSeconds?: number;
  },
): Response {
  const isHtml = wantsHtmlResponse(req);
  const headers = new Headers({
    "Content-Type": isHtml
      ? "text/html; charset=utf-8"
      : "text/plain; charset=utf-8",
    ...securityHeaders(),
    ...(isHtml
      ? {
          "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          "X-Content-Type-Options": "nosniff",
        }
      : {}),
  });
  if (options?.isClearFlowCookie) {
    headers.append("Set-Cookie", sessionCookie(req, "", 0, FLOW_COOKIE));
  }
  if (options?.retryAfterSeconds !== undefined) {
    headers.set("Retry-After", String(options.retryAfterSeconds));
  }
  const body = isHtml
    ? renderOidcErrorHtml(
        status,
        options?.title ?? defaultOidcErrorTitle(status),
        message,
      )
    : message;
  return new Response(body, { status, headers });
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
  if (!oidcConfigured()) {
    return oidcErrorResponse(req, 404, "OIDC is not configured");
  }
  if (!oidcCodeFlowConfigured()) {
    return oidcErrorResponse(
      req,
      503,
      "OIDC authorization-code flow is not configured",
    );
  }
  if (!hostAllowedForFlow(req)) {
    return oidcErrorResponse(req, 403, unavailableMessage);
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
    return oidcErrorResponse(req, 502, "OIDC discovery failed");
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

function readPendingFlow(req: Request, state: string): PendingFlow | Response {
  pruneMaps(pendingFlows, PENDING_LIMIT);
  const pending = pendingFlows.get(state);
  if (
    !pending ||
    extractOidcCookie(req, FLOW_COOKIE) !== pending.browserBinding
  ) {
    return oidcErrorResponse(req, 400, "OIDC callback state is invalid");
  }
  return pending;
}

function consumePendingFlow(state: string): void {
  pendingFlows.delete(state);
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

function clearFlowErrorResponse(
  req: Request,
  status: number,
  message: string,
  retryAfterSeconds?: number,
): Response {
  return oidcErrorResponse(req, status, message, {
    isClearFlowCookie: true,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  });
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
  })) as {
    sub?: unknown;
    groups?: unknown;
    cg_groups?: unknown;
    cg_plane?: unknown;
    error?: unknown;
  };
  if (
    !info ||
    typeof info !== "object" ||
    Array.isArray(info) ||
    "error" in info ||
    info.sub !== identity.sub ||
    !cgPlaneValid(info.cg_plane)
  ) {
    return undefined;
  }
  const parsed = parseGroupsFromPayload(info);
  return parsed ?? undefined;
}

async function verifyCallbackAccessTokenResource(params: {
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
    // Fail closed: opaque access tokens (or JWTs without resource/aud claims)
    // cannot confirm OIDC_RESOURCE binding when introspection is unavailable.
    return { status: "revoked" };
  }
  return { status: "active" };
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
    const policy = readOidcRolePolicy();
    if (!policy.isConfigured) {
      consumePendingFlow(query.state);
      return clearFlowErrorResponse(
        req,
        403,
        "OIDC authorization policy is not configured",
      );
    }
    const resourceCheck = await verifyCallbackAccessTokenResource({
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
      consumePendingFlow(query.state);
      return clearFlowErrorResponse(req, 403, "OIDC token resource mismatch");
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
      consumePendingFlow(query.state);
      return clearFlowErrorResponse(req, 403, "OIDC group membership required");
    }
    if (groups !== undefined) identity.groups = groups;
    identity.role = role;
    consumePendingFlow(query.state);
    return callbackSessionRedirect(req, pending, identity, tokens);
  } catch (error) {
    consumePendingFlow(query.state);
    console.warn(
      "OIDC callback failed",
      error instanceof Error ? error.message : "unknown error",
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
  const cookie = extractOidcCookie(req);
  if (cookie) deleteOidcSession(cookie);
  const bearer = extractOidcBearer(req);
  if (bearer?.startsWith("ocx_oidc_")) deleteOidcSession(bearer);

  const location = oidcPostLogoutRedirectUri() ?? "/";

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
