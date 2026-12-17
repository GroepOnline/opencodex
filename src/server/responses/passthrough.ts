import type { AdapterRequest, ProviderAdapter } from "../../adapters/base";
import {
  codexQuotaOutcomeMeta,
  shouldDeferCodexResetDerivedCooldown,
} from "../../availability";
import { formatErrorResponse } from "../../bridge";
import {
  codexProbeLeaseId,
  codexProbeQuotaScope,
  type CodexAuthContext,
} from "../../codex/auth-context";
import { recordCodexUpstreamOutcome } from "../../codex/routing";
import {
  applyUpstreamRecoveryInit,
  fetchWithTransientRetry,
} from "../../lib/upstream-retry";
import { rememberResponseState } from "../../responses/state";
import type { RouteResult } from "../../router";
import type { OcxConfig, OcxParsedRequest } from "../../types";
import { isUsageDebugEnabled } from "../../usage/debug";
import { trackStreamLifetime } from "../lifecycle";
import { relayWithAbort, sanitizePassthroughHeaders } from "../relay";
import {
  noteAttemptSend,
  recordAdapterRequestMetadata,
  type RequestLogContext,
} from "../request-log";
import { imageGenToolCallAliases } from "../responses-image-gen-repair";
import { buildToolBridgeMaps } from "./collaboration";
import {
  clientCancelledResponse,
  resolveAdapterBuildRequestError,
} from "./error-responses";
import {
  fetchWithHeaderTimeout,
  providerFetch,
  safeHostLabel,
} from "./fetch-helpers";
import {
  codexForwardTerminalOutcomeRecorder,
  retryCodexPoolOnAlternateAccount,
  shouldRetryCodexPoolAccountModel400,
  shouldRetryCodexPoolAccountQuota,
  usesCodexForwardPoolAuth,
} from "./outcome-recorders";
import {
  buildPassthroughTerminalReporter,
  handlePassthroughJsonResponse,
  handlePassthroughNonOkResponse,
  handlePassthroughSseResponse,
} from "./passthrough-stream";
import { linkAbortSignal, type HandleResponsesOptions } from "./types";
import { describeUpstreamConnectFailure } from "./upstream-error";

export interface PassthroughResponseArgs {
  req: Request;
  config: OcxConfig;
  route: RouteResult;
  parsed: OcxParsedRequest;
  adapter: ProviderAdapter;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  authCtx: CodexAuthContext;
  selectedForwardHeaders: Headers;
  subagentFallbackAccountId: string | null;
  subagentQuotaFailureModel: string;
  recordTerminalOutcomes: boolean;
  paceBeforeSend: (
    authCtx: CodexAuthContext,
    route: RouteResult,
    upstream: AbortController,
  ) => Promise<void>;
}

async function maybeRetryCodexPoolPassthrough(args: {
  req: Request;
  config: OcxConfig;
  route: RouteResult;
  parsed: OcxParsedRequest;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  authCtx: CodexAuthContext;
  upstreamResponse: Response;
  upstream: AbortController;
  connectMs: number;
  passthroughEstimate?: number;
  transportFailureResponse: (
    err: unknown,
    authCtx: CodexAuthContext,
  ) => Response;
}): Promise<
  | {
      kind: "continue";
      authCtx: CodexAuthContext;
      upstreamResponse: Response;
      subagentFallbackAccountId?: string;
    }
  | { kind: "done"; response: Response }
> {
  const {
    req,
    config,
    route,
    parsed,
    logCtx,
    options,
    authCtx,
    upstreamResponse,
    upstream,
    connectMs,
    passthroughEstimate,
    transportFailureResponse,
  } = args;
  if (!usesCodexForwardPoolAuth(authCtx, route.provider)) {
    return { kind: "continue", authCtx, upstreamResponse };
  }
  let poolRetryOutcome: number | undefined;
  if (
    await shouldRetryCodexPoolAccountModel400(
      upstreamResponse,
      route.modelId,
      options.abortSignal,
    )
  ) {
    poolRetryOutcome = 400;
  } else if (
    await shouldRetryCodexPoolAccountQuota(
      upstreamResponse,
      options.abortSignal,
    )
  ) {
    poolRetryOutcome = upstreamResponse.status;
  }
  if (poolRetryOutcome === undefined) {
    return { kind: "continue", authCtx, upstreamResponse };
  }
  const retry = await retryCodexPoolOnAlternateAccount({
    req,
    config,
    route,
    parsed,
    logCtx,
    options,
    firstAuthCtx: authCtx,
    firstResponse: upstreamResponse,
    outcomeStatus: poolRetryOutcome,
    upstream,
    connectMs,
    passthroughEstimate,
    stream: parsed.stream,
  });
  if (retry.kind === "transport") {
    return {
      kind: "done",
      response: transportFailureResponse(retry.error, retry.authCtx),
    };
  }
  if (retry.kind === "build-request-failed") {
    return { kind: "done", response: retry.response };
  }
  if (retry.kind === "retried") {
    return {
      kind: "continue",
      authCtx: retry.authCtx,
      upstreamResponse: retry.upstreamResponse,
      subagentFallbackAccountId: retry.authCtx.accountId,
    };
  }
  return { kind: "continue", authCtx, upstreamResponse };
}

