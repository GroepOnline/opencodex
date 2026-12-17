/**
 * OIDC consumer for the management GUI — compatibility barrel.
 *
 * Implementations live in focused submodules under `src/server/oidc/`:
 *   - `config.ts`: environment/config readers, trusted-host checks, shared state, test hooks
 *   - `discovery.ts`: OIDC discovery, JWKS caching, HTTP fetch error classification
 *   - `jwt.ts`: ID-token JWT parsing, claims checks, RS256/ES256 verification
 *   - `session-refresh.ts`: introspection, userinfo revalidation, single-flight refresh
 *   - `verify.ts`: request/session verification entrypoints
 *   - `error-page.ts`: error pages, cookies, redirects, dashboard challenge helpers
 *   - `handlers.ts`: `/oauth/login`, `/oauth/callback`, `/oauth/client.json`, `/oauth/logout`
 */

export {
  isOidcTrustedHost,
  oidcClientId,
  oidcCodeFlowConfigured,
  oidcConfigured,
  oidcIssuer,
  oidcRedirectUri,
  oidcRequiredGroups,
  oidcResource,
  oidcSessionRevalidateTtlMs,
  oidcTrustedHosts,
  resetOidcMemoryCachesForTests,
  resetOidcStateForTests,
  setOidcFetchForTests,
  setOidcFetchTimeoutForTests,
  setOidcNowForTests,
  setVerifyOidcRequestForTests,
  type OidcIdentity,
  type OidcVerificationResult,
} from "./oidc/config";

export {
  oidcBrowserSessionPresent,
  verifyOidcIdToken,
  verifyOidcRequest,
  verifyOidcRequestDetailed,
} from "./oidc/verify";

export {
  oidcDashboardChallengeResponse,
  oidcShouldChallengeDashboard,
  safeOidcReturnTo,
} from "./oidc/error-page";

export {
  handleOidcAuthorize,
  handleOidcCallback,
  handleOidcClientMetadata,
  handleOidcLogout,
} from "./oidc/handlers";
