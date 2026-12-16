import {
  isAccountPoolHopStatus,
  isOauthAccountPoolHopStatus,
  keyPoolCanHop,
  resolveAnthropicPoolOutcome,
  resolveGoogleAntigravityPoolOutcome,
  resolveOutcome,
} from "../../availability";
import { rateLimitForFailure } from "../../availability/rate-limit-parse";
import { formatErrorResponse } from "../../bridge";
import {
  forceRefreshOAuthAccessSnapshot,
  getOAuthCredentialApiBaseUrl,
  type OAuthAccessSnapshot,
} from "../../oauth";
import {
  getOAuthPoolMaxFailoversPerRequest,
  isOAuthAccountPoolEnabled,
} from "../../oauth/pool-registry";
import { findKeyPoolEntryId } from "../../providers/api-keys";
import { resolveProviderTransport } from "../../providers/xai-transport";
import type { AttemptRecoveryKind } from "../../usage/log";
import {
  resolveAdapter,
  resolveWireProtocolOverride,
} from "../adapter-resolve";
import { shouldAttemptImageTierRetry } from "../image-retry";
import {
  bindLogProviderAccount,
  sealRequestAttemptIdentity,
} from "../request-log";
import {
  peekUpstreamErrorText,
  upstreamAllowsRotateOrCool,
} from "./outcome-recorders";
import {
  cancelResponseBodySafe,
  handleTranslatedTerminalError,
  rebuildAndRefetch,
  type TranslatedRecoveryState,
  type TranslatedUpstreamContext,
} from "./translated-transport";

export {
  sendInitialTranslatedRequest,
  type TranslatedRecoveryState,
  type TranslatedUpstreamContext,
} from "./translated-transport";

async function tryOAuth401Replay(
  ctx: TranslatedUpstreamContext,
  state: TranslatedRecoveryState,
  imageTierBias: number,
): Promise<"continue" | { failed: Response }> {
  const { config, route, parsed, cleanupUpstreamAbort } = ctx;
  cancelResponseBodySafe(state.upstreamResponse);
  let refreshed: OAuthAccessSnapshot;
  try {
    refreshed = await forceRefreshOAuthAccessSnapshot(state.sentOAuthSnapshot!);
  } catch (err) {
    cleanupUpstreamAbort();
    return {
      failed: formatErrorResponse(
        401,
        "authentication_error",
        err instanceof Error ? err.message : String(err),
      ),
    };
  }
  state.sentOAuthSnapshot = refreshed;
  if (route.providerName === "kiro") {
    parsed._kiroAuthContext = { ...(refreshed.kiro ?? {}) };
  }
  const refreshedProvider = resolveProviderTransport(
    route.providerName,
    { ...route.provider, apiKey: refreshed.accessToken },
    parsed.options.promptCacheKey,
    route.providerName === "github-copilot"
      ? getOAuthCredentialApiBaseUrl(route.providerName)
      : undefined,
  );
  route.provider = refreshedProvider;
  state.activeAdapter = resolveAdapter(
    resolveWireProtocolOverride(
      route.providerName,
      route.modelId,
      refreshedProvider,
    ),
    config.cacheRetention,
  );
  const result = await rebuildAndRefetch(
    ctx,
    state,
    imageTierBias,
    "oauth-401",
  );
  if ("failed" in result) return result;
  state.upstreamResponse = result;
  return "continue";
}

async function tryKeyPoolRotationLoop(
  ctx: TranslatedUpstreamContext,
  state: TranslatedRecoveryState,
  imageTierBias: number,
  canRotate: (r: Response) => Promise<boolean>,
): Promise<Response | null> {
  const { config, persistConfig, route, parsed, logCtx, options } = ctx;
  while (
    isAccountPoolHopStatus(state.upstreamResponse.status) &&
    keyPoolCanHop(route.provider) &&
    (await canRotate(state.upstreamResponse))
  ) {
    const hopMessage = await peekUpstreamErrorText(
      state.upstreamResponse,
      options.abortSignal,
    );
    const hopRateLimit = rateLimitForFailure(
      route.providerName,
      state.upstreamResponse.status,
      state.upstreamResponse.headers,
      state.activeAdapter,
    );
    const rotated = resolveOutcome({
      config,
      persistConfig,
      providerName: route.providerName,
      routedProvider: route.provider,
      status: state.upstreamResponse.status,
      retryAfter: state.upstreamResponse.headers.get("retry-after"),
      now: Date.now(),
      attemptedKey: route.provider.apiKey,
      promptCacheKey: parsed.options.promptCacheKey,
      message: hopMessage,
      rateLimit: hopRateLimit,
    });
    if (!rotated) break;
    cancelResponseBodySafe(state.upstreamResponse);
    route.provider = rotated;
    state.activeAdapter = resolveAdapter(
      resolveWireProtocolOverride(
        route.providerName,
        route.modelId,
        route.provider,
      ),
      config.cacheRetention,
    );
    const hoppedKeyId = findKeyPoolEntryId(
      config.providers[route.providerName] ?? rotated,
      rotated.apiKey,
    );
    if (hoppedKeyId) {
      bindLogProviderAccount(
        logCtx,
        "key-pool",
        route.providerName,
        hoppedKeyId,
      );
    }
    const result = await rebuildAndRefetch(
      ctx,
      state,
      imageTierBias,
      "key-429",
    );
    if ("failed" in result) return result.failed;
    state.upstreamResponse = result;
  }
  return null;
}

