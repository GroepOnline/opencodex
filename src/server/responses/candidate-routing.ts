import { selectCandidate, selectHopChain } from "../../availability";
import { formatErrorResponse } from "../../bridge";
import type { CodexAuthContext } from "../../codex/auth-context";
import {
  formatCodexProviderForLog,
  previewCodexAccountForRequest,
} from "../../codex/routing";
import {
  applySubagentModelFallback,
  maybePrimeSubagentQuota,
} from "../../codex/subagent-model-fallback";
import { NoAvailableComboTargetsError } from "../../combos";
import { isInjectionDebugEnabled } from "../../lib/debug-settings";
import { injectionDebugLog } from "../../lib/injection-debug-log";
import type { OAuthAccessSnapshot } from "../../oauth";
import {
  buildOAuthPoolSessionKey,
  isOAuthAccountPoolEnabled,
  isOAuthPoolProvider,
} from "../../oauth/pool-registry";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { slugsEquivalent } from "../../providers/slug-codec";
import { routeModel, type RouteResult } from "../../router";
import type {
  OcxConfig,
  OcxParsedRequest,
  OcxProviderContinuationState,
} from "../../types";
import {
  resolveAdapter,
  resolveWireProtocolOverride,
} from "../adapter-resolve";
import {
  ForwardAdmissionCredentialError,
  validateForwardAdmissionCredential,
} from "../auth-cors";
import { isThreadSpawnRequest } from "../effort-policy";
import {
  bindLogFromSelectCandidate,
  sealRequestAttemptIdentity,
  type RequestLogContext,
} from "../request-log";
import { sessionIdHeaderFromRequest } from "../request-log-conversation";
import {
  comboUnavailableResponse,
  unreadableEncryptedAgentTaskResponse,
} from "./error-responses";
import { codexLogAccountId } from "./outcome-recorders";
import { selectCandidateFailResponse } from "./select-http";
import type { HandleResponsesOptions } from "./types";

export function resolveRouteWithSubagentFallback(args: {
  req: Request;
  config: OcxConfig;
  parsed: OcxParsedRequest;
  route: RouteResult;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  unreadableEncryptedAgentTask: boolean;
}):
  | {
      ok: true;
      route: RouteResult;
      subagentFallbackAccountId: string | null;
      subagentQuotaFailureModel: string;
    }
  | { ok: false; response: Response } {
  const { req, config, parsed, logCtx, options, unreadableEncryptedAgentTask } =
    args;
  let route = args.route;
  let subagentFallbackAccountId = config.activeCodexAccountId ?? null;
  let subagentQuotaFailureModel = parsed.modelId;

  if (isThreadSpawnRequest(req.headers) && !options.comboAttempt) {
    const threadId = req.headers.get("x-codex-parent-thread-id");
    const previewAccountId = previewCodexAccountForRequest(threadId, config);
    subagentFallbackAccountId =
      previewAccountId ?? config.activeCodexAccountId ?? null;
    const fallback = applySubagentModelFallback(
      parsed,
      req.headers,
      config,
      previewAccountId,
      Date.now(),
      unreadableEncryptedAgentTask,
    );
    if (fallback) {
      (logCtx as unknown as Record<string, unknown>).subagentModelFallbackFrom =
        fallback.from;
      (logCtx as unknown as Record<string, unknown>).subagentModelFallbackTo =
        fallback.to;
      if (isInjectionDebugEnabled()) {
        injectionDebugLog(
          `[opencodex] subagent model fallback ${fallback.from} -> ${fallback.to}`,
        );
      }
    }
    subagentQuotaFailureModel = fallback?.to ?? parsed.modelId;
    if (fallback?.to && !slugsEquivalent(fallback.to, route.modelId)) {
      try {
        route = routeModel(config, fallback.to);
      } catch (err) {
        if (err instanceof NoAvailableComboTargetsError) {
          return { ok: false, response: comboUnavailableResponse(err.message) };
        }
        return {
          ok: false,
          response: formatErrorResponse(
            404,
            "invalid_request_error",
            err instanceof Error ? err.message : String(err),
          ),
        };
      }
    }
  }
  return {
    ok: true,
    route,
    subagentFallbackAccountId,
    subagentQuotaFailureModel,
  };
}

