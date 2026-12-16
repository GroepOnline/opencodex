import { preflightAdapterEvents } from "../../adapters/run-turn-queue";
import {
  bridgeToResponsesSSE,
  buildResponseJSON,
  formatErrorResponse,
} from "../../bridge";
import { cancelBodyOnAbort } from "../../lib/abort";
import { UpstreamBodyTooLargeError } from "../../lib/bounded-body";
import {
  applyUpstreamRecoveryInit,
  fetchWithResetRetry,
} from "../../lib/upstream-retry";
import { rememberResponseState } from "../../responses/state";
import type {
  AdapterEvent,
  OcxParsedRequest,
  OcxProviderContinuationState,
} from "../../types";
import { trackStreamLifetime } from "../lifecycle";
import { noteAttemptSend } from "../request-log";
import { buildToolBridgeMaps } from "./collaboration";
import { clientCancelledResponse } from "./error-responses";
import {
  fetchWithHeaderTimeout,
  providerFetch,
  safeHostLabel,
} from "./fetch-helpers";
import { adapterOwnsAttemptBudget } from "./outcome-recorders";
import type {
  TranslatedRecoveryState,
  TranslatedUpstreamContext,
} from "./recovery-loop";
import { createTerminalGuardContinuation } from "./terminal-continuation";
import { guardTerminalEventStream } from "./terminal-guard";
import { describeUpstreamConnectFailure } from "./upstream-error";

