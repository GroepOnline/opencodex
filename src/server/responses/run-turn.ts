import type { ProviderAdapter } from "../../adapters/base";
import {
  createAdapterEventQueue,
  preflightAdapterEvents,
} from "../../adapters/run-turn-queue";
import {
  isOauthAccountPoolExhausted,
  recordCapOutcome,
  resolveCursorPoolOutcome,
} from "../../availability";
import {
  bridgeToResponsesSSE,
  buildResponseJSON,
  formatErrorResponse,
} from "../../bridge";
import { redactSecretString } from "../../lib/redact";
import {
  getOAuthPoolMaxFailoversPerRequest,
  isOAuthAccountPoolEnabled,
  isOAuthPoolRotationError,
} from "../../oauth/pool-registry";
import { isHardCapMessage } from "../../providers/cap-cooldown";
import { rememberResponseState } from "../../responses/state";
import type { RouteResult } from "../../router";
import type {
  AdapterEvent,
  OcxConfig,
  OcxParsedRequest,
  OcxProviderContinuationState,
} from "../../types";
import {
  resolveAdapter,
  resolveWireProtocolOverride,
} from "../adapter-resolve";
import { trackStreamLifetime } from "../lifecycle";
import {
  bindLogProviderAccount,
  noteAttemptSend,
  sealRequestAttemptIdentity,
  type RequestLogContext,
} from "../request-log";
import { normalizeLogConversationId } from "../request-log-conversation";
import { buildToolBridgeMaps } from "./collaboration";
import { adapterNeedsForcedContinuation } from "./outcome-recorders";
import { linkAbortSignal, type HandleResponsesOptions } from "./types";

export interface RunTurnAdapterArgs {
  config: OcxConfig;
  persistConfig: OcxConfig;
  route: RouteResult;
  parsed: OcxParsedRequest;
  adapter: ProviderAdapter;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  selectedForwardHeaders: Headers;
  cursorPoolAccountId: string | null;
  oauthPoolSessionKey: string | null;
  routedCompaction: boolean;
  continuationStateForResponse: (
    emitted?: OcxProviderContinuationState,
  ) => OcxProviderContinuationState | undefined;
}

function cursorPoolCapStatus(message: string): number {
  const lower = message.toLowerCase();
  if (
    lower.includes("402") ||
    lower.includes("payment required") ||
    isHardCapMessage(402, message)
  ) {
    return 402;
  }
  return 429;
}

