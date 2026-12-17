import type { ProviderAdapter } from "../../adapters/base";
import { resolveOutcome } from "../../availability";
import { rateLimitForFailure } from "../../availability/rate-limit-parse";
import { formatErrorResponse } from "../../bridge";
import {
  CodexAccountCooldownError,
  CodexAuthContextError,
  CodexPoolAuthenticationError,
  CodexThreadAffinityExpiredError,
} from "../../codex/auth-context";
import {
  buildImageTool,
  buildVideoTool,
  clampImageMaxRounds,
  IMAGE_GEN_TOOL_NAME,
  planImageBridge,
  planVideoBridge,
  runWithImageBridge,
  VIDEO_GEN_TOOL_NAME,
} from "../../images";
import {
  listOpenAiForwardSidecarCandidates,
  resolveFirstUsableOpenAiSidecar,
  type ResolvedOpenAiForwardSidecar,
} from "../../providers/openai-sidecar";
import { rememberResponseState } from "../../responses/state";
import type { RouteResult } from "../../router";
import {
  modelInList,
  namespacedToolName,
  type OcxConfig,
  type OcxParsedRequest,
  type OcxProviderContinuationState,
} from "../../types";
import {
  describeImagesInPlace,
  planVisionSidecar,
  shouldResolveOpenAiVisionSidecar,
  stripImagesInPlace,
} from "../../vision";
import {
  buildWebSearchTool,
  planWebSearch,
  runWithWebSearch,
  shouldResolveOpenAiWebSearchSidecar,
} from "../../web-search";
import {
  resolveAdapter,
  resolveWireProtocolOverride,
} from "../adapter-resolve";
import { trackStreamLifetime } from "../lifecycle";
import {
  noteAttemptSend,
  recordAdapterRequestMetadata,
  type RequestLogContext,
} from "../request-log";
import { normalizeLogConversationId } from "../request-log-conversation";
import { providerFetch } from "./fetch-helpers";
import { adapterNeedsForcedContinuation } from "./outcome-recorders";
import type { HandleResponsesOptions } from "./types";

export async function resolveSidecarsAndVision(args: {
  req: Request;
  config: OcxConfig;
  route: RouteResult;
  parsed: OcxParsedRequest;
  isPassthrough: boolean;
  selectedForwardHeaders: Headers;
  options: HandleResponsesOptions;
}): Promise<ResolvedOpenAiForwardSidecar | undefined> {
  const {
    req,
    config,
    route,
    parsed,
    isPassthrough,
    selectedForwardHeaders,
    options,
  } = args;
  let openAiSidecar: ResolvedOpenAiForwardSidecar | undefined;
  const needsOpenAiVision = shouldResolveOpenAiVisionSidecar(
    config,
    route.provider,
    route.modelId,
    parsed,
  );
  const needsOpenAiSearch = shouldResolveOpenAiWebSearchSidecar(
    config,
    parsed,
    isPassthrough,
  );
  if (needsOpenAiVision || needsOpenAiSearch) {
    try {
      openAiSidecar = await resolveFirstUsableOpenAiSidecar(
        listOpenAiForwardSidecarCandidates(config),
        req.headers,
        config,
      );
    } catch (err) {
      if (
        !(err instanceof CodexPoolAuthenticationError) &&
        !(err instanceof CodexAuthContextError) &&
        !(err instanceof CodexAccountCooldownError) &&
        !(err instanceof CodexThreadAffinityExpiredError)
      ) {
        throw err;
      }
    }
  }

  const visionPlan = planVisionSidecar(
    config,
    route.provider,
    route.modelId,
    parsed,
    openAiSidecar,
  );
  const recordSidecarOutcome = openAiSidecar?.recordOutcome;
  if (visionPlan) {
    await describeImagesInPlace(
      parsed,
      visionPlan,
      openAiSidecar?.headers ?? selectedForwardHeaders,
      options.abortSignal,
      recordSidecarOutcome,
    );
  } else if (modelInList(route.provider.noVisionModels, route.modelId)) {
    stripImagesInPlace(parsed);
  }
  return openAiSidecar;
}

function createSidecar429Rotator(args: {
  config: OcxConfig;
  persistConfig: OcxConfig;
  route: RouteResult;
  parsed: OcxParsedRequest;
  adapter: ProviderAdapter;
}) {
  const { config, persistConfig, route, parsed, adapter } = args;
  return (
    retryAfter: string | null,
    hop?: { status?: number; headers?: Headers; message?: string },
  ) => {
    const hopRateLimit = hop?.headers
      ? rateLimitForFailure(
          route.providerName,
          hop.status ?? 429,
          hop.headers,
          adapter,
        )
      : null;
    const rotated = resolveOutcome({
      config,
      persistConfig,
      providerName: route.providerName,
      routedProvider: route.provider,
      status: hop?.status ?? 429,
      retryAfter,
      now: Date.now(),
      attemptedKey: route.provider.apiKey,
      promptCacheKey: parsed.options.promptCacheKey,
      message: hop?.message,
      rateLimit: hopRateLimit,
    });
    if (!rotated) return null;
    route.provider = rotated;
    return resolveAdapter(
      resolveWireProtocolOverride(
        route.providerName,
        route.modelId,
        route.provider,
      ),
      config.cacheRetention,
    );
  };
}

