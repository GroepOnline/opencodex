import { formatErrorResponse } from "../../bridge";
import { multiAgentGuidanceEnabled } from "../../config";
import { isInjectionDebugEnabled } from "../../lib/debug-settings";
import { injectionDebugLog } from "../../lib/injection-debug-log";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { applyOpenAiVirtualModel } from "../../providers/openai-virtual-models";
import { parseRequest } from "../../responses/parser";
import {
  expandPreviousResponseInput,
  previousResponseProviderState,
} from "../../responses/state";
import type { RouteResult } from "../../router";
import type { OcxConfig, OcxParsedRequest } from "../../types";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { supportedLadderFor } from "../effort-policy";
import {
  catalogModelSupportsServiceTier,
  readConfiguredCodexServiceTier,
  recordAttemptRequestedEffort,
  requestLogSpeedLabel,
  type RequestLogContext,
} from "../request-log";
import {
  conversationIdFromResponsesRequest,
  sessionIdHeaderFromRequest,
} from "../request-log-conversation";
import {
  collabSurface,
  injectDeveloperMessage,
  multiAgentGuidanceText,
} from "./collaboration";
import { sanitizeEncryptedContentInPlace } from "./encrypted-payload";
import { isShadowSourceModel } from "./outcome-recorders";

function stripClaudeCanonicalFields(parsed: OcxParsedRequest): void {
  const raw = parsed._rawBody as Record<string, unknown> | undefined;
  if (raw) {
    delete raw.max_output_tokens;
    delete raw.temperature;
    delete raw.top_p;
    delete raw.stop;
    delete raw.user;
  }
  delete parsed.options.maxOutputTokens;
  delete parsed.options.temperature;
  delete parsed.options.topP;
  delete parsed.options.stopSequences;
}

async function applyMultiAgentGuidance(
  parsed: OcxParsedRequest,
  route: RouteResult,
  config: OcxConfig,
): Promise<void> {
  const guidance = await multiAgentGuidanceText(parsed, {
    multiAgentGuidanceEnabled: config.multiAgentGuidanceEnabled,
    injectionModel: config.injectionModel,
    injectionEffort: config.injectionEffort,
    subagentModels: config.subagentModels,
    subagentModelFallback: config.subagentModelFallback,
    injectionPrompt: config.injectionPrompt,
  });
  if (guidance) {
    injectDeveloperMessage(parsed, guidance);
    if (isInjectionDebugEnabled()) {
      injectionDebugLog(
        `[opencodex] ${route.modelId}: multi-agent guidance injected (surface=${collabSurface(parsed)}, guidanceEnabled=${multiAgentGuidanceEnabled(config)}, ${guidance.length} chars)`,
      );
    }
  } else if (isInjectionDebugEnabled() && collabSurface(parsed) !== null) {
    injectionDebugLog(
      `[opencodex] ${route.modelId}: collab surface=${collabSurface(parsed)}, guidance silent (effort=${parsed.options.reasoning ?? "unset"}, injectionModel=${config.injectionModel ?? "unset"})`,
    );
  }
}

async function applyEffortPolicyAndClamps(
  parsed: OcxParsedRequest,
  route: RouteResult,
  config: OcxConfig,
  req: Request,
  logCtx: RequestLogContext,
  finalSelectedModelId: string,
): Promise<void> {
  const { applyEffortCap, effortCapAppliesTo } =
    await import("../effort-policy");
  const surface = collabSurface(parsed);
  if (
    effortCapAppliesTo(
      surface,
      req.headers,
      config,
      parsed._compactionRequest === true,
    )
  ) {
    const capped = applyEffortCap(
      parsed,
      req.headers,
      config,
      supportedLadderFor(route),
    );
    if (capped) {
      logCtx.requestedEffort = `${capped.from}->${capped.to}`;
      if (isInjectionDebugEnabled()) {
        injectionDebugLog(
          `[opencodex] ${route.modelId}: effort cap applied (${capped.from} -> ${capped.to}, ${capped.subagent ? "sub-agent" : "main"} turn)`,
        );
      }
    }
  } else if (
    isInjectionDebugEnabled() &&
    (config.effortCap || config.subagentEffortCap)
  ) {
    injectionDebugLog(
      `[opencodex] ${route.modelId}: effort cap skipped (surface=${surface ?? "none"}, v2 feature only)`,
    );
  }

  const ladder = supportedLadderFor(route);
  if (
    ladder !== undefined &&
    ladder.length === 0 &&
    parsed.options.reasoning !== undefined
  ) {
    delete parsed.options.reasoning;
    const raw = parsed._rawBody as Record<string, unknown> | undefined;
    if (raw) delete raw.reasoning;
  }

  const { nativeEffortClamp, shouldApplyNativeEffortClamp } =
    await import("../../codex/catalog");
  const clamped = shouldApplyNativeEffortClamp(
    route.providerName,
    route.provider,
    finalSelectedModelId,
  )
    ? nativeEffortClamp(route.modelId, parsed.options.reasoning)
    : null;
  if (clamped) {
    parsed.options.reasoning = clamped;
    const raw = parsed._rawBody as
      { reasoning?: { effort?: string } } | undefined;
    if (raw?.reasoning && typeof raw.reasoning === "object") {
      raw.reasoning.effort = clamped;
    }
    logCtx.requestedEffort = `${logCtx.requestedEffort ?? "max"}->${clamped}`;
  }
}

/**
 * Apply every route-dependent request mutation against the final selected route.
 * Must run only after subagent fallback has settled the model/provider.
 */