export async function handleRunTurnAdapter(
  args: RunTurnAdapterArgs,
): Promise<Response> {
  const {
    config,
    persistConfig,
    route,
    parsed,
    logCtx,
    options,
    selectedForwardHeaders,
    oauthPoolSessionKey,
    routedCompaction,
    continuationStateForResponse,
  } = args;
  let activeRunTurnAdapter = args.adapter;
  let cursorPoolAccountId = args.cursorPoolAccountId;
  let cursorPoolFailovers = 0;

  const startRunTurnAttempt = () => {
    const runTurnAbort = new AbortController();
    const unlinkAbort = linkAbortSignal(runTurnAbort, options.abortSignal);
    const queue = createAdapterEventQueue({
      onBacklogExceeded: () => runTurnAbort.abort(),
    });
    const attemptAdapter = activeRunTurnAdapter;
    const done = (async (): Promise<void> => {
      try {
        noteAttemptSend(logCtx.activeAttempt, logCtx.usageLogInputTokens);
        await attemptAdapter.runTurn?.(
          parsed,
          {
            headers: selectedForwardHeaders,
            abortSignal: runTurnAbort.signal,
            attemptBudget: options.attemptBudget,
          },
          queue.push,
        );
      } catch (err) {
        queue.push({
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        unlinkAbort();
        if (!logCtx.conversationId && parsed._cursorConversationId) {
          logCtx.conversationId = normalizeLogConversationId(
            parsed._cursorConversationId,
          );
        }
        queue.close();
      }
    })();
    return { runTurnAbort, queue, done };
  };

  const recordCursorRunTurnCapOutcome = (message: string): void => {
    if (!cursorPoolAccountId || !isOAuthAccountPoolEnabled("cursor", config)) {
      return;
    }
    if (!isOAuthPoolRotationError("cursor", message)) return;
    recordCapOutcome({
      config,
      persistConfig,
      providerName: route.providerName,
      status: cursorPoolCapStatus(message),
      message,
      ...(isOauthAccountPoolExhausted(
        config,
        route.providerName,
        route.provider,
      )
        ? { allowPooled: true }
        : {}),
    });
  };

  const rotateCursorRunTurn = async (
    message: string,
    retryAfter?: string | null,
  ): Promise<boolean> => {
    if (
      !cursorPoolAccountId ||
      cursorPoolFailovers >= getOAuthPoolMaxFailoversPerRequest("cursor") ||
      options.abortSignal?.aborted
    ) {
      return false;
    }
    const hop = await resolveCursorPoolOutcome({
      config,
      message,
      failedAccountId: cursorPoolAccountId,
      routedProvider: route.provider,
      retryAfter: retryAfter ?? null,
      sessionKey: oauthPoolSessionKey,
    });
    if (!hop) return false;
    cursorPoolAccountId = hop.accountId;
    cursorPoolFailovers += 1;
    parsed._cursorIdentityScope = hop.accountId;
    route.provider = hop.provider;
    logCtx.provider = hop.logProvider;
    bindLogProviderAccount(logCtx, "oauth", "cursor", hop.accountId);
    activeRunTurnAdapter = resolveAdapter(
      resolveWireProtocolOverride(
        route.providerName,
        route.modelId,
        route.provider,
      ),
      config.cacheRetention,
    );
    sealRequestAttemptIdentity(
      logCtx.activeAttempt,
      logCtx.provider,
      activeRunTurnAdapter.name,
      hop.accountId,
    );
    return true;
  };

  const { toolNsMap, freeformToolNames, toolSearchToolNames } =
    buildToolBridgeMaps(parsed);

  if (parsed.stream) {
    let attempt = startRunTurnAttempt();
    let eventSource: AsyncIterable<AdapterEvent>;
    while (true) {
      eventSource = attempt.queue.stream();
      if (!options.comboAttempt && !cursorPoolAccountId) break;
      const preflight = await preflightAdapterEvents(eventSource);
      if (preflight.error) {
        if (
          await rotateCursorRunTurn(
            preflight.error.message,
            preflight.error.retryAfter,
          )
        ) {
          attempt.runTurnAbort.abort();
          attempt.queue.close();
          await attempt.done;
          attempt = startRunTurnAttempt();
          continue;
        }
        recordCursorRunTurnCapOutcome(preflight.error.message);
      }
      if ((preflight.error || preflight.empty) && options.comboAttempt) {
        attempt.runTurnAbort.abort();
        attempt.queue.close();
        const message =
          preflight.error?.message ??
          "Adapter ended before producing a response";
        return formatErrorResponse(
          502,
          "upstream_error",
          redactSecretString(message),
        );
      }
      eventSource = preflight.stream;
      break;
    }
    const sseStream = bridgeToResponsesSSE(
      eventSource,
      parsed.modelId,
      toolNsMap,
      freeformToolNames,
      toolSearchToolNames,
      () => {
        attempt.runTurnAbort.abort();
        attempt.queue.close();
      },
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
                  adapterNeedsForcedContinuation(activeRunTurnAdapter.name)
                    ? { force: true }
                    : undefined,
                ),
            }),
      },
    );
    const bridgeTurnAc = new AbortController();
    const trackedSse = trackStreamLifetime(sseStream, bridgeTurnAc);
    return new Response(trackedSse, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  let events: AdapterEvent[];
  let shouldRetry: boolean;
  do {
    shouldRetry = false;
    const attempt = startRunTurnAttempt();
    await attempt.done;
    events = await attempt.queue.collect();
    const firstMeaningful = events.find((event) => event.type !== "heartbeat");
    if (firstMeaningful?.type === "error") {
      if (
        await rotateCursorRunTurn(
          firstMeaningful.message,
          firstMeaningful.retryAfter,
        )
      ) {
        shouldRetry = true;
      } else {
        recordCursorRunTurnCapOutcome(firstMeaningful.message);
      }
    }
  } while (shouldRetry);
  if (options.comboAttempt) {
    const firstMeaningful = events.find((event) => event.type !== "heartbeat");
    if (!firstMeaningful || firstMeaningful.type === "error") {
      const message =
        firstMeaningful?.type === "error"
          ? firstMeaningful.message
          : "Adapter ended before producing a response";
      return formatErrorResponse(
        502,
        "upstream_error",
        redactSecretString(message),
      );
    }
  }
  let providerState: OcxProviderContinuationState | undefined;
  const json = buildResponseJSON(events, parsed.modelId, {
    hideThinkingSummary: parsed.options.hideThinkingSummary,
    toolNsMap,
    freeformToolNames,
    toolSearchToolNames,
    ...(routedCompaction ? { compaction: true } : {}),
    onProviderState: (state) => {
      providerState = state;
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
      adapterNeedsForcedContinuation(activeRunTurnAdapter.name)
        ? { force: true }
        : undefined,
    );
  }
  return new Response(JSON.stringify(json), {
    headers: { "Content-Type": "application/json" },
  });
}
