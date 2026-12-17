import {
  isOauthAccountPoolExhausted,
  recordCapOutcome,
} from "../../availability";
import { formatErrorResponse } from "../../bridge";
import type { CodexAuthContext } from "../../codex/auth-context";
import {
  codexPaceBeforeSend,
  configuredCodexPoolSize,
} from "../../codex/pacer";
import { comboIdFromRawBody } from "../../combos";
import { createUpstreamAttemptBudget } from "../../lib/upstream-attempt-budget";
import { supportsNativeRemoteCompactionV2 } from "../../providers/openai-tiers";
import { COMPACT_PROMPT } from "../../responses/compaction";
import type { RouteResult } from "../../router";
import type { OcxConfig } from "../../types";
import { readJsonRequestBody } from "../request-decompress";
import type { RequestLogContext } from "../request-log";
import {
  buildContinuationStateResolver,
  resolveCandidateAndAdapter,
  resolveInitialRouteAndFallbacks,
  validateDirectForwardAdmission,
  validatePreNormalizationGuards,
} from "./candidate-routing";
import { runComboResponses } from "./combo-handler";
import { hasUnreadableEncryptedAgentTask } from "./encrypted-payload";
import { decodeRequestErrorResponse } from "./error-responses";
import {
  peekUpstreamErrorText,
  usesCodexForwardPoolAuth,
} from "./outcome-recorders";
import { handlePassthroughResponse } from "./passthrough";
import {
  runTranslatedRecoveryLoop,
  sendInitialTranslatedRequest,
  type TranslatedRecoveryState,
  type TranslatedUpstreamContext,
} from "./recovery-loop";
import {
  applyFinalRouteRequestNormalization,
  parseAndInitializeResponsesRequest,
} from "./request-normalization";
import { handleRunTurnAdapter } from "./run-turn";
import {
  dispatchSidecarBridges,
  resolveSidecarsAndVision,
} from "./sidecar-bridges";
import { handleTranslatedResponse } from "./translated-response";
import { linkAbortSignal, type HandleResponsesOptions } from "./types";

export {
  adapterNeedsForcedContinuation,
  codexForwardTerminalOutcomeRecorder,
  codexLogAccountId,
  DEFAULT_SHADOW_SOURCE_MODELS,
  isShadowSourceModel,
  sidecarOutcomeRecorder,
  usesCodexForwardPoolAuth,
} from "./outcome-recorders";
export {
  adapterBuildRequestError,
  buildComboChildHeaders,
  clientCancelledResponse,
  comboUnavailableResponse,
  consumeComboFailure,
  createChildPassthroughCallbackGate,
  decodeRequestErrorResponse,
  resolveAdapterBuildRequestError,
  sanitizedRetryAfter,
  usageFromComboFailureText,
} from "./error-responses";
export {
  linkAbortSignal,
  type ConsumedComboFailure,
  type HandleResponsesOptions,
} from "./types";

export async function handleComboResponses(
  req: Request,
  rawBody: unknown,
  comboId: string,
  config: OcxConfig,
  logCtx: RequestLogContext,
  options: HandleResponsesOptions,
): Promise<Response> {
  return runComboResponses(
    req,
    rawBody,
    comboId,
    config,
    logCtx,
    options,
    handleResponses,
  );
}

async function paceCodexPoolBeforeSend(
  config: OcxConfig,
  authCtx: CodexAuthContext,
  route: RouteResult,
  upstream: AbortController,
): Promise<void> {
  if (usesCodexForwardPoolAuth(authCtx, route.provider)) {
    // prettier-ignore
    await codexPaceBeforeSend(config, authCtx.accountId, configuredCodexPoolSize(config), upstream.signal);
  }
}

/**
 * Processes a Responses API request through routing, authentication, provider failover, sidecars,
 * streaming or non-streaming adaptation, continuation handling, and response normalization.
 */
