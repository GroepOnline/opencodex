import type { Server } from "bun";
import { formatErrorResponse } from "../../bridge";
import { websocketsEnabled } from "../../config";
import {
  isAllowedRequestOrigin,
  resolveRequestDataPlaneCredential,
  withCors,
} from "../auth-cors";
import { isDraining } from "../lifecycle";
import { parseLiveSidebandTarget, resolveLiveSidebandUpgrade } from "../live";
import {
  addFinalRequestLog,
  captureClientAttribution,
  nextRequestLogId,
  type RequestLogContext,
} from "../request-log";
import { selectForwardHeaders, type WsData } from "../ws-bridge";
import {
  admitDataPlaneRequest,
  budgetBlockResponse,
  drainingResponse,
  type ServerRuntimeContext,
} from "./middleware";

export function handleResponsesWsUpgrade(
  ctx: ServerRuntimeContext,
  req: Request,
  requestServer: Server<WsData>,
): Response {
  const { config, admission } = ctx;
  if (isDraining()) {
    return drainingResponse(req, config);
  }
  const wsGate = admission.gate("responses-websocket", req, requestServer);
  if (wsGate.preAuthDeny) return withCors(wsGate.preAuthDeny, req, config);
  const authResult = resolveRequestDataPlaneCredential(
    req,
    config,
    "responses",
    () =>
      formatErrorResponse(
        401,
        "authentication_error",
        "opencodex API key required",
      ),
  );
  if (!authResult.ok) {
    return withCors(
      wsGate.authFailed(authResult.response) ?? authResult.response,
      req,
      config,
    );
  }
  const apiKey =
    authResult.credential?.kind === "api_key"
      ? authResult.credential.entry
      : undefined;
  if (!isAllowedRequestOrigin(req, config)) {
    return withCors(
      formatErrorResponse(
        403,
        "origin_rejected",
        "WebSocket upgrade blocked: non-local Origin",
      ),
      req,
      config,
    );
  }
  if (!websocketsEnabled(config)) {
    return withCors(
      formatErrorResponse(
        426,
        "upgrade_required",
        "Responses WebSocket transport is disabled; use HTTP",
      ),
      req,
      config,
    );
  }
  const wsBudgetDeny = budgetBlockResponse(req, config, "openai", apiKey);
  if (wsBudgetDeny) return wsBudgetDeny;
  const wsRateDeny = wsGate.commit();
  if (wsRateDeny) return withCors(wsRateDeny, req, config);
  const wsReservation = wsGate.reserveConcurrency();
  if (wsReservation instanceof Response) {
    return withCors(wsReservation, req, config);
  }
  if (
    ctx.getServer().upgrade(req, {
      data: {
        headers: selectForwardHeaders(req.headers),
        clientAttribution: captureClientAttribution(req, requestServer),
        ...(apiKey ? { apiKey } : {}),
        rateLimitRelease: wsReservation.release,
        chargeTurnRateLimit: () =>
          admission.gate("responses-websocket", req, requestServer).commit(),
      },
    })
  ) {
    return undefined as unknown as Response;
  }
  wsReservation.release();
  return withCors(
    formatErrorResponse(426, "upgrade_required", "WebSocket upgrade failed"),
    req,
    config,
  );
}

export async function handleLiveSidebandWsUpgrade(
  ctx: ServerRuntimeContext,
  req: Request,
  url: URL,
  requestServer: Server<WsData>,
): Promise<Response | null> {
  if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return null;
  const liveSidebandTarget = parseLiveSidebandTarget(
    url.pathname,
    url.searchParams,
  );
  if (!liveSidebandTarget) return null;

  const { config } = ctx;
  const admitted = admitDataPlaneRequest(ctx, req, requestServer, {
    surface: "live",
    authMode: "api",
    checkDraining: true,
    budget: "openai",
    originMessage: "WebSocket upgrade blocked: non-local Origin",
  });
  if (!admitted.ok) return admitted.response;

  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "gpt-live",
    provider: "unknown",
    ...(admitted.apiKey ? { apiKeyId: admitted.apiKey.id } : {}),
    ...captureClientAttribution(req, requestServer),
  };
  const resolved = await resolveLiveSidebandUpgrade(
    req,
    config,
    logCtx,
    liveSidebandTarget,
  );
  if (resolved instanceof Response) {
    addFinalRequestLog(requestId, start, logCtx, resolved.status);
    return withCors(resolved, req, config);
  }
  const sidebandReservation = admitted.gate.reserveConcurrency();
  if (sidebandReservation instanceof Response) {
    addFinalRequestLog(requestId, start, logCtx, 429);
    return withCors(sidebandReservation, req, config);
  }
  if (
    ctx.getServer().upgrade(req, {
      data: {
        kind: "live-sideband",
        liveUpstreamUrl: resolved.upstreamWsUrl,
        liveUpstreamHeaders: resolved.headers,
        livePending: [],
        liveOpened: false,
        rateLimitRelease: sidebandReservation.release,
      } satisfies WsData,
    })
  ) {
    addFinalRequestLog(requestId, start, logCtx, 101);
    return undefined as unknown as Response;
  }
  sidebandReservation.release();
  addFinalRequestLog(requestId, start, logCtx, 426);
  return withCors(
    formatErrorResponse(426, "upgrade_required", "WebSocket upgrade failed"),
    req,
    config,
  );
}
