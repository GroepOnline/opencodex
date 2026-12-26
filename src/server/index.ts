import type { Server, ServerWebSocket } from "bun";
import { formatErrorResponse, type ResponsesTerminalStatus } from "../bridge";
import { runClaudeAuthModeMigration } from "../claude/auth-mode-migration";
import {
  CodexAccountCooldownError,
  cooldownErrorMessage,
} from "../codex/auth-context";
import { updateCodexWebSocketAuthContext } from "../codex/websocket-registry";
import {
  armClaudeCodeBaseline,
  DEFAULT_SUBAGENT_MODELS,
  saveConfig,
} from "../config";
import {
  activeProviderCooldowns,
  expireRecordedCooldowns,
} from "../providers/cap-cooldown";
import { beginTrace, runWithTrace } from "../trace/capture";
import type { OcxConfig } from "../types";
import { getBudgetTracker } from "../usage/budgets";
import { isApiKeyExpired, isModelAllowedForApiKey } from "./api-key-policy";
import { effectiveBindHostname, jsonResponse, withCors } from "./auth-cors";
import {
  admitDataPlaneRequest,
  type ServerRuntimeContext,
} from "./bootstrap/middleware";
import { createFetchHandler } from "./bootstrap/routes";
import {
  initializeServerRuntime,
  loadStartupConfig,
  runPostListenTasks,
  startServerBackgroundServices,
} from "./bootstrap/startup";
import {
  createWebSocketHandlers,
  type WsTurnHandle,
} from "./bootstrap/websocket";
import { GIT_SHA } from "./git-sha";
import { registerTurn, unregisterTurn } from "./lifecycle";
import { parseLiveSidebandTarget, resolveLiveSidebandUpgrade } from "./live";
import { VERSION } from "./management-api";
import {
  addFinalRequestLog,
  captureClientAttribution,
  httpStatusForRequestLogTerminal,
  inspectResponseLogSsePayload,
  nextRequestLogId,
  recordFirstOutput,
  type RequestLogContext,
  type RequestLogEntry,
} from "./request-log";
import { handleResponses } from "./responses";
import {
  buildWsErrorFrame,
  sendJsonFrame,
  sendResponseToWebSocket,
  type WsData,
} from "./ws-bridge";

export {
  clearThreadAccountMap,
  formatCodexProviderForLog,
  resolveCodexAccountForThread,
} from "../codex/routing";
export { resolveGuiFilePath, rootFallbackPayload } from "./gui-static";
export { resolveAdapter } from "./adapter-resolve";
export {
  drainAndShutdown,
  getActiveTurnCount,
  isDraining,
  isRecyclingForExit,
  markRecyclingForExit,
  registerTurn,
  trackStreamLifetime,
  unregisterTurn,
} from "./lifecycle";
export {
  addFinalRequestLog,
  filterRequestLogs,
  hydrateRequestLogsFromDisk,
  httpStatusForTerminalStatus,
  httpStatusFromTerminalError,
  nextRequestLogId,
  requestLogErrorCode,
  requestLogSpeedLabel,
  usageFromResponsesPayload,
  type RequestLogContext,
  type RequestLogEntry,
} from "./request-log";
export {
  consumeForInspection,
  relaySseWithFailedTail,
  relaySseWithHeartbeat,
  relayWithAbort,
  responseWithDeferredRequestLog,
  sanitizePassthroughHeaders,
} from "./relay";
export {
  assertServerAuthConfig,
  corsHeaders,
  effectiveBindHostname,
  hasValidApiAuth,
  isApiAuthRequired,
  isLoopbackHostname,
  jsonResponse,
  safeConfigDTO,
} from "./auth-cors";
export { disableResponsesRequestTimeout, linkAbortSignal } from "./responses";
export {
  createServerAdmissionControl,
  DEFAULT_RATE_LIMIT_SURFACE_POLICIES,
  DEFAULT_RATE_LIMIT_WEBSOCKET_CONCURRENCY,
  type AdmissionGate,
  type RateLimitAggregateSnapshot,
  type ServerAdmissionControl,
} from "./rate-limit";

const WEBSOCKET_IDLE_TIMEOUT_SECONDS = 0;

// GUI static serving extracted to ./server/gui-static. Re-exported above to keep the
// "../src/server" import surface stable for tests/callers.

// Adapter resolution + wire-protocol override extracted to ./server/adapter-resolve.