async function recordPassthroughPoolQuotaAndOutcome(args: {
  req: Request;
  config: OcxConfig;
  route: RouteResult;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  authCtx: CodexAuthContext;
  upstreamResponse: Response;
  terminalRecorder?: ReturnType<typeof codexForwardTerminalOutcomeRecorder>;
  terminalBodyWillRecord: boolean;
  subagentQuotaFailureModel: string;
  subagentFallbackAccountId: string | null;
}): Promise<void> {
  const {
    req,
    config,
    route,
    logCtx,
    options,
    authCtx,
    upstreamResponse,
    terminalRecorder,
    terminalBodyWillRecord,
    subagentQuotaFailureModel,
    subagentFallbackAccountId,
  } = args;
  if (!usesCodexForwardPoolAuth(authCtx, route.provider)) return;
  const quotaMeta = codexQuotaOutcomeMeta(upstreamResponse);
  const { applyAccountQuotaFromUpstreamHeaders } =
    await import("../../codex/auth-api");
  applyAccountQuotaFromUpstreamHeaders(
    authCtx.accountId,
    upstreamResponse.headers,
  );
  if (terminalBodyWillRecord) {
    options.setTerminalOutcomeRecorder?.(
      buildPassthroughTerminalReporter({
        req,
        config,
        logCtx,
        options,
        terminalRecorder,
        subagentQuotaFailureModel,
        subagentFallbackAccountId,
      }),
    );
  } else if (
    !shouldDeferCodexResetDerivedCooldown(
      upstreamResponse,
      options.deferCodexResetDerivedCooldown,
    )
  ) {
    recordCodexUpstreamOutcome(
      config,
      authCtx.accountId,
      upstreamResponse.status,
      {
        ...quotaMeta,
        threadId: req.headers.get("x-codex-parent-thread-id"),
        modelId: route.modelId,
        probeLeaseId: codexProbeLeaseId(authCtx),
        probeQuotaScope: codexProbeQuotaScope(authCtx),
      },
    );
  }
}