export async function handleResponses(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  options: HandleResponsesOptions = {},
): Promise<Response> {
  if (!options.attemptBudget) {
    options = { ...options, attemptBudget: createUpstreamAttemptBudget() };
  }
  let body: unknown;
  try {
    body = await readJsonRequestBody(req);
  } catch (err) {
    return decodeRequestErrorResponse(err, "responses");
  }
  const rawStream = (body as { stream?: unknown } | null)?.stream;
  if (typeof rawStream === "boolean") logCtx.stream ??= rawStream;
  const comboId = !options.comboAttempt
    ? comboIdFromRawBody(body, config)
    : null;
  if (comboId && Object.hasOwn(config.combos ?? {}, comboId)) {
    return handleComboResponses(req, body, comboId, config, logCtx, options);
  }
  const unreadableEncryptedAgentTask = hasUnreadableEncryptedAgentTask(
    (body as { input?: unknown } | undefined)?.input,
  );
  const parsedResult = parseAndInitializeResponsesRequest({
    req,
    rawBody: body,
    config,
    logCtx,
  });
  if (!parsedResult.ok) return parsedResult.response;
  const parsed = parsedResult.parsed;

  const routed = await resolveInitialRouteAndFallbacks({
    req,
    originalBody: body,
    parsed,
    config,
    logCtx,
    options,
    unreadableEncryptedAgentTask,
    dispatchCombo: (comboArgs) =>
      handleComboResponses(
        comboArgs.req,
        comboArgs.rawBody,
        comboArgs.comboId,
        comboArgs.config,
        comboArgs.logCtx,
        comboArgs.options,
      ),
  });
  if (!routed.ok) return routed.response;
  const { route, subagentQuotaFailureModel, hasUnexpandedPreviousResponse } =
    routed;

  const preNormGuard = validatePreNormalizationGuards({
    route,
    unreadableEncryptedAgentTask,
    hasUnexpandedPreviousResponse,
  });
  if (preNormGuard) return preNormGuard;

  await applyFinalRouteRequestNormalization({
    parsed,
    route,
    config,
    req,
    logCtx,
  });

  const directGuard = validateDirectForwardAdmission({ route, req, config });
  if (directGuard) return directGuard;

  const candidate = await resolveCandidateAndAdapter({
    req,
    config,
    route,
    parsed,
    logCtx,
    options,
  });
  if (!candidate.ok) return candidate.response;
  const { adapter, authCtx, selectedForwardHeaders } = candidate;
  const persistConfig = options.persistConfig ?? config;

  const persistHardCap = async (response: Response): Promise<void> => {
    if (response.status !== 429 && response.status !== 402) return;
    recordCapOutcome({
      config,
      persistConfig,
      providerName: route.providerName,
      status: response.status,
      message: await peekUpstreamErrorText(response, options.abortSignal),
      ...(isOauthAccountPoolExhausted(
        config,
        route.providerName,
        route.provider,
      )
        ? { allowPooled: true }
        : {}),
    });
  };
  const isPassthrough = "passthrough" in adapter && !!adapter.passthrough;
  if (
    adapter.name === "kiro" &&
    parsed.previousResponseId &&
    !parsed._previousResponseInputExpanded
  ) {
    return formatErrorResponse(
      400,
      "invalid_request_error",
      "Kiro continuation state is missing; start a new session instead of reusing this previous_response_id.",
    );
  }

  const openAiSidecar = await resolveSidecarsAndVision({
    req,
    config,
    route,
    parsed,
    isPassthrough,
    selectedForwardHeaders,
    options,
  });

  const continuationStateForResponse = buildContinuationStateResolver(parsed);
  const routedCompaction =
    parsed._compactionRequest === true &&
    !supportsNativeRemoteCompactionV2(route.providerName, route.provider);
  if (routedCompaction) {
    delete parsed.context.tools;
    delete parsed._webSearch;
    delete parsed.options.toolChoice;
    delete parsed.options.parallelToolCalls;
    parsed.context.messages.push({
      role: "user",
      content: COMPACT_PROMPT,
      timestamp: Date.now(),
    });
  }

  if (isPassthrough && !routedCompaction) {
    return handlePassthroughResponse({
      req,
      config,
      route,
      parsed,
      adapter,
      logCtx,
      options,
      authCtx,
      selectedForwardHeaders,
      subagentFallbackAccountId: candidate.subagentFallbackAccountId,
      subagentQuotaFailureModel,
      recordTerminalOutcomes: options.recordTerminalOutcomes !== false,
      paceBeforeSend: (ctxAuth, ctxRoute, upstream) =>
        paceCodexPoolBeforeSend(config, ctxAuth, ctxRoute, upstream),
    });
  }

  const sidecarResponse = await dispatchSidecarBridges({
    config,
    persistConfig,
    route,
    parsed,
    adapter,
    logCtx,
    options,
    selectedForwardHeaders,
    openAiSidecar,
    routedCompaction,
    persistHardCap,
    continuationStateForResponse,
  });
  if (sidecarResponse) return sidecarResponse;

  if (adapter.runTurn) {
    return handleRunTurnAdapter({
      config,
      persistConfig,
      route,
      parsed,
      adapter,
      logCtx,
      options,
      selectedForwardHeaders,
      cursorPoolAccountId: candidate.cursorPoolAccountId,
      oauthPoolSessionKey: candidate.oauthPoolSessionKey,
      routedCompaction,
      continuationStateForResponse,
    });
  }

  const upstream = new AbortController();
  const cleanupUpstreamAbort = linkAbortSignal(upstream, options.abortSignal);
  const translatedCtx: TranslatedUpstreamContext = {
    req,
    config,
    persistConfig,
    route,
    parsed,
    logCtx,
    options,
    selectedForwardHeaders,
    upstream,
    cleanupUpstreamAbort,
    connectMs: config.connectTimeoutMs ?? 200_000,
    isOAuth401ReplayProvider: candidate.isOAuth401ReplayProvider,
    oauthPoolSessionKey: candidate.oauthPoolSessionKey,
    antigravityPoolOwns429: candidate.antigravityPoolOwns429,
    subagentQuotaFailureModel,
    subagentFallbackAccountId: candidate.subagentFallbackAccountId,
  };
  const initialSend = await sendInitialTranslatedRequest(
    translatedCtx,
    adapter,
  );
  if (!initialSend.ok) return initialSend.response;

  const recoveryState: TranslatedRecoveryState = {
    activeAdapter: adapter,
    upstreamResponse: initialSend.upstreamResponse,
    request: initialSend.request,
    inputTokenEstimate: initialSend.inputTokenEstimate,
    sentOAuthSnapshot: candidate.sentOAuthSnapshot,
    anthropicPoolAccountId: candidate.anthropicPoolAccountId,
    anthropicPoolFailovers: 0,
    googleAntigravityPoolAccountId: candidate.googleAntigravityPoolAccountId,
    googleAntigravityPoolFailovers: 0,
  };
  const failedResponse = await runTranslatedRecoveryLoop(
    translatedCtx,
    recoveryState,
  );
  if (failedResponse) return failedResponse;

  return handleTranslatedResponse({
    ctx: translatedCtx,
    state: recoveryState,
    routedCompaction,
    continuationStateForResponse,
  });
}
