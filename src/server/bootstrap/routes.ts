import type { Server } from "bun";
import { formatErrorResponse } from "../../bridge";
import { markActivity } from "../../lib/sidecar-tracker";
import { withCors } from "../auth-cors";
import type { WsData } from "../ws-bridge";
import { dispatchDataPlaneHttpRoute } from "./data-plane-routes";
import {
  handleApiRoute,
  handleGuiFallbackRoute,
  handleMetricsRoute,
  handleOidcRoute,
} from "./management-routes";
import {
  handleOptionsPreflight,
  type ServerRuntimeContext,
} from "./middleware";
import {
  handleDesktop3pLibraryRoute,
  handleModelsRoute,
} from "./models-routes";
import { handleResponsesWsUpgrade } from "./ws-upgrade-routes";

export type HealthzHandler = (
  ctx: ServerRuntimeContext,
  req: Request,
) => Response;

export type LiveSidebandUpgradeHandler = (
  ctx: ServerRuntimeContext,
  req: Request,
  url: URL,
  requestServer: Server<WsData>,
) => Promise<Response | null>;

export function createFetchHandler(
  ctx: ServerRuntimeContext,
  handlers: {
    handleHealthz: HealthzHandler;
    handleLiveSidebandUpgrade: LiveSidebandUpgradeHandler;
  },
) {
  return async function fetch(
    req: Request,
    requestServer: Server<WsData>,
  ): Promise<Response> {
    const url = new URL(req.url);
    markActivity(`${req.method} ${url.pathname}`);

    if (req.method === "OPTIONS") {
      return handleOptionsPreflight(req, url, ctx.config);
    }

    if (
      url.pathname === "/v1/responses" &&
      req.headers.get("upgrade")?.toLowerCase() === "websocket"
    ) {
      return handleResponsesWsUpgrade(ctx, req, requestServer);
    }

    if (url.pathname === "/healthz" && req.method === "GET") {
      return handlers.handleHealthz(ctx, req);
    }

    const oidcResponse = await handleOidcRoute(req, url);
    if (oidcResponse) return oidcResponse;

    if (url.pathname === "/metrics" && req.method === "GET") {
      return handleMetricsRoute(ctx, req, requestServer);
    }

    if (url.pathname.startsWith("/api/")) {
      return handleApiRoute(ctx, req, url, requestServer);
    }

    if (url.pathname === "/v1/models" && req.method === "GET") {
      return handleModelsRoute(ctx, req, url, requestServer);
    }

    if (
      url.pathname === "/v1/claude-desktop-3p-library" &&
      req.method === "GET"
    ) {
      return handleDesktop3pLibraryRoute(ctx, req, requestServer);
    }

    const dataPlaneResponse = await dispatchDataPlaneHttpRoute(
      ctx,
      req,
      url,
      requestServer,
    );
    if (dataPlaneResponse) return dataPlaneResponse;

    const liveSidebandResponse = await handlers.handleLiveSidebandUpgrade(
      ctx,
      req,
      url,
      requestServer,
    );
    if (liveSidebandResponse !== null) return liveSidebandResponse;

    if (url.pathname.startsWith("/v1/")) {
      return withCors(
        formatErrorResponse(
          404,
          "not_found",
          `Unknown endpoint: ${req.method} ${url.pathname}`,
        ),
        req,
        ctx.config,
      );
    }

    return handleGuiFallbackRoute(ctx, req, url);
  };
}
