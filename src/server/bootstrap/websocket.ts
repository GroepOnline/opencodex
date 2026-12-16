import type { ServerWebSocket } from "bun";
import type { ResponsesTerminalStatus } from "../../bridge";
import {
  CodexAccountCooldownError,
  cooldownErrorMessage,
} from "../../codex/auth-context";
import {
  registerCodexWebSocket,
  unregisterCodexWebSocket,
  updateCodexWebSocketAuthContext,
} from "../../codex/websocket-registry";
import { markActivity } from "../../lib/sidecar-tracker";
import { beginTrace, runWithTrace } from "../../trace/capture";
import type { OcxConfig } from "../../types";
import { getBudgetTracker } from "../../usage/budgets";
import { registerTurn, unregisterTurn } from "../lifecycle";
import { logLiveSidebandFrame } from "../live";
import {
  addFinalRequestLog,
  httpStatusForRequestLogTerminal,
  inspectResponseLogSsePayload,
  nextRequestLogId,
  recordFirstOutput,
  type RequestLogContext,
  type RequestLogEntry,
} from "../request-log";
import { handleResponses } from "../responses";
import {
  buildWarmupCompletionFrames,
  buildWsErrorFrame,
  sendJsonFrame,
  sendResponseToWebSocket,
  sendTextFrame,
  type WsData,
} from "../ws-bridge";

const MAX_WS_FRAME_BYTES = 50 * 1024 * 1024;
const WEBSOCKET_IDLE_TIMEOUT_SECONDS = 0;
const LIVE_SIDEBAND_PENDING_MAX = 32;

function closeLiveSideband(
  ws: ServerWebSocket<WsData>,
  code = 1000,
  reason = "",
): void {
  try {
    ws.data.liveUpstream?.close(code, reason);
  } catch {
    /* upstream already gone */
  }
  ws.data.liveUpstream = undefined;
  ws.data.livePending = undefined;
  try {
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      ws.close(code, reason);
    }
  } catch {
    /* client already gone */
  }
}

function attachLiveSidebandUpstream(ws: ServerWebSocket<WsData>): void {
  const url = ws.data.liveUpstreamUrl;
  if (!url) {
    closeLiveSideband(ws, 1011, "missing upstream");
    return;
  }
  let upstream: WebSocket;
  try {
    upstream = new WebSocket(url, {
      headers: ws.data.liveUpstreamHeaders ?? {},
    } as unknown as string[]);
  } catch {
    closeLiveSideband(ws, 1011, "upstream connect failed");
    return;
  }
  ws.data.liveUpstream = upstream;
  ws.data.cancel = () => {
    try {
      upstream.close(1000, "client closed");
    } catch {
      /* ignore */
    }
  };

  upstream.addEventListener("open", () => {
    ws.data.liveOpened = true;
    const pending = ws.data.livePending ?? [];
    ws.data.livePending = undefined;
    for (const frame of pending) {
      try {
        upstream.send(frame);
      } catch {
        closeLiveSideband(ws, 1011, "upstream send failed");
        return;
      }
    }
  });
  upstream.addEventListener("message", (event) => {
    try {
      logLiveSidebandFrame("u2c", event.data);
      if (typeof event.data === "string") ws.send(event.data);
      else if (event.data instanceof ArrayBuffer) ws.send(event.data);
      else if (ArrayBuffer.isView(event.data)) {
        ws.send(
          event.data.buffer.slice(
            event.data.byteOffset,
            event.data.byteOffset + event.data.byteLength,
          ),
        );
      } else ws.send(event.data as Buffer);
    } catch {
      closeLiveSideband(ws, 1011, "client send failed");
    }
  });
  upstream.addEventListener("close", (event) => {
    try {
      ws.close(event.code || 1000, event.reason || "");
    } catch {
      /* ignore */
    }
    ws.data.liveUpstream = undefined;
  });
  upstream.addEventListener("error", () => {
    closeLiveSideband(ws, 1011, "upstream error");
  });
}

function handleLiveSidebandMessage(
  ws: ServerWebSocket<WsData>,
  raw: string | Buffer,
  config: OcxConfig,
): void {
  if (getBudgetTracker(config.budgets).checkEnforcement()) {
    closeLiveSideband(ws, 1008, "budget_exceeded");
    return;
  }
  logLiveSidebandFrame("c2u", raw);
  const upstream = ws.data.liveUpstream;
  if (
    !upstream ||
    upstream.readyState === WebSocket.CONNECTING ||
    !ws.data.liveOpened
  ) {
    const pending = ws.data.livePending ?? (ws.data.livePending = []);
    if (pending.length >= LIVE_SIDEBAND_PENDING_MAX) {
      closeLiveSideband(ws, 1009, "too many pending frames");
      return;
    }
    pending.push(raw);
    return;
  }
  if (upstream.readyState !== WebSocket.OPEN) {
    closeLiveSideband(ws, 1011, "upstream not open");
    return;
  }
  try {
    upstream.send(raw);
  } catch {
    closeLiveSideband(ws, 1011, "upstream send failed");
  }
}