export function prepareMediaBridgeTools(
  parsed: OcxParsedRequest,
  imgPlan: NonNullable<Awaited<ReturnType<typeof planImageBridge>>> | undefined,
  vidPlan: NonNullable<Awaited<ReturnType<typeof planVideoBridge>>> | undefined,
): void {
  const priorTools = parsed.context.tools ?? [];
  const bridgeTools = [
    ...priorTools.filter((t) => {
      if (t.imageGeneration) return false;
      if (t.videoGeneration) return false;
      if (imgPlan && !t.namespace && imgPlan.toolNames.has(t.name))
        return false;
      if (
        imgPlan &&
        t.namespace &&
        imgPlan.toolNames.has(namespacedToolName(t.namespace, t.name))
      ) {
        return false;
      }
      if (vidPlan && !t.namespace && vidPlan.toolNames.has(t.name)) {
        return false;
      }
      return true;
    }),
  ];
  const existingNames = new Set(bridgeTools.map((t) => t.name));
  if (imgPlan && !existingNames.has(IMAGE_GEN_TOOL_NAME)) {
    bridgeTools.push(buildImageTool());
  }
  if (vidPlan && !existingNames.has(VIDEO_GEN_TOOL_NAME)) {
    bridgeTools.push(buildVideoTool());
  }
  parsed.context.tools = bridgeTools;

  const tc = parsed.options.toolChoice;
  const remapMediaToolName = (name: string): string => {
    if (
      imgPlan &&
      (name === "image_generation" ||
        name === "image_gen" ||
        imgPlan.toolNames.has(name))
    ) {
      return IMAGE_GEN_TOOL_NAME;
    }
    if (
      vidPlan &&
      (name === "video_generation" ||
        name === "video_gen" ||
        vidPlan.toolNames.has(name))
    ) {
      return VIDEO_GEN_TOOL_NAME;
    }
    return name;
  };
  if (
    (imgPlan || vidPlan) &&
    tc &&
    typeof tc === "object" &&
    "allowedTools" in tc &&
    Array.isArray(tc.allowedTools)
  ) {
    const mapped = tc.allowedTools.map(remapMediaToolName);
    parsed.options.toolChoice = { ...tc, allowedTools: [...new Set(mapped)] };
  } else if (
    (imgPlan || vidPlan) &&
    tc &&
    typeof tc === "object" &&
    "name" in tc &&
    typeof tc.name === "string"
  ) {
    const remapped = remapMediaToolName(tc.name);
    if (remapped !== tc.name) {
      parsed.options.toolChoice = { ...tc, name: remapped };
    }
  }
}

