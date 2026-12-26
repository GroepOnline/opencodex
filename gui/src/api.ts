import {
  capturePermissionDeniedInspection,
  inspectForbiddenResponse,
  resetPermissionDeniedForTests,
} from "./api-permission-denied";

export {
  dismissPermissionDenied,
  getPermissionDeniedState,
  subscribePermissionDenied,
  type PermissionDeniedCode,
  type PermissionDeniedState,
} from "./api-permission-denied";

let installed = false;
/** Shared 401 refresh gate — concurrent waiters join one prompt / token resolution. */
let resolutionInFlight: Promise<string | null> | null = null;
/** Unwrapped fetch captured at install time — used for session re-bootstrap so the
 *  bootstrap document request itself never enters the 401 handling path. */
let rawFetch: typeof fetch | null = null;

export type AdminTokenRequestState = {
  open: boolean;
  cancelled: boolean;
};

let adminTokenRequestState: AdminTokenRequestState = {
  open: false,
  cancelled: false,
};
const adminTokenListeners = new Set<() => void>();
let pendingAdminTokenResolvers: ((token: string | null) => void)[] = [];

function emitAdminTokenRequestState(): void {
  for (const listener of adminTokenListeners) listener();
}

function setAdminTokenRequestState(next: AdminTokenRequestState): void {
  if (
    adminTokenRequestState.open === next.open &&
    adminTokenRequestState.cancelled === next.cancelled
  ) {
    return;
  }
  adminTokenRequestState = next;
  emitAdminTokenRequestState();
}

function resolvePendingAdminTokenWaiters(token: string | null): void {
  if (pendingAdminTokenResolvers.length === 0) return;
  const waiters = pendingAdminTokenResolvers;
  pendingAdminTokenResolvers = [];
  for (const resolve of waiters) resolve(token);
}

export function getAdminTokenRequestState(): AdminTokenRequestState {
  return adminTokenRequestState;
}

export function subscribeAdminTokenRequest(listener: () => void): () => void {
  adminTokenListeners.add(listener);
  return () => {
    adminTokenListeners.delete(listener);
  };
}

export function submitAdminToken(token: string): void {
  const trimmed = token.trim();
  if (!trimmed) {
    cancelAdminTokenRequest();
    return;
  }
  storeToken(trimmed);
  setAdminTokenRequestState({ open: false, cancelled: false });
  resolvePendingAdminTokenWaiters(trimmed);
}

export function cancelAdminTokenRequest(): void {
  setAdminTokenRequestState({ open: false, cancelled: true });
  resolvePendingAdminTokenWaiters(null);
}

export function settleAdminTokenRequestOnUnmount(): void {
  if (!adminTokenRequestState.open && pendingAdminTokenResolvers.length === 0) {
    return;
  }
  setAdminTokenRequestState({ open: false, cancelled: false });
  resolvePendingAdminTokenWaiters(null);
}

export function reopenAdminTokenRequest(): void {
  setAdminTokenRequestState({ open: true, cancelled: false });
}

function requestAdminTokenFromDialog(): Promise<string | null> {
  if (adminTokenListeners.size === 0) return Promise.resolve(null);
  return new Promise<string | null>((resolve) => {
    pendingAdminTokenResolvers.push(resolve);
    setAdminTokenRequestState({ open: true, cancelled: false });
  });
}

export type OidcSessionExpiredState = {
  expired: boolean;
  loginUrl: string;
};

const DEFAULT_OIDC_LOGIN_URL = "/oauth/login";
let oidcSessionExpired: OidcSessionExpiredState = {
  expired: false,
  loginUrl: DEFAULT_OIDC_LOGIN_URL,
};
let oidcSessionExpiredGeneration = 0;
const oidcExpiredListeners = new Set<() => void>();

function safeLocalLoginPath(value: unknown): string {
  if (
    typeof value === "string" &&
    value.startsWith("/") &&
    !value.startsWith("//")
  ) {
    return value;
  }
  return DEFAULT_OIDC_LOGIN_URL;
}

