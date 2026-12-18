import { lstatSync, readFileSync } from "node:fs";
import {
  clearOidcSessionStore,
  closeOidcSessionStore,
  setOidcPruneIntervalForTests,
  setOidcSessionDeleteListener,
  type StoredOidcSession,
} from "../oidc-session-store";

import { oidcAllowedGroups, type ManagementRole } from "../management-rbac";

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
  | {
      status: "upstream_unavailable";
      retryAfterSeconds: number;
      reason?: "client_auth_error";
      httpStatus?: 401 | 403;
    };

export type Jwk = JsonWebKey & {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
  key_ops?: string[];
};

export type OidcDiscovery = {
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

export type JwksCache = { keys: Jwk[]; fetchedAt: number };
export type DiscoveryCache = { discovery: OidcDiscovery; fetchedAt: number };

export type TokenExchangeResult = {
  idToken: string;
  accessToken?: string;
  refreshToken?: string;
  accessTokenExpiresAt?: number;
};

export type PendingFlow = {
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

export type OidcSessionRecord = StoredOidcSession;

export type SessionValidationCacheEntry = {
  identity: OidcIdentity;
  validUntil: number;
};

export type SessionActiveCheckResult =
  | { status: "active"; groups?: string[]; role?: ManagementRole }
  | { status: "forbidden"; reason: string }
  | { status: "revoked" }
  | { status: "transient_error"; retryAfterSeconds?: number }
  | { status: "client_auth_error"; httpStatus: 401 | 403 };

export type RefreshResult =
  | { status: "refreshed"; session: OidcSessionRecord; role: ManagementRole }
  | { status: "forbidden"; reason: string }
  | { status: "revoked" }
  | { status: "transient_error"; retryAfterSeconds?: number }
  | { status: "client_auth_error"; httpStatus: 401 | 403 };

export type OidcTokenAuthMode = "client_secret_basic" | "none";

export const JWKS_TTL_MS = 60 * 60_000;
export const DISCOVERY_TTL_MS = 60 * 60_000;
export const FETCH_TIMEOUT_MS = 3_000;
export const PENDING_TTL_MS = 10 * 60_000;
export const PENDING_LIMIT = 64;
export const SESSION_LIMIT = 128;
export const SESSION_TTL_CAP_MS = 60 * 60_000;
export const REFRESH_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
export const ACCESS_TOKEN_REFRESH_SKEW_MS = 30_000;
export const DEFAULT_SESSION_REVALIDATE_TTL_MS = 15_000;
export const MAX_SESSION_REVALIDATE_TTL_MS = 5 * 60_000;
export const DEFAULT_RETRY_AFTER_SECONDS = 5;
export const MAX_RETRY_AFTER_SECONDS = 300;
export const SECRET_FILE_MAX_BYTES = 4_096;
export const OIDC_COOKIE = "ocx_oidc";
export const FLOW_COOKIE = "ocx_oidc_flow";
export const OIDC_SCOPES = "openid profile email";

export type FetchFn = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export type VerifyFn = (req: Request) => Promise<OidcIdentity | null>;

export const oidcState = {
  jwksCache: null as JwksCache | null,
  discoveryCache: null as DiscoveryCache | null,
  pendingFlows: new Map<string, PendingFlow>(),
  inFlightRefreshes: new Map<string, Promise<RefreshResult>>(),
  sessionValidationCache: new Map<string, SessionValidationCacheEntry>(),
  inFlightValidations: new Map<string, Promise<SessionActiveCheckResult>>(),
  fetchOverrideForTests: null as FetchFn | null,
  fetchTimeoutOverrideForTests: null as number | null,
  nowOverrideForTests: null as (() => number) | null,
  verifyOverrideForTests: null as VerifyFn | null,
};

export function evictSessionValidation(key: string): void {
  oidcState.sessionValidationCache.delete(key);
  oidcState.inFlightValidations.delete(key);
}

setOidcSessionDeleteListener(evictSessionValidation);

export function currentNow(): number {
  return oidcState.nowOverrideForTests
    ? oidcState.nowOverrideForTests()
    : Date.now();
}

export function resetOidcStateForTests(): void {
  oidcState.jwksCache = null;
  oidcState.discoveryCache = null;
  oidcState.pendingFlows.clear();
  oidcState.inFlightRefreshes.clear();
  oidcState.sessionValidationCache.clear();
  oidcState.inFlightValidations.clear();
  setOidcSessionDeleteListener(evictSessionValidation);
  setOidcPruneIntervalForTests(null);
  clearOidcSessionStore();
  oidcState.fetchOverrideForTests = null;
  oidcState.fetchTimeoutOverrideForTests = null;
  oidcState.nowOverrideForTests = null;
  oidcState.verifyOverrideForTests = null;
}

/** Test-only: simulate a proxy restart by dropping in-memory caches and closing SQLite without deleting persisted rows. */
export function resetOidcMemoryCachesForTests(): void {
  oidcState.jwksCache = null;
  oidcState.discoveryCache = null;
  oidcState.pendingFlows.clear();
  oidcState.inFlightRefreshes.clear();
  oidcState.sessionValidationCache.clear();
  oidcState.inFlightValidations.clear();
  closeOidcSessionStore();
}

export function setOidcFetchForTests(fn: FetchFn | null): void {
  oidcState.fetchOverrideForTests = fn;
}

export function setOidcFetchTimeoutForTests(ms: number | null): void {
  oidcState.fetchTimeoutOverrideForTests =
    typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function setOidcNowForTests(fn: (() => number) | null): void {
  oidcState.nowOverrideForTests = fn;
}

export function setVerifyOidcRequestForTests(fn: VerifyFn | null): void {
  oidcState.verifyOverrideForTests = fn;
}

export function oidcFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  return (oidcState.fetchOverrideForTests ?? fetch)(input, init);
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
    if (parsed.pathname === "/" && !parsed.search) {
      return raw.endsWith("/") ? parsed.toString() : parsed.origin;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function normalizeIssuer(value: string): string {
  return value.endsWith("/") ? value : `${value}/`;
}

export function issuerEquals(
  actual: string | undefined,
  expected: string,
): boolean {
  if (!actual) return false;
  return normalizeIssuer(actual) === normalizeIssuer(expected);
}

function loopbackHostnames(): Set<string> {
  return new Set(["localhost", "127.0.0.1", "::1"]);
}

export function isLoopbackHostname(hostname: string): boolean {
  return loopbackHostnames().has(
    hostname.trim().toLowerCase().replace(/\.$/, ""),
  );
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

export function groupsSatisfyRequirement(
  groups: readonly string[] | undefined,
  required: Set<string> | null,
): boolean {
  if (!required || required.size === 0 || !groups?.length) return false;
  return groups.some((group) => required.has(group));
}

export function parseGroupsClaim(raw: unknown): string[] | undefined | null {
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

export function readClientSecret(): string | null {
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

export function requestHostname(req: Request): string | undefined {
  const host = req.headers.get("Host");
  if (!host) return undefined;
  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function requestIsHttps(req: Request): boolean {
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