export async function resolveCandidateAndAdapter(args: {
  req: Request;
  config: OcxConfig;
  route: RouteResult;
  parsed: OcxParsedRequest;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
}) {
  const { req, config, route, parsed, logCtx, options } = args;
  const isOAuth401ReplayProvider =
    (route.providerName === "xai" ||
      route.providerName === "github-copilot" ||
      route.providerName === "kiro") &&
    route.provider.authMode === "oauth";
  const oauthPoolProvider =
    isOAuthPoolProvider(route.providerName) &&
    route.provider.authMode === "oauth"
      ? route.providerName
      : null;
  const oauthPoolSessionKey = oauthPoolProvider
    ? buildOAuthPoolSessionKey(oauthPoolProvider, {
        sessionIdHeader: sessionIdHeaderFromRequest(req.headers),
        threadIdHeader: req.headers.get("thread-id"),
        promptCacheKey:
          typeof parsed.options.promptCacheKey === "string"
            ? parsed.options.promptCacheKey
            : null,
        clientThreadId:
          typeof parsed._clientThreadId === "string"
            ? parsed._clientThreadId
            : null,
        promptCacheKeyIsSharedCohort:
          options.promptCacheKeyIsSharedCohort === true,
        cursorConversationId: parsed._cursorConversationId,
        parsed,
      })
    : null;
  const antigravityPoolOwns429 =
    route.providerName === "google-antigravity" &&
    isOAuthAccountPoolEnabled("google-antigravity", config);
  const pick = await selectCandidate({
    providerName: route.providerName,
    config,
    routedProvider: route.provider,
    sessionKey: oauthPoolSessionKey,
    promptCacheKey: parsed.options.promptCacheKey,
    headers: req.headers,
    mode: route.codexAccountMode,
    modelId: route.modelId,
  });
  if (!pick.ok) {
    return {
      ok: false as const,
      response: selectCandidateFailResponse(pick, {
        providerName: route.providerName,
        config,
      }),
    };
  }
  route.provider = pick.provider;
  const authCtx: CodexAuthContext = pick.authCtx ?? {
    kind: "main",
    accountId: null,
  };
  const selectedForwardHeaders = pick.headers ?? req.headers;
  options.onCodexAuthContextResolved?.(
    route.codexAccountMode ? pick.authCtx : undefined,
  );
  logCtx.provider = formatCodexProviderForLog(
    route.providerName,
    codexLogAccountId(authCtx),
    config,
  );
  const identityScope = codexLogAccountId(authCtx);
  if (identityScope) parsed._cursorIdentityScope = identityScope;
  const subagentFallbackAccountId =
    authCtx.kind === "pool" || authCtx.kind === "main-pool"
      ? authCtx.accountId
      : (config.activeCodexAccountId ?? null);
  if (pick.logProvider) logCtx.provider = pick.logProvider;
  let anthropicPoolAccountId: string | null = null;
  let googleAntigravityPoolAccountId: string | null = null;
  let cursorPoolAccountId: string | null = null;
  if (pick.oauthPool?.pool === "anthropic") {
    anthropicPoolAccountId = pick.oauthPool.accountId;
  } else if (pick.oauthPool?.pool === "google-antigravity") {
    googleAntigravityPoolAccountId = pick.oauthPool.accountId;
  } else if (pick.oauthPool?.pool === "cursor") {
    cursorPoolAccountId = pick.oauthPool.accountId;
    parsed._cursorIdentityScope = pick.oauthPool.accountId;
  }
  bindLogFromSelectCandidate(logCtx, pick, { config });
  const sentOAuthSnapshot: OAuthAccessSnapshot | undefined =
    isOAuth401ReplayProvider && pick.oauthSnapshot
      ? pick.oauthSnapshot
      : undefined;
  if (route.providerName === "kiro" && pick.oauthSnapshot) {
    parsed._kiroAuthContext = { ...(pick.oauthSnapshot.kiro ?? {}) };
  }
  const adapterProvider = resolveWireProtocolOverride(
    route.providerName,
    route.modelId,
    route.provider,
  );
  const adapter = resolveAdapter(adapterProvider, config.cacheRetention);
  logCtx.providerAdapter = adapter.name;
  sealRequestAttemptIdentity(
    logCtx.activeAttempt,
    logCtx.provider,
    adapter.name,
  );
  return {
    ok: true as const,
    authCtx,
    selectedForwardHeaders,
    subagentFallbackAccountId,
    adapter,
    isOAuth401ReplayProvider,
    sentOAuthSnapshot,
    anthropicPoolAccountId,
    googleAntigravityPoolAccountId,
    cursorPoolAccountId,
    oauthPoolSessionKey,
    antigravityPoolOwns429,
  };
}