export async function dispatchSidecarBridges(args: {
  config: OcxConfig;
  persistConfig: OcxConfig;
  route: RouteResult;
  parsed: OcxParsedRequest;
  adapter: ProviderAdapter;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  selectedForwardHeaders: Headers;
  openAiSidecar?: ResolvedOpenAiForwardSidecar;
  routedCompaction: boolean;
  persistHardCap: (response: Response) => Promise<void>;
  continuationStateForResponse: (
    emitted?: OcxProviderContinuationState,
  ) => OcxProviderContinuationState | undefined;
}): Promise<Response | null> {
  const {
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
  } = args;

  const wsPlan = !routedCompaction
    ? planWebSearch(
        config,
        parsed,
        false,
        route.provider,
        route.modelId,
        openAiSidecar,
      )
    : undefined;
  const imgPlan = !routedCompaction
    ? await planImageBridge(config, parsed, route.provider)
    : undefined;
  const vidPlan = !routedCompaction
    ? await planVideoBridge(config, parsed, route.provider)
    : undefined;
  const canRunWebSearch = !!wsPlan && !adapter.runTurn;
  if ((imgPlan || vidPlan) && canRunWebSearch) {
    if (vidPlan) {
      process.stderr.write(
        "[videos] video bridge skipped: web search is active for this turn\n",
      );
    }
    if (imgPlan) {
      process.stderr.write(
        "[images] image bridge skipped: web search is active for this turn\n",
      );
    }
  }
  const on429 = createSidecar429Rotator({
    config,
    persistConfig,
    route,
    parsed,
    adapter,
  });

  if ((imgPlan || vidPlan) && (!wsPlan || adapter.runTurn)) {
    if (!parsed.stream) {
      return formatErrorResponse(
        400,
        "invalid_request_error",
        imgPlan
          ? "image bridge requires stream=true"
          : "video bridge requires stream=true",
      );
    } else {
      prepareMediaBridgeTools(parsed, imgPlan, vidPlan);
      const imgResponse = await runWithImageBridge({
        parsed,
        adapter,
        ...(imgPlan ? { plan: imgPlan } : {}),
        ...(vidPlan ? { videoPlan: vidPlan } : {}),
        forwardHeaders: selectedForwardHeaders,
        onAttemptSend: () =>
          noteAttemptSend(logCtx.activeAttempt, logCtx.usageLogInputTokens),
        abortSignal: options.abortSignal,
        maxRounds:
          imgPlan && vidPlan
            ? clampImageMaxRounds(
                Math.max(
                  config.images?.maxRounds ?? 3,
                  config.images?.videoMaxRounds ?? 2,
                ),
              )
            : imgPlan
              ? clampImageMaxRounds(config.images?.maxRounds)
              : clampImageMaxRounds(config.images?.videoMaxRounds ?? 2),
        connectTimeoutMs: config.connectTimeoutMs ?? 200_000,
        stallTimeoutSec: config.stallTimeoutSec,
        fetchImpl: providerFetch(route.provider),
        onRequestBuilt: (request) =>
          recordAdapterRequestMetadata(logCtx, request),
        ...(vidPlan?.timeoutMs ? { videoTimeoutMs: vidPlan.timeoutMs } : {}),
        onUsage: (usage) => {
          if (!logCtx.conversationId && parsed._cursorConversationId) {
            logCtx.conversationId = normalizeLogConversationId(
              parsed._cursorConversationId,
            );
          }
          logCtx.usageFromBridge = true;
          if (usage) {
            logCtx.usage = usage;
            if (logCtx.activeAttempt) logCtx.activeAttempt.usage = usage;
          }
        },
        on429,
        ...(options.onFirstOutput
          ? { onFirstOutput: options.onFirstOutput }
          : {}),
        ...(options.forceEmptyResponseId ? { forceEmptyResponseId: true } : {}),
        onCompletedResponse: (response, providerState) =>
          rememberResponseState(
            parsed._rawBody,
            response,
            continuationStateForResponse(providerState),
            adapterNeedsForcedContinuation(adapter.name)
              ? { force: true }
              : undefined,
          ),
      });
      await persistHardCap(imgResponse);
      if (imgResponse.body) {
        const imgTurnAc = new AbortController();
        return new Response(trackStreamLifetime(imgResponse.body, imgTurnAc), {
          status: imgResponse.status,
          headers: imgResponse.headers,
        });
      }
      return imgResponse;
    }
  }

  if (canRunWebSearch && wsPlan) {
    parsed.context.tools = [
      ...(parsed.context.tools ?? []),
      buildWebSearchTool(),
    ];
    noteAttemptSend(logCtx.activeAttempt, logCtx.usageLogInputTokens);
    const wsResponse = await runWithWebSearch({
      parsed,
      adapter,
      backend: wsPlan.backend,
      forwardProvider: wsPlan.forwardSidecar?.provider,
      anthropicSidecar: wsPlan.anthropicSidecar,
      hostedTool: wsPlan.hostedTool,
      selectedForwardHeaders:
        wsPlan.forwardSidecar?.headers ?? selectedForwardHeaders,
      settings: wsPlan.settings,
      maxSearches: wsPlan.maxSearches,
      ...(options.forceEmptyResponseId ? { forceEmptyResponseId: true } : {}),
      abortSignal: options.abortSignal,
      ...(options.onFirstOutput
        ? { onFirstOutput: options.onFirstOutput }
        : {}),
      onRequestBuilt: (request) =>
        recordAdapterRequestMetadata(logCtx, request),
      onUsage: (usage) => {
        logCtx.usageFromBridge = true;
        if (usage) {
          logCtx.usage = usage;
          if (logCtx.activeAttempt) logCtx.activeAttempt.usage = usage;
        }
      },
      recordSidecarOutcome: wsPlan.forwardSidecar?.recordOutcome,
      connectTimeoutMs: config.connectTimeoutMs ?? 200_000,
      routedModelStallTimeoutMs: wsPlan.routedModelStallTimeoutMs,
      stallTimeoutSec: wsPlan.stallTimeoutSec,
      on429,
    });
    await persistHardCap(wsResponse);
    if (wsResponse.body) {
      const wsTurnAc = new AbortController();
      return new Response(trackStreamLifetime(wsResponse.body, wsTurnAc), {
        status: wsResponse.status,
        headers: wsResponse.headers,
      });
    }
    return wsResponse;
  }

  return null;
}
