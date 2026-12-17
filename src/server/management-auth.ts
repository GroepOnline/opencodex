import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { adminApiTokenFilePath } from "../lib/admin-secrets";
import { rateLimitFingerprinter, type RateLimitPrincipal } from "../ratelimit";
import { hardenSecretDir, hardenSecretPath } from "../lib/windows-secret-acl";
import type { OcxConfig } from "../types";
import {
  isAllowedManagementOrigin,
  isApiAuthRequired,
  isDataPlaneAdmissionSecret,
  isLoopbackHostname,
  managementRequestOrigin,
  parseHttpHost,
} from "./auth-cors";
import {
  isOidcTrustedHost,
  oidcBrowserSessionPresent,
  oidcConfigured,
  verifyOidcRequestDetailed,
  type OidcIdentity,
  type OidcVerificationResult,
} from "./oidc-auth";
import {
  oidcGroupPolicyConfigured,
  requiredManagementRoleForRoute,
  resolveOidcRoleFromGroups,
  roleSatisfies,
  type ManagementRole,
} from "./management-rbac";

const GUI_SESSION_TTL_MS = 5 * 60_000;
const GUI_SESSION_LIMIT = 128;

export type ManagementPrincipalSource =
  "admin-token" | "loopback-gui" | "oidc-gui" | "oidc";

export interface ManagementPrincipal {
  role: ManagementRole;
  source: ManagementPrincipalSource;
  oidcIdentity?: OidcIdentity | null;
}

interface GuiSessionRecord {
  csrfToken: string;
  origin: string;
  expiresAt: number;
  role: ManagementRole;
  oidcSubject?: string;
  oidcIdentity?: OidcIdentity;
  isOidcBrowserBacked?: boolean;
}

export interface GuiSessionBootstrap extends GuiSessionRecord {
  token: string;
}

export class GuiSessionUpstreamUnavailableError extends Error {
  readonly retryAfterSeconds: number;
  readonly reason?: "client_auth_error" | "transient";

  constructor(
    retryAfterSeconds: number,
    reason?: "client_auth_error" | "transient",
  ) {
    super(
      reason === "client_auth_error"
        ? "OIDC client credentials rejected by identity provider"
        : "OIDC identity verification is temporarily unavailable",
    );
    this.name = "GuiSessionUpstreamUnavailableError";
    this.retryAfterSeconds = retryAfterSeconds;
    this.reason = reason;
  }
}

export type ManagementAuthState =
  | {
      available: true;
      token: string;
      source: "environment" | "file";
      sessions: Map<string, GuiSessionRecord>;
    }
  | { available: false; reason: string };

function fail(reason: string): ManagementAuthState {
  return { available: false, reason };
}

function assertSafeDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("management token directory is not a regular directory");
  chmodSync(path, 0o700);
  const hardened = hardenSecretDir(path, { required: true });
  if (!hardened.ok)
    throw new Error(
      "management token directory ACL hardening did not complete",
    );
}

function readExistingToken(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512) {
    throw new Error("management token path is not a regular secret file");
  }
  chmodSync(path, 0o600);
  const hardened = hardenSecretPath(path, { required: true });
  if (!hardened.ok)
    throw new Error("management token file ACL hardening did not complete");
  const token = readFileSync(path, "utf8").trim();
  if (!/^ocx_admin_[A-Za-z0-9_-]{43}$/.test(token))
    throw new Error("management token file is invalid");
  return token;
}

function removeBestEffort(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* fail-closed state is preserved by the caller */
  }
}

function createTokenFile(path: string): string {
  const directory = dirname(path);
  const token = `ocx_admin_${randomBytes(32).toString("base64url")}`;
  const temporary = join(directory, `.${randomUUID()}.admin-token.tmp`);
  let linked = false;
  let fd: number | null = null;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, `${token}\n`, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(temporary, 0o600);
    const temporaryHardened = hardenSecretPath(temporary, { required: true });
    if (!temporaryHardened.ok)
      throw new Error(
        "management token temporary ACL hardening did not complete",
      );
    try {
      linkSync(temporary, path);
      linked = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        return readExistingToken(path);
      throw error;
    }
    const finalHardened = hardenSecretPath(path, { required: true });
    if (!finalHardened.ok)
      throw new Error("management token file ACL hardening did not complete");
    return token;
  } catch (error) {
    if (linked) removeBestEffort(path);
    throw error;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* best effort */
      }
    }
    removeBestEffort(temporary);
  }
}

function ready(
  token: string,
  source: "environment" | "file",
  config: OcxConfig,
): ManagementAuthState {
  if (isDataPlaneAdmissionSecret(token, config)) {
    return fail("management credential conflicts with a data-plane credential");
  }
  return { available: true, token, source, sessions: new Map() };
}

