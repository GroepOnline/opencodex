import {
  formatErrorResponse,
  type ResponsesTerminalStatus,
} from "../../bridge";
import { recordSubagentQuotaFailureForThreadSpawn } from "../../codex/subagent-model-fallback";
import {
  readBoundedErrorText,
  readCappedResponseText,
  UPSTREAM_SUCCESS_BODY_MAX_BYTES,
  UpstreamBodyTooLargeError,
} from "../../lib/bounded-body";
import { decideEagerRelay } from "../../lib/bun-stream-caps";
import type { RouteResult } from "../../router";
import type { OcxConfig } from "../../types";
import { registerTurn, unregisterTurn } from "../lifecycle";
import {
  consumeForInspection,
  consumeForResponseLogMetadata,
  createSseInspector,
  markNativePassthroughSseResponse,
  relaySseWithFailedTail,
} from "../relay";
import { relaySseEagerBounded } from "../relay-eager";
import { inspectResponseLogJson, type RequestLogContext } from "../request-log";
import {
  createImageGenCallRestoreRewrite,
  restoreImageGenCallsInJson,
} from "../responses-image-gen-repair";
import {
  createResponsesItemIdPayloadRewrite,
  hasResponsesItemIdRepair,
} from "../responses-item-id-repair";
import {
  composeSsePayloadRewrites,
  relaySseWithPayloadRewrite,
} from "../sse-payload-rewrite";
import { consumeComboFailure } from "./error-responses";
import {
  formatPassthroughUpstreamError,
  relayUnreadPassthroughUpstreamError,
} from "./passthrough-error";
import { linkAbortSignal, type HandleResponsesOptions } from "./types";

export function buildPassthroughTerminalReporter(args: {
  req: Request;
  config: OcxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  terminalRecorder?: (
    status: ResponsesTerminalStatus,
    httpStatusOverride?: number,
  ) => void;
  subagentQuotaFailureModel: string;
  subagentFallbackAccountId: string | null;
}) {
  const {
    req,
    config,
    logCtx,
    options,
    terminalRecorder,
    subagentQuotaFailureModel,
    subagentFallbackAccountId,
  } = args;
  return (status: ResponsesTerminalStatus, httpStatusOverride?: number) => {
    terminalRecorder?.(status, httpStatusOverride);
    if (status === "failed") {
      const quotaFailureMessage =
        httpStatusOverride === 429 ||
        httpStatusOverride === 402 ||
        logCtx.terminalHttpStatus === 429 ||
        logCtx.terminalHttpStatus === 402
          ? (httpStatusOverride ?? logCtx.terminalHttpStatus)
          : undefined;
      if (quotaFailureMessage !== undefined) {
        recordSubagentQuotaFailureForThreadSpawn(
          req.headers,
          subagentQuotaFailureModel,
          quotaFailureMessage,
          config,
          subagentFallbackAccountId,
        );
      }
    }
    options.onNativePassthroughTerminal?.(status);
  };
}

export async function handlePassthroughNonOkResponse(args: {
  upstreamResponse: Response;
  headers: Headers;
  upstream: AbortController;
  options: HandleResponsesOptions;
}): Promise<Response> {
  const { upstreamResponse, headers, upstream, options } = args;
  if (options.comboAttempt) {
    const failure = await consumeComboFailure(
      upstreamResponse,
      options.abortSignal,
    );
    options.onConsumedComboFailure?.(failure);
    return failure.response;
  }
  let relayBody: ReadableStream<Uint8Array> | null = null;
  let inspection = upstreamResponse;
  if (upstreamResponse.body) {
    const [probe, relay] = upstreamResponse.body.tee();
    relayBody = relay;
    inspection = new Response(probe, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers,
    });
  }
  const errorText = await readBoundedErrorText(inspection, upstream.signal);
  if (errorText === undefined && relayBody) {
    return relayUnreadPassthroughUpstreamError(
      upstreamResponse.status,
      upstreamResponse.statusText,
      relayBody,
      { headers },
    );
  }
  void relayBody?.cancel().catch(() => {});
  return formatPassthroughUpstreamError(
    upstreamResponse.status,
    errorText ?? "",
    {
      statusText: upstreamResponse.statusText,
      headers,
    },
  );
}