export async function handleTranslatedResponse(args: {
  ctx: TranslatedUpstreamContext;
  state: TranslatedRecoveryState;
  routedCompaction: boolean;
  continuationStateForResponse: (
    emitted?: OcxProviderContinuationState,
  ) => OcxProviderContinuationState | undefined;
}): Promise<Response> {
  const { ctx, state, routedCompaction, continuationStateForResponse } = args;
  const {
    config,
    route,
    parsed,
    logCtx,
    options,
    upstream,
    cleanupUpstreamAbort,
    connectMs,
    antigravityPoolOwns429,
  } = ctx;

  cancelBodyOnAbort(state.upstreamResponse.body, upstream.signal);

  const terminalGuardEnabled =
    state.activeAdapter.name === "anthropic" &&
    (!options.comboAttempt || options.providerFallbackAttempt === true) &&
    !routedCompaction;
  const fetchTerminalGuardContinuation = createTerminalGuardContinuation(
    ctx,
    state,
  );

  if (parsed.stream) {
    const refetchFreshResponse = async (): Promise<Response> => {
      noteAttemptSend(
        logCtx.activeAttempt,
        state.inputTokenEstimate,
        "connection-reset",
      );
      if (state.activeAdapter.fetchResponse) {
        return state.activeAdapter.fetchResponse(state.request, {
          abortSignal: upstream.signal,
          timeoutMs: connectMs,
          skip429Retry: antigravityPoolOwns429,
          stream: parsed.stream,
          ...(adapterOwnsAttemptBudget(state.activeAdapter.name)
            ? { attemptBudget: options.attemptBudget }
            : {}),
        });
      }
      return fetchWithResetRetry(
        (recovery) => {
          noteAttemptSend(
            logCtx.activeAttempt,
            state.inputTokenEstimate,
            recovery,
          );
          return fetchWithHeaderTimeout(
            state.request.url,
            applyUpstreamRecoveryInit(
              {
                method: state.request.method,
                headers: state.request.headers,
                body: state.request.body,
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
          label: safeHostLabel(state.request.url),
          attemptBudget: options.attemptBudget,
        },
      );
    };

    let streamAttempt = 0;
    while (true) {
      streamAttempt += 1;
      const initialEventStream = state.activeAdapter.parseStream(
        state.upstreamResponse,
      );
      const preflight = await preflightAdapterEvents(initialEventStream);
      if (
        (preflight.error || preflight.empty) &&
        streamAttempt === 1 &&
        !options.abortSignal?.aborted
      ) {
        try {
          void state.upstreamResponse.body?.cancel?.().catch(() => {});
        } catch {
          /* already closed */
        }
        if (options.comboAttempt) {
          cleanupUpstreamAbort();
          return formatErrorResponse(
            502,
            "upstream_error",
            "Provider stream ended before its first event",
          );
        }
        try {
          state.upstreamResponse = await refetchFreshResponse();
        } catch (err) {
          cleanupUpstreamAbort();
          upstream.abort();
          if (options.abortSignal?.aborted) return clientCancelledResponse();
          const msg = describeUpstreamConnectFailure(err, connectMs);
          return formatErrorResponse(502, "upstream_error", msg);
        }
        cancelBodyOnAbort(state.upstreamResponse.body, upstream.signal);
        continue;
      }
      if (preflight.error || preflight.empty) cleanupUpstreamAbort();
      const committedStream = preflight.stream;
      const eventStream = terminalGuardEnabled
        ? guardTerminalEventStream({
            parsed,
            firstEvents: committedStream,
            adapterName: state.activeAdapter.name,
            maxAutoContinuations: 1,
            continuation: fetchTerminalGuardContinuation,
          })
        : committedStream;
      const { toolNsMap, freeformToolNames, toolSearchToolNames } =
        buildToolBridgeMaps(parsed);
      const sseStream = bridgeToResponsesSSE(
        eventStream,
        parsed.modelId,
        toolNsMap,
        freeformToolNames,
        toolSearchToolNames,
        () => upstream.abort(),
        2_000,
        {
          ...(options.forceEmptyResponseId ? { responseId: "" } : {}),
          stallTimeoutSec: config.stallTimeoutSec,
          hideThinkingSummary: parsed.options.hideThinkingSummary,
          ...(options.onFirstOutput
            ? { onFirstOutput: options.onFirstOutput }
            : {}),
          ...(routedCompaction ? { compaction: true } : {}),
          onUsage: (usage) => {
            logCtx.usageFromBridge = true;
            if (usage) {
              logCtx.usage = usage;
              if (logCtx.activeAttempt) logCtx.activeAttempt.usage = usage;
            }
          },
          ...(routedCompaction
            ? {}
            : {
                onCompletedResponse: (
                  response: Record<string, unknown>,
                  providerState?: OcxProviderContinuationState,
                ) =>
                  rememberResponseState(
                    parsed._rawBody,
                    response,
                    continuationStateForResponse(providerState),
                    state.activeAdapter.name === "kiro"
                      ? { force: true }
                      : undefined,
                  ),
              }),
        },
      );
      const bridgeTurnAc = new AbortController();
      const trackedSse = trackStreamLifetime(
        sseStream,
        bridgeTurnAc,
        cleanupUpstreamAbort,
      );
      return new Response(trackedSse, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    }
  }

  if (state.activeAdapter.parseResponse) {
    let events: AdapterEvent[];
    try {
      const initialEvents = await state.activeAdapter.parseResponse(
        state.upstreamResponse,
      );
      if (terminalGuardEnabled) {
        events = [];
        for await (const event of guardTerminalEventStream({
          parsed,
          firstEvents: (async function* () {
            yield* initialEvents;
          })(),
          adapterName: state.activeAdapter.name,
          maxAutoContinuations: 1,
          continuation: fetchTerminalGuardContinuation,
        })) {
          events.push(event);
        }
      } else {
        events = initialEvents;
      }
    } catch (error) {
      if (!(error instanceof UpstreamBodyTooLargeError)) throw error;
      return formatErrorResponse(error.status, "upstream_error", error.message);
    } finally {
      cleanupUpstreamAbort();
    }
    const { toolNsMap, freeformToolNames, toolSearchToolNames } =
      buildToolBridgeMaps(parsed);
    let providerState: OcxProviderContinuationState | undefined;
    const json = buildResponseJSON(events, parsed.modelId, {
      hideThinkingSummary: parsed.options.hideThinkingSummary,
      toolNsMap,
      freeformToolNames,
      toolSearchToolNames,
      ...(routedCompaction ? { compaction: true } : {}),
      onProviderState: (providerContinuation) => {
        providerState = providerContinuation;
      },
      onUsage: (usage) => {
        logCtx.usageFromBridge = true;
        if (usage) {
          logCtx.usage = usage;
          if (logCtx.activeAttempt) logCtx.activeAttempt.usage = usage;
        }
      },
    });
    if (!routedCompaction) {
      rememberResponseState(
        parsed._rawBody,
        json,
        continuationStateForResponse(providerState),
        state.activeAdapter.name === "kiro" ? { force: true } : undefined,
      );
    }
    return new Response(JSON.stringify(json), {
      headers: { "Content-Type": "application/json" },
    });
  }

  return formatErrorResponse(
    400,
    "invalid_request_error",
    "Non-streaming not supported by this adapter",
  );
}