async function tryOAuthPoolRotationLoop(
  ctx: TranslatedUpstreamContext,
  state: TranslatedRecoveryState,
  imageTierBias: number,
  pool: "anthropic" | "google-antigravity",
  canRotate: (r: Response) => Promise<boolean>,
): Promise<Response | null> {
  const { config, route, logCtx, oauthPoolSessionKey } = ctx;
  const getAccountId = () =>
    pool === "anthropic"
      ? state.anthropicPoolAccountId
      : state.googleAntigravityPoolAccountId;
  const getFailovers = () =>
    pool === "anthropic"
      ? state.anthropicPoolFailovers
      : state.googleAntigravityPoolFailovers;
  const resolvePoolOutcome =
    pool === "anthropic"
      ? resolveAnthropicPoolOutcome
      : resolveGoogleAntigravityPoolOutcome;
  const recoveryKind: AttemptRecoveryKind =
    pool === "anthropic"
      ? "anthropic-oauth-429"
      : "google-antigravity-oauth-429";

  while (
    isOauthAccountPoolHopStatus(state.upstreamResponse.status) &&
    getAccountId() &&
    isOAuthAccountPoolEnabled(pool, config) &&
    getFailovers() < getOAuthPoolMaxFailoversPerRequest(pool) &&
    (await canRotate(state.upstreamResponse))
  ) {
    const hop = await resolvePoolOutcome({
      config,
      status: state.upstreamResponse.status,
      failedAccountId: getAccountId()!,
      routedProvider: route.provider,
      retryAfter: state.upstreamResponse.headers.get("retry-after"),
      sessionKey: oauthPoolSessionKey,
    });
    if (!hop) break;
    try {
      const nextAdapter = resolveAdapter(
        resolveWireProtocolOverride(
          route.providerName,
          route.modelId,
          hop.provider,
        ),
        config.cacheRetention,
      );
      sealRequestAttemptIdentity(
        logCtx.activeAttempt,
        hop.logProvider,
        nextAdapter.name,
        hop.accountId,
      );
      if (pool === "anthropic") {
        state.anthropicPoolAccountId = hop.accountId;
        state.anthropicPoolFailovers += 1;
      } else {
        state.googleAntigravityPoolAccountId = hop.accountId;
        state.googleAntigravityPoolFailovers += 1;
      }
      bindLogProviderAccount(logCtx, "oauth", pool, hop.accountId);
      route.provider = hop.provider;
      logCtx.provider = hop.logProvider;
      state.activeAdapter = nextAdapter;
    } catch {
      break;
    }
    cancelResponseBodySafe(state.upstreamResponse);
    const result = await rebuildAndRefetch(
      ctx,
      state,
      imageTierBias,
      recoveryKind,
    );
    if ("failed" in result) return result.failed;
    state.upstreamResponse = result;
  }
  return null;
}

export async function runTranslatedRecoveryLoop(
  ctx: TranslatedUpstreamContext,
  state: TranslatedRecoveryState,
): Promise<Response | null> {
  if (state.upstreamResponse.ok) return null;
  let imageTierBias = 0;
  let imageRetryAttempted = false;
  let oauth401ReplayAttempted = false;
  const canRotateOrCoolFailure = async (
    response: Response,
  ): Promise<boolean> => {
    if ((ctx.options.attemptBudget?.remaining ?? 0) === 0) return false;
    return upstreamAllowsRotateOrCool(
      state.activeAdapter.name,
      response,
      ctx.options.abortSignal,
    );
  };

  for (;;) {
    if (
      state.upstreamResponse.status === 401 &&
      ctx.isOAuth401ReplayProvider &&
      state.sentOAuthSnapshot &&
      !oauth401ReplayAttempted &&
      (ctx.options.attemptBudget?.remaining ?? 1) > 0
    ) {
      oauth401ReplayAttempted = true;
      const replay = await tryOAuth401Replay(ctx, state, imageTierBias);
      if (replay !== "continue") return replay.failed;
      continue;
    }

    const keyFail = await tryKeyPoolRotationLoop(
      ctx,
      state,
      imageTierBias,
      canRotateOrCoolFailure,
    );
    if (keyFail) return keyFail;

    const anthropicFail = await tryOAuthPoolRotationLoop(
      ctx,
      state,
      imageTierBias,
      "anthropic",
      canRotateOrCoolFailure,
    );
    if (anthropicFail) return anthropicFail;

    const antigravityFail = await tryOAuthPoolRotationLoop(
      ctx,
      state,
      imageTierBias,
      "google-antigravity",
      canRotateOrCoolFailure,
    );
    if (antigravityFail) return antigravityFail;

    if (
      shouldAttemptImageTierRetry({
        status: state.upstreamResponse.status,
        adapterName: state.activeAdapter.name,
        parsed: ctx.parsed,
        alreadyAttempted: imageRetryAttempted,
      })
    ) {
      imageRetryAttempted = true;
      imageTierBias = 1;
      cancelResponseBodySafe(state.upstreamResponse);
      const result = await rebuildAndRefetch(
        ctx,
        state,
        imageTierBias,
        "image-413",
      );
      if ("failed" in result) return result.failed;
      state.upstreamResponse = result;
      continue;
    }
    break;
  }

  if (!state.upstreamResponse.ok) {
    return handleTranslatedTerminalError(ctx, state.upstreamResponse);
  }
  return null;
}