export function buildContinuationStateResolver(parsed: OcxParsedRequest) {
  return (
    emitted?: OcxProviderContinuationState,
  ): OcxProviderContinuationState | undefined => {
    const cursorConversationId = parsed._cursorConversationId;
    const inherited = parsed._providerContinuation;
    if (!emitted && !inherited && !cursorConversationId) return undefined;
    return {
      ...(inherited ?? {}),
      ...(emitted ?? {}),
      ...(inherited?.kiro || emitted?.kiro
        ? { kiro: { ...(inherited?.kiro ?? {}), ...(emitted?.kiro ?? {}) } }
        : {}),
      ...(cursorConversationId
        ? {
            cursor: {
              ...(inherited?.cursor ?? {}),
              ...(emitted?.cursor ?? {}),
              conversationId: cursorConversationId,
            },
          }
        : {}),
    };
  };
}

export function validatePreNormalizationGuards(args: {
  route: RouteResult;
  unreadableEncryptedAgentTask: boolean;
  hasUnexpandedPreviousResponse: boolean;
}): Response | null {
  const { route, unreadableEncryptedAgentTask, hasUnexpandedPreviousResponse } =
    args;
  if (
    !isCanonicalOpenAiForwardProvider(route.provider) &&
    unreadableEncryptedAgentTask
  ) {
    return unreadableEncryptedAgentTaskResponse();
  }
  if (
    hasUnexpandedPreviousResponse &&
    isCanonicalOpenAiForwardProvider(route.provider)
  ) {
    return formatErrorResponse(
      400,
      "invalid_request_error",
      "OpenAI forward continuation state is unavailable or expired; start a new session instead of reusing this previous_response_id.",
    );
  }
  return null;
}

export function validateDirectForwardAdmission(args: {
  route: RouteResult;
  req: Request;
  config: OcxConfig;
}): Response | null {
  if (args.route.codexAccountMode !== "direct") return null;
  try {
    validateForwardAdmissionCredential(args.req.headers, args.config);
  } catch (err) {
    if (err instanceof ForwardAdmissionCredentialError) {
      return formatErrorResponse(401, "authentication_error", err.message);
    }
    throw err;
  }
  return null;
}

export async function resolveInitialRouteAndFallbacks(args: {
  req: Request;
  originalBody: unknown;
  parsed: OcxParsedRequest;
  config: OcxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  unreadableEncryptedAgentTask: boolean;
  dispatchCombo: (args: {
    req: Request;
    rawBody: unknown;
    comboId: string;
    config: OcxConfig;
    logCtx: RequestLogContext;
    options: HandleResponsesOptions;
  }) => Promise<Response>;
}): Promise<
  | {
      ok: true;
      route: RouteResult;
      subagentQuotaFailureModel: string;
      hasUnexpandedPreviousResponse: boolean;
    }
  | { ok: false; response: Response }
> {
  const {
    req,
    originalBody,
    parsed,
    config,
    logCtx,
    options,
    unreadableEncryptedAgentTask,
    dispatchCombo,
  } = args;
  let route: RouteResult;
  try {
    route = routeModel(config, parsed.modelId);
  } catch (err) {
    if (err instanceof NoAvailableComboTargetsError) {
      return { ok: false, response: comboUnavailableResponse(err.message) };
    }
    return {
      ok: false,
      response: formatErrorResponse(
        404,
        "invalid_request_error",
        err instanceof Error ? err.message : String(err),
      ),
    };
  }
  logCtx.model = route.modelId;
  logCtx.provider = route.providerName;
  logCtx.providerConfigKey = route.providerName;
  logCtx.providerAdapter = route.provider.adapter;

  const hasUnexpandedPreviousResponse =
    !!parsed.previousResponseId &&
    parsed._previousResponseInputExpanded !== true;
  if (
    isThreadSpawnRequest(req.headers) &&
    !(
      hasUnexpandedPreviousResponse &&
      isCanonicalOpenAiForwardProvider(route.provider)
    )
  ) {
    await maybePrimeSubagentQuota(config);
  }

  if (!options.comboAttempt && !isThreadSpawnRequest(req.headers)) {
    const chain = selectHopChain(config, {
      provider: route.providerName,
      modelId: route.modelId,
    });
    if (chain) {
      return {
        ok: false,
        response: await dispatchCombo({
          req,
          rawBody: originalBody,
          comboId: chain.comboId,
          config: chain.config,
          logCtx,
          options: {
            ...options,
            providerFallbackAttempt: chain.preservePhysicalIdentity,
            persistConfig: options.persistConfig ?? config,
          },
        }),
      };
    }
  }

  const resolvedRoute = resolveRouteWithSubagentFallback({
    req,
    config,
    parsed,
    route,
    logCtx,
    options,
    unreadableEncryptedAgentTask,
  });
  if (!resolvedRoute.ok) return resolvedRoute;
  return {
    ok: true,
    route: resolvedRoute.route,
    subagentQuotaFailureModel: resolvedRoute.subagentQuotaFailureModel,
    hasUnexpandedPreviousResponse,
  };
}
