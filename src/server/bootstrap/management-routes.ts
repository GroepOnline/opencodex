import type { Server } from "bun";
import { formatErrorResponse } from "../../bridge";
import { runtimeMetrics } from "../../observability/metrics";
import {
  isAllowedManagementOrigin,
  jsonResponse,
  withCors,
  withManagementCors,
  withNoStore,
} from "../auth-cors";
import { rootFallbackPayload, serveGuiFile } from "../gui-static";
import { handleManagementAPI } from "../management-api";
import {
  requireManagementAuth,
  type ManagementAuthContext,
} from "../management-auth";
import { buildProvenanceResponse } from "../management/provenance-routes";
import {
  handleOidcAuthorize,
  handleOidcCallback,
  handleOidcClientMetadata,
  handleOidcLogout,
  oidcDashboardChallengeResponse,
  oidcShouldChallengeDashboard,
} from "../oidc-auth";
import type { WsData } from "../ws-bridge";
import { tryIssueGuiSession, type ServerRuntimeContext } from "./middleware";

export async function handleOidcRoute(
  req: Request,
  url: URL,
): Promise<Response | null> {
  if (req.method !== "GET") return null;
  if (url.pathname === "/oauth/client.json") {
    return handleOidcClientMetadata(req);
  }
  if (url.pathname === "/oauth/login") {
    return handleOidcAuthorize(req);
  }
  if (url.pathname === "/oauth/callback") {
    return handleOidcCallback(req);
  }
  if (url.pathname === "/oauth/logout") {
    return handleOidcLogout(req);
  }
  return null;
}

export async function handleMetricsRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  requestServer: Server<WsData>,
): Promise<Response> {
  const { config, managementAuth, admission } = ctx;
  const metricsGate = admission.gate("management", req, requestServer);
  if (metricsGate.preAuthDeny) {
    return withManagementCors(metricsGate.preAuthDeny, req, config);
  }
  const apiAuthError = await requireManagementAuth(req, managementAuth, config);
  if (apiAuthError) {
    return withManagementCors(
      apiAuthError.status === 403
        ? apiAuthError
        : (metricsGate.authFailed(apiAuthError) ?? apiAuthError),
      req,
      config,
    );
  }
  if (!isAllowedManagementOrigin(req, config)) {
    return withManagementCors(
      formatErrorResponse(
        403,
        "origin_rejected",
        "cross-origin management request blocked",
      ),
      req,
      config,
    );
  }
  const metricsRateDeny = metricsGate.commit();
  if (metricsRateDeny) {
    return withManagementCors(metricsRateDeny, req, config);
  }
  return withManagementCors(
    new Response(runtimeMetrics.prometheus(), {
      status: 200,
      headers: {
        "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
        "Cache-Control": "no-store",
      },
    }),
    req,
    config,
  );
}

export async function handleApiRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  url: URL,
  requestServer: Server<WsData>,
): Promise<Response> {
  const { config, listenPort, managementAuth, admission } = ctx;
  const desktop3pLibraryGet =
    url.pathname === "/api/claude-desktop/3p-library" && req.method === "GET";
  const provenanceGet =
    url.pathname === "/api/provenance" && req.method === "GET";
  const wrapManagement = (response: Response) => {
    const wrapped = withManagementCors(response, req, config);
    return desktop3pLibraryGet ? withNoStore(wrapped) : wrapped;
  };
  if (provenanceGet) {
    const provenanceAuthError = await requireManagementAuth(
      req,
      managementAuth,
      config,
    );
    const authenticated = provenanceAuthError === null;
    return wrapManagement(
      buildProvenanceResponse(
        config,
        listenPort,
        authenticated,
        managementAuth.available,
        req,
      ),
    );
  }
  const mgmtGate = admission.gate("management", req, requestServer);
  if (mgmtGate.preAuthDeny) return wrapManagement(mgmtGate.preAuthDeny);
  const authContext: ManagementAuthContext = {};
  const apiAuthError = await requireManagementAuth(
    req,
    managementAuth,
    config,
    authContext,
  );
  if (apiAuthError) {
    return wrapManagement(
      apiAuthError.status === 403
        ? apiAuthError
        : (mgmtGate.authFailed(apiAuthError) ?? apiAuthError),
    );
  }
  if (!isAllowedManagementOrigin(req, config)) {
    return wrapManagement(
      jsonResponse({ error: "cross-origin request blocked" }, 403, req, config),
    );
  }
  const mgmtRateDeny = mgmtGate.commit();
  if (mgmtRateDeny) return wrapManagement(mgmtRateDeny);
  const mgmtResponse = await handleManagementAPI(
    req,
    url,
    config,
    {},
    {
      listenPort,
      managementAuthAvailable: managementAuth.available,
      provenanceAuthenticated: true,
      oidcIdentity: authContext.oidcIdentity,
      principal: authContext.principal,
    },
  );
  if (mgmtResponse) return wrapManagement(mgmtResponse);
  return wrapManagement(
    formatErrorResponse(
      404,
      "not_found",
      `Unknown endpoint: ${req.method} ${url.pathname}`,
    ),
  );
}

export async function handleGuiFallbackRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  url: URL,
): Promise<Response> {
  const { config, managementAuth } = ctx;
  if (url.pathname === "/__opencodex_gui_session" && req.method === "GET") {
    const issued = await tryIssueGuiSession(req, config, managementAuth);
    if (issued.upstreamResponse) return issued.upstreamResponse;
    if (!issued.session) {
      return jsonResponse(
        { error: "GUI session unavailable" },
        403,
        req,
        config,
      );
    }
    return jsonResponse(issued.session, 200, req, config);
  }

  const wantsDashboardHtml =
    req.method === "GET" &&
    (url.pathname === "/" || !url.pathname.includes("."));
  const issuedGuiSession = wantsDashboardHtml
    ? await tryIssueGuiSession(req, config, managementAuth)
    : null;
  if (issuedGuiSession?.upstreamResponse) {
    return issuedGuiSession.upstreamResponse;
  }
  const guiSessionCandidate = issuedGuiSession?.session ?? null;
  if (
    wantsDashboardHtml &&
    !guiSessionCandidate &&
    oidcShouldChallengeDashboard(req)
  ) {
    return oidcDashboardChallengeResponse(req);
  }
  const guiFile = serveGuiFile(
    url.pathname,
    undefined,
    guiSessionCandidate ?? undefined,
  );
  if (guiFile) return guiFile;
  if (url.pathname === "/" && req.method === "GET") {
    return jsonResponse(rootFallbackPayload());
  }

  return withCors(
    formatErrorResponse(
      404,
      "not_found",
      `Unknown endpoint: ${req.method} ${url.pathname}`,
    ),
    req,
    config,
  );
}