export async function handlePassthroughResponse(
  args: PassthroughResponseArgs,
): Promise<Response> {
  const {
    req,
    config,
    route,
    parsed,
    adapter,
    logCtx,
    options,
    recordTerminalOutcomes,
    subagentQuotaFailureModel,
    paceBeforeSend,
  } = args;
  let authCtx = args.authCtx;
  let subagentFallbackAccountId = args.subagentFallbackAccountId;

  const imageGenCallAliases =
    route.provider.authMode === "forward"
      ? new Map<string, { namespace: string; name: string }>()
      : imageGenToolCallAliases(
          buildToolBridgeMaps(parsed).toolNsMap,
          parsed._rawBody,
        );
  const passthroughRecordEligible =
    parsed._compactionRequest !== true &&
    (!parsed.previousResponseId ||
      parsed._previousResponseInputExpanded === true);
  const rememberPassthroughResponse = passthroughRecordEligible
    ? (response: { id?: unknown; output?: unknown; status?: unknown }) =>
        rememberResponseState(parsed._rawBody, response, undefined, {
          force: true,
        })
    : undefined;
  if (parsed.previousResponseId && !parsed._previousResponseInputExpanded) {
    process.stderr.write(
      `[responses] previous_response_id ${parsed.previousResponseId} not found in local replay state ` +
        `(model ${parsed.modelId}); forwarding without it — earlier turns may be missing from this request\n`,
    );
  }
  let request: AdapterRequest;
  try {
    request = await adapter.buildRequest(parsed, {
      headers: args.selectedForwardHeaders,
    });
  } catch (err) {
    return resolveAdapterBuildRequestError(err, options.abortSignal);
  }
  recordAdapterRequestMetadata(logCtx, request);
  const passthroughEstimate =
    typeof request.usageLog?.inputTokens === "number"
      ? request.usageLog.inputTokens
      : undefined;
  if (passthroughEstimate !== undefined) {
    logCtx.usageLogInputTokens = passthroughEstimate;
  }

  const upstream = new AbortController();
  linkAbortSignal(upstream, options.abortSignal);
  const connectMs = config.connectTimeoutMs ?? 200_000;
  await paceBeforeSend(authCtx, route, upstream);
  if (upstream.signal.aborted) return clientCancelledResponse();

  const transportFailureResponse = (
    err: unknown,
    activeAuth: CodexAuthContext,
  ): Response => {
    upstream.abort();
    if (options.abortSignal?.aborted) return clientCancelledResponse();
    const outcome =
      err instanceof Error && err.name === "TimeoutError"
        ? "timeout"
        : "connect_error";
    if (usesCodexForwardPoolAuth(activeAuth, route.provider)) {
      recordCodexUpstreamOutcome(config, activeAuth.accountId, outcome, {
        threadId: req.headers.get("x-codex-parent-thread-id"),
        modelId: route.modelId,
        probeLeaseId: codexProbeLeaseId(activeAuth),
        probeQuotaScope: codexProbeQuotaScope(activeAuth),
      });
    }
    const msg =
      outcome === "timeout"
        ? `Provider connect timeout after ${connectMs}ms`
        : describeUpstreamConnectFailure(err, connectMs);
    return formatErrorResponse(502, "upstream_error", msg);
  };

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetchWithTransientRetry(
      (recovery) => {
        noteAttemptSend(logCtx.activeAttempt, passthroughEstimate, recovery);
        return fetchWithHeaderTimeout(
          request.url,
          applyUpstreamRecoveryInit(
            {
              method: request.method,
              headers: request.headers,
              body: request.body,
            },
            recovery,
          ),
          upstream.signal,
          connectMs,
          parsed.stream,
          providerFetch(route.provider),
        );
      },
      {
        abortSignal: upstream.signal,
        label: safeHostLabel(request.url),
        attemptBudget: options.attemptBudget,
        ...(options.comboAttempt ? { attempts: 1 } : {}),
      },
    );
  } catch (err) {
    return transportFailureResponse(err, authCtx);
  }

  const retryResult = await maybeRetryCodexPoolPassthrough({
    req,
    config,
    route,
    parsed,
    logCtx,
    options,
    authCtx,
    upstreamResponse,
    upstream,
    connectMs,
    passthroughEstimate,
    transportFailureResponse,
  });
  if (retryResult.kind === "done") return retryResult.response;
  authCtx = retryResult.authCtx;
  upstreamResponse = retryResult.upstreamResponse;
  if (retryResult.subagentFallbackAccountId !== undefined) {
    subagentFallbackAccountId = retryResult.subagentFallbackAccountId;
  }

  const headers = sanitizePassthroughHeaders(upstreamResponse.headers);
  const resolvedModel = headers.get("openai-model")?.trim();
  if (resolvedModel) logCtx.resolvedModel = resolvedModel;
  if (isUsageDebugEnabled()) {
    const upstreamContentType = upstreamResponse.headers.get("content-type");
    if (upstreamContentType) {
      logCtx.usageDebugContentType = upstreamContentType;
    }
  }
  const passthroughCt = headers.get("content-type")?.toLowerCase();
  const isEventStream =
    passthroughCt?.includes("text/event-stream") ||
    (upstreamResponse.ok &&
      !!upstreamResponse.body &&
      !passthroughCt &&
      parsed.stream);
  const terminalRecorder = codexForwardTerminalOutcomeRecorder(
    config,
    authCtx,
    route.provider,
    route.modelId,
    logCtx,
    req.headers.get("x-codex-parent-thread-id"),
  );
  await recordPassthroughPoolQuotaAndOutcome({
    req,
    config,
    route,
    logCtx,
    options,
    authCtx,
    upstreamResponse,
    terminalRecorder,
    terminalBodyWillRecord:
      !!terminalRecorder &&
      upstreamResponse.ok &&
      isEventStream &&
      !!upstreamResponse.body,
    subagentQuotaFailureModel,
    subagentFallbackAccountId,
  });

  if (!upstreamResponse.ok) {
    return handlePassthroughNonOkResponse({
      upstreamResponse,
      headers,
      upstream,
      options,
    });
  }
  if (isEventStream && upstreamResponse.body) {
    return handlePassthroughSseResponse({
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
    });
  }
  if (headers.get("content-type")?.toLowerCase().includes("application/json")) {
    return handlePassthroughJsonResponse({
      upstreamResponse,
      upstream,
      headers,
      logCtx,
      imageGenCallAliases,
      rememberPassthroughResponse,
    });
  }
  const body = relayWithAbort(upstreamResponse.body, upstream);
  const turnAc = new AbortController();
  const tracked = body ? trackStreamLifetime(body, turnAc) : null;
  return new Response(tracked, {
    status: upstreamResponse.status,
    headers,
  });
}