export async function applyFinalRouteRequestNormalization(args: {
  parsed: OcxParsedRequest;
  route: RouteResult;
  config: OcxConfig;
  req: Request;
  logCtx: RequestLogContext;
}): Promise<void> {
  const { parsed, route, config, req, logCtx } = args;

  if (route.modelId !== parsed.modelId) {
    if (parsed._rawBody && typeof parsed._rawBody === "object") {
      (parsed._rawBody as { model?: string }).model = route.modelId;
    }
    parsed.modelId = route.modelId;
  }
  route.provider = resolveWireProtocolOverride(
    route.providerName,
    route.modelId,
    route.provider,
  );
  if (
    logCtx.surface === "claude" &&
    isCanonicalOpenAiForwardProvider(route.provider)
  ) {
    stripClaudeCanonicalFields(parsed);
  }
  logCtx.model = route.modelId;
  logCtx.provider = route.providerName;
  logCtx.providerConfigKey = route.providerName;
  logCtx.providerAdapter = route.provider.adapter;

  const finalSelectedModelId = route.modelId;
  applyOpenAiVirtualModel(parsed, route, logCtx);

  if (
    config.fastMode !== undefined &&
    route.provider.adapter === "openai-responses"
  ) {
    const tier = config.fastMode ? "priority" : undefined;
    if (parsed._rawBody && typeof parsed._rawBody === "object") {
      if (tier) {
        (parsed._rawBody as Record<string, unknown>).service_tier = tier;
      } else {
        delete (parsed._rawBody as Record<string, unknown>).service_tier;
      }
    }
    parsed.options.serviceTier = tier;
  }

  await applyMultiAgentGuidance(parsed, route, config);
  await applyEffortPolicyAndClamps(
    parsed,
    route,
    config,
    req,
    logCtx,
    finalSelectedModelId,
  );
  recordAttemptRequestedEffort(logCtx);
  logCtx.modelSupportsServiceTier = catalogModelSupportsServiceTier(
    route.modelId,
    logCtx.requestedServiceTier ?? logCtx.configuredServiceTier,
  );
}

export function parseAndInitializeResponsesRequest(args: {
  req: Request;
  rawBody: unknown;
  config: OcxConfig;
  logCtx: RequestLogContext;
}): { ok: true; parsed: OcxParsedRequest } | { ok: false; response: Response } {
  const { req, rawBody, config, logCtx } = args;
  const body = expandPreviousResponseInput(rawBody);
  const previousResponseInputExpanded = body !== rawBody;

  const rewritten = sanitizeEncryptedContentInPlace(
    (body as { input?: unknown } | undefined)?.input,
  );
  if (rewritten > 0) {
    process.stderr.write(
      `[opencodex] rewrote ${rewritten} plaintext encrypted_content part(s) to input_text (spawn-message compatibility)\n`,
    );
  }

  let parsed: OcxParsedRequest;
  try {
    parsed = parseRequest(body);
    if (previousResponseInputExpanded) {
      parsed._previousResponseInputExpanded = true;
    }
    parsed._providerContinuation = previousResponseProviderState(
      parsed.previousResponseId,
    );
    parsed._cursorConversationId =
      parsed._providerContinuation?.cursor?.conversationId;
    const clientThreadId = req.headers.get("x-codex-parent-thread-id")?.trim();
    if (clientThreadId) parsed._clientThreadId = clientThreadId;
  } catch (err) {
    const rawModel = (body as { model?: unknown } | null)?.model;
    if (typeof rawModel === "string" && rawModel.trim()) {
      logCtx.requestedModel = rawModel.trim();
      logCtx.model = rawModel.trim();
    }
    return {
      ok: false,
      response: formatErrorResponse(
        400,
        "invalid_request_error",
        err instanceof Error ? err.message : String(err),
      ),
    };
  }

  if (!logCtx.conversationId) {
    logCtx.conversationId = conversationIdFromResponsesRequest({
      clientThreadId: parsed._clientThreadId,
      sessionIdHeader: sessionIdHeaderFromRequest(req.headers),
      threadIdHeader: req.headers.get("thread-id"),
      cursorConversationId: parsed._cursorConversationId,
    });
  }
  logCtx.stream ??= parsed.stream;
  logCtx.requestedModel = parsed.modelId;
  logCtx.requestedEffort = parsed.options.reasoning;
  logCtx.requestedServiceTier = parsed.options.serviceTier;
  logCtx.requestedSpeedLabel = requestLogSpeedLabel(parsed.options.serviceTier);
  logCtx.configuredServiceTier = readConfiguredCodexServiceTier();
  logCtx.configuredSpeedLabel = requestLogSpeedLabel(
    logCtx.configuredServiceTier,
  );

  const sci = config.shadowCallIntercept;
  if (
    sci?.enabled &&
    sci.model &&
    isShadowSourceModel(parsed.modelId, sci.sourceModels)
  ) {
    const original = parsed.modelId;
    parsed.modelId = sci.model;
    if (parsed._rawBody && typeof parsed._rawBody === "object") {
      (parsed._rawBody as { model?: string }).model = sci.model;
    }
    parsed.options.reasoning = "low";
    if (parsed._rawBody && typeof parsed._rawBody === "object") {
      (parsed._rawBody as Record<string, unknown>).reasoning = {
        effort: "low",
      };
    }
    (logCtx as unknown as Record<string, unknown>).shadowCallRewrittenFrom =
      original;
    parsed._cursorIsolateConversation = true;
  }
  if (parsed._compactionRequest === true) {
    parsed._cursorIsolateConversation = true;
  }
  return { ok: true, parsed };
}