export function handlePassthroughSseResponse(args: {
  req: Request;
  config: OcxConfig;
  route: RouteResult;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  upstream: AbortController;
  upstreamResponse: Response;
  headers: Headers;
  imageGenCallAliases: Map<string, { namespace: string; name: string }>;
  recordTerminalOutcomes: boolean;
  terminalRecorder?: (
    status: ResponsesTerminalStatus,
    httpStatusOverride?: number,
  ) => void;
  rememberPassthroughResponse?: (response: {
    id?: unknown;
    output?: unknown;
    status?: unknown;
  }) => void;
  subagentQuotaFailureModel: string;
  subagentFallbackAccountId: string | null;
}): Response {
  const {
    req,
    config,
    route,
    logCtx,
    options,
    upstream,
    upstreamResponse,
    headers,
    imageGenCallAliases,
    recordTerminalOutcomes,
    terminalRecorder,
    rememberPassthroughResponse,
    subagentQuotaFailureModel,
    subagentFallbackAccountId,
  } = args;
  const repairConfig = route.provider.responsesItemIdRepair;
  const needsClientRewrite =
    imageGenCallAliases.size > 0 || hasResponsesItemIdRepair(repairConfig);
  const winNoClientRewrite =
    process.platform === "win32" && !needsClientRewrite;
  const eagerDecision = winNoClientRewrite
    ? decideEagerRelay(config.streamMode ?? "auto")
    : null;
  const reportNativeTerminal = recordTerminalOutcomes
    ? buildPassthroughTerminalReporter({
        req,
        config,
        logCtx,
        options,
        terminalRecorder,
        subagentQuotaFailureModel,
        subagentFallbackAccountId,
      })
    : undefined;

  if (eagerDecision?.useEagerRelay) {
    const turnAc = new AbortController();
    linkAbortSignal(upstream, turnAc.signal);
    registerTurn(turnAc);
    const inspector = createSseInspector({
      onTerminal: reportNativeTerminal,
      logCtx,
      onCompletedResponse: rememberPassthroughResponse,
      onFirstOutput: options.onFirstOutput,
    });
    const eagerBody = relaySseEagerBounded(upstreamResponse.body!, turnAc, {
      inspectChunk: (chunk) => inspector.feed(chunk),
      finishInspection: () => inspector.finish(),
      sawTerminal: () => inspector.reported(),
      onSynthetic: (kind) => {
        if (!reportNativeTerminal) return;
        if (kind === "incomplete") {
          logCtx.terminalSource = "synthetic";
          reportNativeTerminal("incomplete");
        } else {
          logCtx.transportPhase = "mid_stream";
          logCtx.terminalSource = "synthetic";
          reportNativeTerminal("failed", 502);
        }
      },
      onClientCancel: () => options.onNativePassthroughCancel?.(),
      onDone: () => unregisterTurn(turnAc),
    });
    if (!headers.has("content-type")) {
      headers.set("content-type", "text/event-stream");
    }
    return markNativePassthroughSseResponse(
      new Response(eagerBody, {
        status: upstreamResponse.status,
        headers,
      }),
    );
  }

  const [nativeBody, inspectBody] = upstreamResponse.body!.tee();
  const turnAc = new AbortController();
  linkAbortSignal(upstream, turnAc.signal);
  registerTurn(turnAc);
  if (reportNativeTerminal) {
    consumeForInspection(
      inspectBody,
      reportNativeTerminal,
      turnAc.signal,
      () => unregisterTurn(turnAc),
      logCtx,
      () => options.onNativePassthroughCancel?.(),
      rememberPassthroughResponse,
      options.onFirstOutput,
    );
  } else {
    consumeForResponseLogMetadata(
      inspectBody,
      logCtx,
      turnAc.signal,
      () => unregisterTurn(turnAc),
      rememberPassthroughResponse,
      options.onFirstOutput,
    );
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", "text/event-stream");
  }
  const payloadRewrites = [
    createImageGenCallRestoreRewrite(imageGenCallAliases),
    hasResponsesItemIdRepair(repairConfig)
      ? createResponsesItemIdPayloadRewrite(repairConfig!)
      : undefined,
  ].filter(
    (rewrite): rewrite is NonNullable<typeof rewrite> => rewrite !== undefined,
  );
  const rewrittenBody =
    payloadRewrites.length > 0
      ? relaySseWithPayloadRewrite(
          nativeBody,
          composeSsePayloadRewrites(...payloadRewrites),
        )
      : nativeBody;
  const clientBody =
    process.platform === "win32" && !needsClientRewrite
      ? nativeBody
      : relaySseWithFailedTail(rewrittenBody, upstream);
  return markNativePassthroughSseResponse(
    new Response(clientBody, {
      status: upstreamResponse.status,
      headers,
    }),
  );
}

export async function handlePassthroughJsonResponse(args: {
  upstreamResponse: Response;
  upstream: AbortController;
  headers: Headers;
  logCtx: RequestLogContext;
  imageGenCallAliases: Map<string, { namespace: string; name: string }>;
  rememberPassthroughResponse?: (response: {
    id?: unknown;
    output?: unknown;
    status?: unknown;
  }) => void;
}): Promise<Response> {
  const {
    upstreamResponse,
    upstream,
    headers,
    logCtx,
    imageGenCallAliases,
    rememberPassthroughResponse,
  } = args;
  let text: string;
  try {
    text = await readCappedResponseText(upstreamResponse, {
      signal: upstream.signal,
    });
  } catch (error) {
    if (!(error instanceof UpstreamBodyTooLargeError)) throw error;
    process.stderr.write(
      `[passthrough] upstream response body exceeded size limit: ${error.message}\n`,
    );
    return formatErrorResponse(
      error.status,
      "upstream_error",
      `Upstream response body exceeded ${UPSTREAM_SUCCESS_BODY_MAX_BYTES} byte limit`,
    );
  }
  inspectResponseLogJson(logCtx, text);
  if (rememberPassthroughResponse) {
    try {
      rememberPassthroughResponse(
        JSON.parse(text) as {
          id?: unknown;
          output?: unknown;
          status?: unknown;
        },
      );
    } catch {
      /* non-JSON despite content-type; recording is best-effort */
    }
  }
  return new Response(restoreImageGenCallsInJson(text, imageGenCallAliases), {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers,
  });
}
