import {
  FLOW_COOKIE,
  isLoopbackHostname,
  isOidcTrustedHost,
  OIDC_COOKIE,
  oidcCodeFlowConfigured,
  oidcConfigured,
  oidcRedirectUri,
  requestHostname,
  requestIsHttps,
} from "./config";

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

export type OidcDenialReason =
  "unconfigured_policy" | "missing_group" | "resource_mismatch";

export interface OidcErrorDetails {
  accountEmail?: string;
  denialReason?: OidcDenialReason;
  guidance?: string;
}

export interface ClearFlowErrorOptions extends OidcErrorDetails {
  retryAfterSeconds?: number;
  title?: string;
}

function defaultForbiddenGuidance(reason?: OidcDenialReason): string {
  if (reason === "unconfigured_policy") {
    return "This OpenCodex deployment does not have an OIDC role group policy configured yet. Ask your OpenCodex administrator to configure role groups, or sign out and switch accounts.";
  }
  if (reason === "resource_mismatch") {
    return "Your identity token was not issued for this OpenCodex instance. Sign out and switch accounts, or ask an OpenCodex owner to verify the OIDC client configuration.";
  }
  return "Ask an OpenCodex owner to grant your account a role group, or sign out and switch to an authorized account.";
}

function renderOidcErrorHtml(
  status: number,
  title: string,
  message: string,
  details?: OidcErrorDetails,
): string {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const safeStatus = escapeHtml(String(status));
  const rawEmail = details?.accountEmail?.trim();
  const safeAccountEmail = rawEmail ? escapeHtml(rawEmail) : null;
  const rawGuidance =
    details?.guidance?.trim() ||
    (status === 403 ? defaultForbiddenGuidance(details?.denialReason) : "");
  const safeGuidance = rawGuidance ? escapeHtml(rawGuidance) : null;
  const accountMarkup = safeAccountEmail
    ? `\n    <div class="account">Signed in as <strong>${safeAccountEmail}</strong></div>`
    : "";
  const guidanceMarkup = safeGuidance
    ? `\n    <p class="guidance">${safeGuidance}</p>`
    : "";
  const actionsMarkup =
    status === 403
      ? `<a class="primary" href="/oauth/logout">Sign out and switch account</a>`
      : `<a class="primary" href="/oauth/login">Sign in again</a>
      <a class="secondary" href="/">Back to dashboard</a>`;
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
    margin: 0 0 16px;
    font-size: 14px;
    color: light-dark(#444748, #c4c7c7);
  }
  .account {
    margin: 0 0 14px;
    padding: 8px 12px;
    border-radius: 8px;
    background: light-dark(#f4f3ee, #262724);
    border: 1px solid light-dark(#e0dfd8, #363836);
    font-size: 13px;
    color: light-dark(#444748, #c4c7c7);
    overflow-wrap: anywhere;
  }
  .account strong {
    color: light-dark(#1b1c1a, #f2f1ed);
    font-weight: 600;
  }
  .guidance {
    margin: 0 0 20px;
    font-size: 13px;
    color: light-dark(#5f5e5e, #a8a8a4);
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
    <h1>${safeTitle}</h1>${accountMarkup}
    <p>${safeMessage}</p>${guidanceMarkup}
    <div class="actions">
      ${actionsMarkup}
    </div>
  </main>
</body>
</html>`;
}

function isLoopbackHttpOrigin(req: Request): boolean {
  if (requestIsHttps(req)) return false;
  const redirect = oidcRedirectUri();
  if (redirect) {
    try {
      const parsed = new URL(redirect);
      if (parsed.protocol === "https:") return false;
      if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) {
        return true;
      }
    } catch {
      return false;
    }
  }
  const host = requestHostname(req);
  if (host) return isLoopbackHostname(host);
  try {
    const parsed = new URL(req.url);
    return parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export function sessionCookie(
  req: Request,
  token: string,
  maxAge: number,
  name = OIDC_COOKIE,
): string {
  const secure = isLoopbackHttpOrigin(req) ? "" : "; Secure";
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function clearCookies(req: Request): string[] {
  return [
    sessionCookie(req, "", 0, OIDC_COOKIE),
    sessionCookie(req, "", 0, FLOW_COOKIE),
  ];
}

export function oidcErrorResponse(
  req: Request,
  status: number,
  message: string,
  options?: {
    isClearFlowCookie?: boolean;
    title?: string;
    retryAfterSeconds?: number;
    accountEmail?: string;
    denialReason?: OidcDenialReason;
    guidance?: string;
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
        options
          ? {
              accountEmail: options.accountEmail,
              denialReason: options.denialReason,
              guidance: options.guidance,
            }
          : undefined,
      )
    : message;
  return new Response(body, { status, headers });
}

export function clearFlowErrorResponse(
  req: Request,
  status: number,
  message: string,
  retryOrOptions?: number | ClearFlowErrorOptions,
): Response {
  const options =
    typeof retryOrOptions === "number"
      ? { retryAfterSeconds: retryOrOptions }
      : retryOrOptions;
  return oidcErrorResponse(req, status, message, {
    isClearFlowCookie: true,
    ...options,
  });
}

export function textResponse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      ...securityHeaders(),
    },
  });
}

export function redirectResponse(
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

export function hostAllowedForFlow(req: Request): boolean {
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

export function requireOidcCodeFlow(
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