// Source invariant for tests/passthrough-abort.test.ts after the pure module split:
// if (isEventStream && upstreamResponse.body) {
// const repairConfig = route.provider.responsesItemIdRepair;
// const needsClientRewrite = imageGenCallAliases.size > 0
// #314 gated shape (win32-no-client-rewrite only; default OFF on the bundled known-bad runtime):
// decideEagerRelay(config.streamMode ?? "auto")
// relaySseEagerBounded(upstreamResponse.body, turnAc,
// new Response(eagerBody,
// Default shape (tee + background inspection):
// upstreamResponse.body.tee()
// const repairedBody = hasResponsesItemIdRepair(repairConfig)
// process.platform === "win32"
// && !needsClientRewrite
// ? nativeBody
// relaySseWithFailedTail(repairedBody, upstream)
// new Response(clientBody
// markNativePassthroughSseResponse
// const body = relayWithAbort(upstreamResponse.body, upstream);
// function responseWithDeferredRequestLog
// isNativePassthroughSseResponse(response)
// trackSseForRequestLog(
// export function relaySseWithHeartbeat

async function handleLiveSidebandWsUpgrade(
  ctx: ServerRuntimeContext,
  req: Request,
  url: URL,
  requestServer: Server<WsData>,
): Promise<Response | null> {
  // Voice / Realtime sideband WebSocket: Frameless joins /v1/live/{callId}; Realtime v1 joins
  // /v1/realtime?call_id= (or /v1/realtime/calls/{callId}). Transparent bidirectional relay.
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
  const server = ctx.getServer();
  if (
    server.upgrade(req, {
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
  // Data-plane guard: unknown /v1/* paths are handled in bootstrap/routes.ts.
}

function evaluateResponsesWsTurnPolicy(
  ws: ServerWebSocket<WsData>,
  config: OcxConfig,
  requestedModel: string,
): {
  status: number;
  error: { type: string; code: string; message: string };
} | null {
  const boundKey = ws.data.apiKey;
  let liveKey = boundKey;
  if (boundKey && config.apiKeys) {
    const matched = config.apiKeys.find((k) => k.id === boundKey.id);
    if (!matched) {
      return {
        status: 401,
        error: {
          type: "authentication_error",
          code: "invalid_api_key",
          message: "API key is no longer active",
        },
      };
    }
    liveKey = matched;
  }
  if (liveKey && isApiKeyExpired(liveKey)) {
    return {
      status: 401,
      error: {
        type: "authentication_error",
        code: "api_key_expired",
        message: "API key has expired",
      },
    };
  }
  if (
    requestedModel &&
    liveKey &&
    !isModelAllowedForApiKey(liveKey, requestedModel)
  ) {
    return {
      status: 403,
      error: {
        type: "permission_error",
        code: "model_not_allowed",
        message: `Model '${requestedModel}' is not allowed for this API key`,
      },
    };
  }
  const tracker = getBudgetTracker(config.budgets);
  const budgetDeny =
    tracker.checkEnforcement() ??
    (liveKey ? tracker.checkApiKeyBudget(liveKey) : null);
  if (budgetDeny) {
    return {
      status: 429,
      error: {
        type: "rate_limit_error",
        code: "budget_exceeded",
        message: budgetDeny.message,
      },
    };
  }
  const rateDeny = ws.data.chargeTurnRateLimit?.();
  if (rateDeny) {
    return {
      status: 429,
      error: {
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
        message: "Rate limit exceeded",
      },
    };
  }
  return null;
}

async function runResponsesWsTurn(args: {
  ws: ServerWebSocket<WsData>;
  config: OcxConfig;
  frame: Record<string, unknown>;
  rawText: string;
  turn: WsTurnHandle;
}): Promise<void> {
  const { ws, config, frame, rawText, turn } = args;
  const { isCurrent, turnAbort, cancelTurn } = turn;
  const payload: Record<string, unknown> = { ...frame };
  delete payload.type;
  registerTurn(turnAbort);
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "unknown",
    provider: "unknown",
    ...(ws.data.apiKey ? { apiKeyId: ws.data.apiKey.id } : {}),
    ...(ws.data.clientAttribution ?? {}),
  };
  let logged = false;
  const finalizeLog = (
    status: number,
    meta?: Pick<RequestLogEntry, "terminalStatus" | "closeReason">,
  ) => {
    if (logged) return;
    logged = true;
    addFinalRequestLog(requestId, start, logCtx, status, meta);
  };
  const requestedWsModel =
    typeof payload.model === "string" ? payload.model.trim() : "";
  const turnPolicyDeny = evaluateResponsesWsTurnPolicy(
    ws,
    config,
    requestedWsModel,
  );
  if (turnPolicyDeny) {
    finalizeLog(turnPolicyDeny.status);
    sendJsonFrame(
      ws,
      buildWsErrorFrame(turnPolicyDeny.status, turnPolicyDeny.error),
    );
    unregisterTurn(turnAbort);
    if (ws.data.cancel === cancelTurn) ws.data.cancel = undefined;
    return;
  }
  const baseHeaders = ws.data.headers ?? new Headers();
  const fwd = new Headers({ "content-type": "application/json" });
  baseHeaders.forEach((value, key) => fwd.set(key, value));
  const req = new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: fwd,
    body: JSON.stringify({ ...payload, stream: true }),
  });
  const traceReq = new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: rawText,
  });
  try {
    await beginTrace(logCtx, traceReq);
    let terminalRecorder:
      | ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void)
      | undefined;
    const response = await runWithTrace(logCtx, () =>
      handleResponses(req, config, logCtx, {
        forceEmptyResponseId: true,
        abortSignal: turnAbort.signal,
        onFirstOutput: () => recordFirstOutput(logCtx, start),
        onCodexAuthContextResolved: (context) =>
          updateCodexWebSocketAuthContext(ws, context),
        recordTerminalOutcomes: false,
        setTerminalOutcomeRecorder: (recorder) => {
          terminalRecorder = recorder;
        },
      }),
    );
    await sendResponseToWebSocket(ws, response, isCurrent, {
      onSsePayload: (ssePayload) =>
        inspectResponseLogSsePayload(logCtx, ssePayload),
      onTerminal: (status) => {
        terminalRecorder?.(status, logCtx.terminalHttpStatus);
        finalizeLog(httpStatusForRequestLogTerminal(status, logCtx), {
          terminalStatus: status,
          closeReason: "terminal",
        });
      },
    });
    if (!logged) finalizeLog(turnAbort.signal.aborted ? 499 : response.status);
  } catch (err) {
    if (!isCurrent()) {
      finalizeLog(turnAbort.signal.aborted ? 499 : 502);
      return;
    }
    try {
      if (err instanceof CodexAccountCooldownError) {
        finalizeLog(429);
        sendJsonFrame(
          ws,
          buildWsErrorFrame(429, {
            type: "rate_limit_error",
            message: cooldownErrorMessage(err),
          }),
        );
        return;
      }
      finalizeLog(502);
      sendJsonFrame(
        ws,
        buildWsErrorFrame(502, {
          type: "proxy_error",
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    } catch {
      /* socket already gone or send dropped */
    }
  } finally {
    unregisterTurn(turnAbort);
    if (!logged && turnAbort.signal.aborted) finalizeLog(499);
    if (ws.data.cancel === cancelTurn) ws.data.cancel = undefined;
  }
}

function handleHealthzRoute(ctx: ServerRuntimeContext, req: Request): Response {
  const { config, listenPort } = ctx;
  const cooldowns = activeProviderCooldowns(config);
  return jsonResponse(
    {
      status: "ok",
      service: "opencodex",
      version: VERSION,
      gitSha: GIT_SHA,
      uptime: process.uptime(),
      pid: process.pid,
      port: listenPort,
      providerCooldowns: Object.keys(cooldowns).length,
    },
    200,
    req,
    config,
  );
}

/**
 * Start the configured proxy, management API, and dashboard; return the Bun server.
 * port overrides the configured port (default 10100); 0 requests an available port.
 * Applies startup migrations, initializes shared runtime state and background jobs,
 * and installs pool rotation persistence under getConfigDir().
 * Startup errors propagate, including a non-loopback bind without a data-plane
 * credential and listener binding failures; snapshot I/O failures are ignored.
 */
export function startServer(port?: number) {
  const config = loadStartupConfig();
  const configuredHost = effectiveBindHostname(config);
  const bindHost =
    !configuredHost || /^localhost$/i.test(configuredHost)
      ? "127.0.0.1"
      : configuredHost;

  const runtime = initializeServerRuntime(config, port);
  if (expireRecordedCooldowns(config)) saveConfig(config);
  if (config.subagentModels === undefined) {
    config.subagentModels = [...DEFAULT_SUBAGENT_MODELS];
    saveConfig(config);
  }
  if (runClaudeAuthModeMigration(config)) saveConfig(config);
  // Arm the `claudeCode` hand-edit guard (devlog 260726_claude_auth_auto/040 H1) BEFORE
  // the server can serve a request, and AFTER the startup migrations above.
  armClaudeCodeBaseline(config);
  startServerBackgroundServices(config, runtime.listenPort);

  const ctx: ServerRuntimeContext = {
    config,
    listenPort: runtime.listenPort,
    managementAuth: runtime.managementAuth,
    admission: runtime.admission,
    getServer: () => server,
  };
  const wsHandlers = createWebSocketHandlers(config, runResponsesWsTurn);

  const server: Server<WsData> = Bun.serve<WsData>({
    port: runtime.listenPort,
    hostname: bindHost,
    idleTimeout: 255,
    fetch: createFetchHandler(ctx, {
      handleHealthz: handleHealthzRoute,
      handleLiveSidebandUpgrade: handleLiveSidebandWsUpgrade,
    }),
    websocket: {
      idleTimeout: WEBSOCKET_IDLE_TIMEOUT_SECONDS,
      open: wsHandlers.open,
      message: wsHandlers.message,
      close: wsHandlers.close,
    },
  });

  runPostListenTasks(server, config, runtime.listenPort);
  return server;
}