export function initializeManagementAuthState(
  config: OcxConfig,
): ManagementAuthState {
  const environmentToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN?.trim();
  if (environmentToken) {
    return ready(environmentToken, "environment", config);
  }
  try {
    const path = adminApiTokenFilePath();
    assertSafeDirectory(dirname(path));
    let token: string;
    try {
      token = readExistingToken(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      token = createTokenFile(path);
    }
    return ready(token, "file", config);
  } catch (error) {
    return fail(
      error instanceof Error
        ? error.message
        : "management token initialization failed",
    );
  }
}

function equalSecret(actual: string, expected: string): boolean {
  const actualDigest = createHash("sha256").update(actual, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

function removeExpiredSessions(
  state: Extract<ManagementAuthState, { available: true }>,
  now = Date.now(),
): void {
  for (const [token, session] of state.sessions) {
    if (session.expiresAt <= now) state.sessions.delete(token);
  }
}

function randomSessionSecret(prefix: "ocx_session_"): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

async function resolvePublicDashboardAccess(
  req: Request,
  hostname: string,
): Promise<{
  accessSession: boolean;
  role?: ManagementRole;
  oidcSubject?: string;
  oidcIdentity?: OidcIdentity;
  isOidcBrowserBacked?: boolean;
  isUpstreamUnavailable?: boolean;
  retryAfterSeconds?: number;
  upstreamReason?: "client_auth_error" | "transient";
}> {
  // Public trusted host (ChefGroep Auth OIDC PKCE): mint only when a valid
  // human OIDC identity is present. Cloudflare Access is retired as the public
  // browser gate.
  if (oidcConfigured() && isOidcTrustedHost(hostname)) {
    const verification = await verifyOidcRequestDetailed(req);
    if (verification.status === "upstream_unavailable") {
      return {
        accessSession: false,
        isUpstreamUnavailable: true,
        retryAfterSeconds: verification.retryAfterSeconds,
        upstreamReason: verification.reason,
      };
    }
    if (verification.status !== "authenticated") {
      return { accessSession: false };
    }
    // Always preserve OIDC subject and identity so bearer-only OIDC GUI
    // sessions are labelled `oidc-gui` and retain their OIDC identity. Track
    // whether a browser OIDC cookie/session backs it so live IdP revocation
    // re-checks run for browser sessions while bearer-only sessions re-check
    // live group/role policy within the bounded GUI_SESSION_TTL_MS window.
    return {
      accessSession: true,
      role: verification.role,
      oidcSubject: verification.identity.sub,
      oidcIdentity: verification.identity,
      isOidcBrowserBacked: oidcBrowserSessionPresent(req),
    };
  }
  return { accessSession: false };
}

export async function issueGuiSession(
  req: Request,
  config: OcxConfig,
  state: ManagementAuthState,
): Promise<GuiSessionBootstrap | null> {
  if (
    !state.available ||
    req.method !== "GET" ||
    !isAllowedManagementOrigin(req, config)
  )
    return null;
  const host = parseHttpHost(req.headers.get("Host"));
  if (!host) return null;

  // Loopback GUI session (laptop tunnel / local bind) — unchanged trust model.
  const loopbackSession =
    !isApiAuthRequired(config) && isLoopbackHostname(host.hostname);
  const publicAccess: Awaited<ReturnType<typeof resolvePublicDashboardAccess>> =
    loopbackSession
      ? { accessSession: false }
      : await resolvePublicDashboardAccess(req, host.hostname);
  if (!loopbackSession && publicAccess.isUpstreamUnavailable) {
    throw new GuiSessionUpstreamUnavailableError(
      publicAccess.retryAfterSeconds ?? 5,
      publicAccess.upstreamReason,
    );
  }
  if (!loopbackSession && !publicAccess.accessSession) return null;
  const oidcSubject = publicAccess.oidcSubject;
  const oidcIdentity = publicAccess.oidcIdentity;
  const isOidcBrowserBacked = publicAccess.isOidcBrowserBacked;

  const origin = managementRequestOrigin(req, config);
  if (!origin) return null;
  const now = Date.now();
  removeExpiredSessions(state, now);
  while (state.sessions.size >= GUI_SESSION_LIMIT) {
    const oldest = state.sessions.keys().next().value as string | undefined;
    if (!oldest) break;
    state.sessions.delete(oldest);
  }
  const token = randomSessionSecret("ocx_session_");
  const role: ManagementRole = loopbackSession
    ? "owner"
    : (publicAccess.role ?? "viewer");
  const session: GuiSessionRecord = {
    csrfToken: randomBytes(32).toString("base64url"),
    origin,
    expiresAt: now + GUI_SESSION_TTL_MS,
    role,
    ...(oidcSubject ? { oidcSubject } : {}),
    ...(oidcIdentity ? { oidcIdentity } : {}),
    ...(isOidcBrowserBacked !== undefined ? { isOidcBrowserBacked } : {}),
  };
  state.sessions.set(token, session);
  return { token, ...session };
}

/**
 * Resolve the opaque rate-limit principal for a management request without exposing the raw
 * credential outside this auth boundary. Only a VALIDATED management admin token or a live GUI
 * session token earns its own bucket; anything else falls back to the trusted socket address
 * or the shared anonymous bucket, so an unvalidated presented key never mints a fresh bucket.
 */
export function resolveManagementRateLimitPrincipal(
  req: Request,
  state: ManagementAuthState,
  remoteAddress: string | null | undefined,
): RateLimitPrincipal {
  if (state.available) {
    const actual =
      req.headers.get("x-opencodex-api-key")?.trim() ||
      req.headers
        .get("authorization")
        ?.replace(/^Bearer\s+/i, "")
        .trim();
    if (actual) {
      if (equalSecret(actual, state.token))
        return rateLimitFingerprinter.management(state.token);
      removeExpiredSessions(state);
      if (state.sessions.has(actual))
        return rateLimitFingerprinter.management(actual);
    }
  }
  const address = remoteAddress?.trim();
  if (address) return rateLimitFingerprinter.remoteAddress(address);
  return rateLimitFingerprinter.anonymous();
}

function oidcSessionExpiredResponse(): Response {
  return Response.json(
    {
      error: "OIDC session expired",
      code: "oidc_session_expired",
      auth: "oidc",
      loginUrl: "/oauth/login",
    },
    { status: 401 },
  );
}

function oidcUpstreamUnavailableResponse(retryAfterSeconds: number): Response {
  const retryAfter = Math.max(1, Math.floor(retryAfterSeconds));
  return Response.json(
    {
      error: "Identity provider temporarily unavailable",
      code: "oidc_upstream_unavailable",
      auth: "oidc",
      retryAfterSeconds: retryAfter,
    },
    {
      status: 503,
      headers: {
        "Retry-After": String(retryAfter),
      },
    },
  );
}

function oidcMisconfiguredResponse(): Response {
  return Response.json(
    {
      error: "OIDC client credentials rejected by identity provider",
      code: "oidc_client_misconfigured",
      auth: "oidc",
    },
    { status: 502 },
  );
}

function oidcVerificationFailureResponse(
  verification: OidcVerificationResult,
): Response | null {
  if (verification.status === "upstream_unavailable") {
    if (verification.reason === "client_auth_error") {
      return oidcMisconfiguredResponse();
    }
    return oidcUpstreamUnavailableResponse(verification.retryAfterSeconds);
  }
  return null;
}

function oidcForbiddenResponse(): Response {
  return Response.json(
    {
      error: "OIDC access denied",
      code: "oidc_forbidden",
      auth: "oidc",
    },
    { status: 403 },
  );
}

function managementForbiddenResponse(
  requiredRole: ManagementRole,
  actualRole: ManagementRole,
): Response {
  return Response.json(
    {
      error: "Insufficient management role",
      code: "insufficient_role",
      requiredRole,
      role: actualRole,
    },
    { status: 403 },
  );
}

function requestPathname(req: Request): string {
  try {
    return new URL(req.url).pathname;
  } catch {
    return "/";
  }
}

function authorizePrincipal(
  req: Request,
  principal: ManagementPrincipal,
  authOut?: ManagementAuthContext,
): Response | null {
  const requiredRole = requiredManagementRoleForRoute(
    req.method,
    requestPathname(req),
  );
  if (!roleSatisfies(principal.role, requiredRole)) {
    return managementForbiddenResponse(requiredRole, principal.role);
  }
  if (authOut) {
    authOut.principal = principal;
    if (principal.oidcIdentity !== undefined) {
      authOut.oidcIdentity = principal.oidcIdentity;
    }
  }
  return null;
}

export interface ManagementAuthContext {
  oidcIdentity?: OidcIdentity | null;
  principal?: ManagementPrincipal;
}

export async function requireManagementAuth(
  req: Request,
  state: ManagementAuthState,
  config?: OcxConfig,
  authOut?: ManagementAuthContext,
): Promise<Response | null> {
  if (!state.available) {
    return Response.json(
      { error: "management API unavailable" },
      { status: 503 },
    );
  }
  const actual =
    req.headers.get("x-opencodex-api-key")?.trim() ||
    req.headers
      .get("authorization")
      ?.replace(/^Bearer\s+/i, "")
      .trim();
  if (actual && equalSecret(actual, state.token)) {
    return authorizePrincipal(
      req,
      { role: "owner", source: "admin-token" },
      authOut,
    );
  }
  let reusableOidcVerification: OidcVerificationResult | undefined;
  if (actual && config) {
    removeExpiredSessions(state);
    const session = state.sessions.get(actual);
    if (session) {
      let verifiedOidc: OidcIdentity | null | undefined;
      if (session.oidcSubject) {
        if (session.isOidcBrowserBacked) {
          const verification = await verifyOidcRequestDetailed(req);
          reusableOidcVerification = verification;
          // Re-check that the GUI session did not expire and was not revoked
          // while awaiting the async OIDC verification call.
          removeExpiredSessions(state);
          if (state.sessions.get(actual) !== session) {
            return oidcSessionExpiredResponse();
          }
          const failureResponse = oidcVerificationFailureResponse(verification);
          if (failureResponse) return failureResponse;
          if (verification.status === "forbidden") {
            state.sessions.delete(actual);
            return oidcForbiddenResponse();
          }
          if (
            verification.status !== "authenticated" ||
            verification.identity.sub !== session.oidcSubject
          ) {
            state.sessions.delete(actual);
            return oidcSessionExpiredResponse();
          }
          session.role = verification.role;
          session.oidcIdentity = verification.identity;
          verifiedOidc = verification.identity;
        } else {
          // Bearer-only OIDC GUI session (minted from an ID-token Bearer header
          // with no browser OIDC cookie): re-evaluate live group/role policy on
          // every request and fail closed if policy is removed or groups no
          // longer grant a role.
          if (session.oidcIdentity?.groups !== undefined) {
            const refreshedRole = resolveOidcRoleFromGroups(
              session.oidcIdentity.groups,
            );
            if (!refreshedRole) {
              state.sessions.delete(actual);
              return oidcForbiddenResponse();
            }
            session.role = refreshedRole;
          } else if (!oidcGroupPolicyConfigured()) {
            state.sessions.delete(actual);
            return oidcForbiddenResponse();
          }
          verifiedOidc = session.oidcIdentity
            ? { ...session.oidcIdentity, role: session.role }
            : undefined;
        }
      }
      const requestOrigin = managementRequestOrigin(req, config);
      const claimedOrigin = req.headers.get("x-opencodex-gui-origin");
      const browserOrigin = req.headers.get("Origin");
      const sameOrigin =
        requestOrigin === session.origin &&
        claimedOrigin === session.origin &&
        (!browserOrigin || browserOrigin === session.origin);
      const safeMethod = req.method === "GET" || req.method === "HEAD";
      const csrf = req.headers.get("x-opencodex-csrf-token")?.trim();
      if (
        sameOrigin &&
        (safeMethod ||
          (browserOrigin === session.origin &&
            !!csrf &&
            equalSecret(csrf, session.csrfToken)))
      ) {
        return authorizePrincipal(
          req,
          {
            role: session.role,
            source: session.oidcSubject ? "oidc-gui" : "loopback-gui",
            ...(verifiedOidc !== undefined
              ? { oidcIdentity: verifiedOidc }
              : {}),
          },
          authOut,
        );
      }
    }
  }
  // Human GUI behind ChefGroep Auth OIDC: a valid OIDC identity replaces the
  // admin prompt. Tailscale/direct hits without OIDC still require an admin
  // token or GUI session.
  const host = config ? parseHttpHost(req.headers.get("Host")) : null;
  const safeMethod = req.method === "GET" || req.method === "HEAD";
  const origin = req.headers.get("Origin");
  if (
    config &&
    host &&
    isAllowedManagementOrigin(req, config) &&
    (safeMethod || !!origin)
  ) {
    if (oidcConfigured() && isOidcTrustedHost(host.hostname)) {
      const verification =
        reusableOidcVerification ?? (await verifyOidcRequestDetailed(req));
      if (verification.status === "authenticated") {
        return authorizePrincipal(
          req,
          {
            role: verification.role,
            source: "oidc",
            oidcIdentity: verification.identity,
          },
          authOut,
        );
      }
      if (verification.status === "forbidden") {
        return oidcForbiddenResponse();
      }
      const failureResponse = oidcVerificationFailureResponse(verification);
      if (failureResponse) return failureResponse;
      if (
        !isLoopbackHostname(host.hostname) ||
        oidcBrowserSessionPresent(req)
      ) {
        return oidcSessionExpiredResponse();
      }
    }
  }
  return Response.json(
    { error: "opencodex admin token required" },
    { status: 401 },
  );
}