function setOidcSessionExpired(
  expired: boolean,
  loginUrl = DEFAULT_OIDC_LOGIN_URL,
): void {
  const safeLogin = safeLocalLoginPath(loginUrl);
  if (expired) oidcSessionExpiredGeneration += 1;
  if (
    oidcSessionExpired.expired === expired &&
    oidcSessionExpired.loginUrl === safeLogin
  ) {
    return;
  }
  oidcSessionExpired = { expired, loginUrl: safeLogin };
  for (const listener of oidcExpiredListeners) listener();
}

export function getOidcSessionExpired(): OidcSessionExpiredState {
  return oidcSessionExpired;
}

export function subscribeOidcSessionExpired(listener: () => void): () => void {
  oidcExpiredListeners.add(listener);
  return () => {
    oidcExpiredListeners.delete(listener);
  };
}

export function buildOidcLoginUrl(
  loginUrl = oidcSessionExpired.loginUrl,
): string {
  const base = safeLocalLoginPath(loginUrl);
  const current =
    typeof window !== "undefined" && window.location
      ? `${window.location.pathname || "/"}${window.location.search || ""}${window.location.hash || ""}`
      : "/";
  const returnTo =
    current.startsWith("/") && !current.startsWith("//") ? current : "/";
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}return_to=${encodeURIComponent(returnTo)}`;
}

async function readOidcExpiredLoginUrl(
  response: Response,
): Promise<string | null> {
  try {
    const payload = (await response.clone().json()) as {
      code?: unknown;
      auth?: unknown;
      loginUrl?: unknown;
    } | null;
    if (
      payload &&
      typeof payload === "object" &&
      (payload.code === "oidc_session_expired" || payload.auth === "oidc")
    ) {
      return safeLocalLoginPath(payload.loginUrl);
    }
  } catch {
    /* non-JSON 401 bodies fall through to normal admin-token handling */
  }
  return null;
}

/** Document path re-fetched to mint a fresh loopback GUI session (server injects meta tags). */
const SESSION_REBOOTSTRAP_PATH = "/";

function needsApiAuth(input: RequestInfo | URL): boolean {
  try {
    const raw = input instanceof Request ? input.url : String(input);
    const url = new URL(raw, window.location.href);
    // Absolute cross-origin URLs must never get the local API token or 401 prompt.
    if (url.origin !== window.location.origin) return false;
    return url.pathname.startsWith("/api/");
  } catch {
    return false;
  }
}

/** Legacy sessionStorage key from pre-memory auth — wiped once on install, never read. */
const LEGACY_TOKEN_KEY = "opencodex-api-token";

/** In-memory only — never write tokens to web storage (XSS can read sessionStorage/localStorage). */
let memoryToken: string | null = null;
let memoryCsrfToken: string | null = null;
let memorySessionOrigin: string | null = null;

function readToken(): string | null {
  return memoryToken;
}

function storeToken(token: string): void {
  memoryToken = token;
}

function clearToken(): void {
  memoryToken = null;
  memoryCsrfToken = null;
  memorySessionOrigin = null;
}

function takeMetaContent(name: string): string | null {
  const element = document.querySelector(
    `meta[name="${name}"]`,
  ) as HTMLMetaElement | null;
  const content = element?.content.trim() || null;
  element?.remove();
  return content;
}

function loadInjectedSession(): void {
  const token = takeMetaContent("opencodex-session-token");
  const csrfToken = takeMetaContent("opencodex-session-csrf");
  const origin = takeMetaContent("opencodex-session-origin");
  storeSession(token, csrfToken, origin);
}

/** Clear memory only when it still holds `expected` (avoid wiping a newer concurrent store). */
function clearTokenIfCurrent(expected: string | null): void {
  if (expected != null && readToken() === expected) clearToken();
}

/** Validate and store a server-minted GUI session; rejects anything bound to another origin. */
function storeSession(
  token: string | null,
  csrfToken: string | null,
  origin: string | null,
): boolean {
  if (
    !token?.startsWith("ocx_session_") ||
    !csrfToken ||
    origin !== window.location.origin
  )
    return false;
  memoryToken = token;
  memoryCsrfToken = csrfToken;
  memorySessionOrigin = origin;
  return true;
}

/** Read one named meta tag out of a served HTML document (attribute order varies). */
function metaContentFromHtml(html: string, name: string): string | null {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const nameMatch = tag.match(/\bname="([^"]+)"/i);
    if (nameMatch?.[1] !== name) continue;
    const contentMatch = tag.match(/\bcontent="([^"]*)"/i);
    return contentMatch?.[1]?.trim() || null;
  }
  return null;
}

/**
 * Silently renew the GUI session from a freshly served document. Loopback servers mint
 * short-lived sessions into the HTML on every page load, so an expired session (5-minute
 * TTL) or one invalidated by a proxy restart is replaced without ever asking the user for
 * a token. Returns null when the server refuses to mint sessions (non-loopback operator
 * dashboards), where the manual admin-token prompt remains the fallback.
 */
async function reBootstrapSessionToken(): Promise<string | null> {
  if (!rawFetch) return null;
  try {
    const response = await rawFetch(SESSION_REBOOTSTRAP_PATH, {
      cache: "no-store",
      redirect: "manual",
    });
    if (response.type === "opaqueredirect") {
      setOidcSessionExpired(true, DEFAULT_OIDC_LOGIN_URL);
      return null;
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location") ?? "";
      if (location.startsWith("/oauth/login")) {
        setOidcSessionExpired(true, DEFAULT_OIDC_LOGIN_URL);
      }
      return null;
    }
    if (!response.ok) return null;
    const html = await response.text();
    const stored = storeSession(
      metaContentFromHtml(html, "opencodex-session-token"),
      metaContentFromHtml(html, "opencodex-session-csrf"),
      metaContentFromHtml(html, "opencodex-session-origin"),
    );
    return stored ? readToken() : null;
  } catch {
    return null;
  }
}

function clearLegacySessionToken(): void {
  try {
    sessionStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {
    /* session storage may be disabled */
  }
}

function withToken(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  token: string,
): [RequestInfo | URL, RequestInit | undefined] {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  headers.set("X-OpenCodex-API-Key", token);
  if (
    memorySessionOrigin &&
    memoryCsrfToken &&
    token.startsWith("ocx_session_")
  ) {
    headers.set("X-OpenCodex-GUI-Origin", memorySessionOrigin);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      headers.set("X-OpenCodex-CSRF-Token", memoryCsrfToken);
    }
  }
  if (input instanceof Request)
    return [
      new Request(input, { headers }),
      init ? { ...init, headers } : undefined,
    ];
  return [input, { ...init, headers }];
}

/**
 * Resolve a token after a 401. Concurrent callers share one in-flight resolution so a dashboard
 * fan-out opens one admin-token modal per /api burst (#647). Re-reads memoryToken before
 * prompting so waiters that wake after another request already stored a token do not re-prompt.
 * On OIDC-protected hosts, suppresses the token modal and surfaces the inline session-expired banner.
 */
async function resolveTokenAfter401(
  failedToken: string | null,
  oidcLoginUrl: string | null,
): Promise<string | null> {
  if (oidcLoginUrl) {
    setOidcSessionExpired(true, oidcLoginUrl);
    return null;
  }
  if (oidcSessionExpired.expired || adminTokenRequestState.cancelled) {
    return null;
  }
  if (resolutionInFlight) return resolutionInFlight;

  resolutionInFlight = (async () => {
    if (oidcSessionExpired.expired || adminTokenRequestState.cancelled) {
      return null;
    }
    const current = readToken();
    if (current && current !== failedToken) return current;

    const renewed = await reBootstrapSessionToken();
    if (renewed) return renewed;
    if (oidcSessionExpired.expired || adminTokenRequestState.cancelled) {
      return null;
    }

    return requestAdminTokenFromDialog();
  })().finally(() => {
    resolutionInFlight = null;
  });

  return resolutionInFlight;
}

export function installApiAuthFetch(): void {
  if (installed) return;
  installed = true;
  // Drop any leftover XSS-readable token; new tokens stay memory-only (no read/migrate).
  clearLegacySessionToken();
  loadInjectedSession();
  const originalFetch = window.fetch.bind(window);
  rawFetch = originalFetch;
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!needsApiAuth(input)) return originalFetch(input, init);

    const token = readToken();
    const [firstInput, firstInit] = token
      ? withToken(input, init, token)
      : [input, init];
    const firstExpiryGeneration = oidcSessionExpiredGeneration;
    const firstPermissionInspection = capturePermissionDeniedInspection();
    const response = await originalFetch(firstInput, firstInit);
    if (response.status !== 401) {
      if (response.status === 403) {
        await inspectForbiddenResponse(response, firstPermissionInspection);
      } else if (
        response.ok &&
        oidcSessionExpired.expired &&
        firstExpiryGeneration === oidcSessionExpiredGeneration
      ) {
        setOidcSessionExpired(false);
      }
      return response;
    }

    const oidcLoginUrl = await readOidcExpiredLoginUrl(response);
    if (oidcLoginUrl) {
      clearTokenIfCurrent(token);
      setOidcSessionExpired(true, oidcLoginUrl);
      return response;
    }

    // Another request may have stored a token while this one was in flight (or while prompt blocked).
    const refreshed = readToken();
    if (refreshed && refreshed !== token) {
      const [retryInput, retryInit] = withToken(input, init, refreshed);
      const retryExpiryGeneration = oidcSessionExpiredGeneration;
      const retryPermissionInspection = capturePermissionDeniedInspection();
      const retry = await originalFetch(retryInput, retryInit);
      if (retry.status !== 401) {
        if (retry.status === 403) {
          await inspectForbiddenResponse(retry, retryPermissionInspection);
        } else if (
          retry.ok &&
          oidcSessionExpired.expired &&
          retryExpiryGeneration === oidcSessionExpiredGeneration
        )
          setOidcSessionExpired(false);
        return retry;
      }
      const retryOidcLoginUrl = await readOidcExpiredLoginUrl(retry);
      if (retryOidcLoginUrl) {
        clearTokenIfCurrent(refreshed);
        setOidcSessionExpired(true, retryOidcLoginUrl);
        return retry;
      }
      clearTokenIfCurrent(refreshed);
    } else {
      clearTokenIfCurrent(token);
    }

    const nextToken = await resolveTokenAfter401(token, null);
    if (!nextToken) return response;

    const [retryInput, retryInit] = withToken(input, init, nextToken);
    const finalRetryExpiryGeneration = oidcSessionExpiredGeneration;
    const finalPermissionInspection = capturePermissionDeniedInspection();
    const retry = await originalFetch(retryInput, retryInit);
    if (retry.status === 401) {
      clearTokenIfCurrent(nextToken);
      const retryOidcLoginUrl = await readOidcExpiredLoginUrl(retry);
      if (retryOidcLoginUrl) setOidcSessionExpired(true, retryOidcLoginUrl);
    } else if (retry.status === 403) {
      await inspectForbiddenResponse(retry, finalPermissionInspection);
    } else if (
      retry.ok &&
      oidcSessionExpired.expired &&
      finalRetryExpiryGeneration === oidcSessionExpiredGeneration
    ) {
      setOidcSessionExpired(false);
    }
    return retry;
  }) as typeof window.fetch;
}

/** Test-only: allow a fresh `installApiAuthFetch()` in the same module instance. */
export function resetApiAuthFetchForTests(): void {
  installed = false;
  memoryToken = null;
  memoryCsrfToken = null;
  memorySessionOrigin = null;
  resolutionInFlight = null;
  rawFetch = null;
  resolvePendingAdminTokenWaiters(null);
  setAdminTokenRequestState({ open: false, cancelled: false });
  adminTokenListeners.clear();
  oidcSessionExpired = { expired: false, loginUrl: DEFAULT_OIDC_LOGIN_URL };
  oidcSessionExpiredGeneration = 0;
  oidcExpiredListeners.clear();
  resetPermissionDeniedForTests();
}