export type WsTurnHandle = ReturnType<typeof beginWsTurn>;

export function beginWsTurn(ws: ServerWebSocket<WsData>) {
  ws.data.cancel?.();
  const turnId = (ws.data.turnId ?? 0) + 1;
  ws.data.turnId = turnId;
  const isCurrent = () => ws.data.turnId === turnId;
  const turnAbort = new AbortController();
  const cancelTurn = () => {
    turnAbort.abort("websocket turn superseded or closed");
  };
  ws.data.cancel = cancelTurn;
  updateCodexWebSocketAuthContext(ws, undefined);
  return { isCurrent, turnAbort, cancelTurn };
}

export type ResponsesWsTurnRunner = (
  ws: ServerWebSocket<WsData>,
  config: OcxConfig,
  frame: Record<string, unknown>,
  rawText: string,
  turn: WsTurnHandle,
) => Promise<void>;

function handleResponsesWsMessage(
  ws: ServerWebSocket<WsData>,
  raw: string | Buffer,
  config: OcxConfig,
  runTurn: ResponsesWsTurnRunner,
): void {
  const rawBytes =
    typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength;
  if (rawBytes > MAX_WS_FRAME_BYTES) {
    sendJsonFrame(
      ws,
      buildWsErrorFrame(413, {
        type: "invalid_request_error",
        message: "WebSocket response.create frame is too large",
      }),
    );
    ws.close(1009, "message too large");
    return;
  }
  const rawText = typeof raw === "string" ? raw : raw.toString();
  let frame: Record<string, unknown>;
  try {
    frame = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    return;
  }
  if (frame.type === "response.processed") return;
  if (frame.type !== "response.create") return;
  markActivity("ws response.create");

  if (frame.generate === false) {
    const { isCurrent, cancelTurn } = beginWsTurn(ws);
    for (const payload of buildWarmupCompletionFrames(frame)) {
      if (!isCurrent()) return;
      sendTextFrame(ws, payload);
    }
    if (ws.data.cancel === cancelTurn) ws.data.cancel = undefined;
    return;
  }

  const budgetDecision = getBudgetTracker(config.budgets).checkEnforcement();
  if (budgetDecision) {
    const start = Date.now();
    const requestId = nextRequestLogId(start);
    const logCtx: RequestLogContext = {
      model: typeof frame.model === "string" ? frame.model : "unknown",
      provider: "unknown",
      ...(ws.data.clientAttribution ?? {}),
    };
    addFinalRequestLog(requestId, start, logCtx, 429);
    try {
      sendJsonFrame(
        ws,
        buildWsErrorFrame(
          429,
          {
            type: "rate_limit_error",
            code: "budget_exceeded",
            message: budgetDecision.message,
            budget_type: budgetDecision.type,
            threshold: budgetDecision.threshold,
            actual: budgetDecision.actual,
          },
          new Headers({
            "Retry-After": String(budgetDecision.retryAfterSec),
          }),
        ),
      );
    } catch {
      /* socket already gone or send dropped */
    }
    return;
  }

  const turn = beginWsTurn(ws);
  void runTurn(ws, config, frame, rawText, turn);
}

export function createWebSocketHandlers(
  config: OcxConfig,
  runTurn: ResponsesWsTurnRunner,
) {
  return {
    open(ws: ServerWebSocket<WsData>) {
      if (ws.data.kind === "live-sideband") {
        attachLiveSidebandUpstream(ws);
        return;
      }
      registerCodexWebSocket(ws);
    },
    message(ws: ServerWebSocket<WsData>, raw: string | Buffer) {
      if (ws.data.kind === "live-sideband") {
        handleLiveSidebandMessage(ws, raw, config);
        return;
      }
      handleResponsesWsMessage(ws, raw, config, runTurn);
    },
    close(ws: ServerWebSocket<WsData>) {
      ws.data.rateLimitRelease?.();
      if (ws.data.kind === "live-sideband") {
        ws.data.cancel?.();
        ws.data.liveUpstream = undefined;
        return;
      }
      unregisterCodexWebSocket(ws);
      ws.data.cancel?.();
    },
  };
}
