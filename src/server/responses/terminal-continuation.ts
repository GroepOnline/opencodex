import { sanitizeCloudflareBlockPayload } from "../../adapters/upstream-http-error";
import {
  isAccountPoolHopStatus,
  isOauthAccountPoolExhausted,
  isOauthAccountPoolHopStatus,
  recordCapOutcome,
  resolveAnthropicPoolOutcome,
  resolveOutcome,
} from "../../availability";
import { cancelBodyOnAbort } from "../../lib/abort";
import { readBoundedErrorText } from "../../lib/bounded-body";
import { redactSecretString } from "../../lib/redact";
import {
  applyUpstreamRecoveryInit,
  fetchWithResetRetry,
} from "../../lib/upstream-retry";
import {
  getOAuthPoolMaxFailoversPerRequest,
  isOAuthAccountPoolEnabled,
} from "../../oauth/pool-registry";
import type { AdapterEvent, OcxParsedRequest } from "../../types";
import {
  resolveAdapter,
  resolveWireProtocolOverride,
} from "../adapter-resolve";
import { shouldAttemptImageTierRetry } from "../image-retry";
import {
  bindLogProviderAccount,
  noteAttemptSend,
  recordAdapterRequestMetadata,
  sealRequestAttemptIdentity,
} from "../request-log";
import { classifyAdapterBuildRequestError } from "./error-responses";
import {
  fetchWithHeaderTimeout,
  providerFetch,
  safeHostLabel,
} from "./fetch-helpers";
import {
  peekUpstreamErrorText,
  upstreamAllowsRotateOrCool,
} from "./outcome-recorders";
import type {
  TranslatedRecoveryState,
  TranslatedUpstreamContext,
} from "./recovery-loop";

function cancelBodySafe(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    /* already closed */
  }
}

async function fetchSingleContinuationResponse(
  ctx: TranslatedUpstreamContext,
  state: TranslatedRecoveryState,
  nextParsed: OcxParsedRequest,
  imageTierBias: number,
): Promise<
  { ok: true; response: Response } | { ok: false; event: AdapterEvent }
> {
  const {
    route,
    logCtx,
    options,
    selectedForwardHeaders,
    upstream,
    connectMs,
    antigravityPoolOwns429,
  } = ctx;
  let continuationRequest;
  try {
    continuationRequest = await state.activeAdapter.buildRequest(nextParsed, {
      headers: selectedForwardHeaders,
      ...(imageTierBias > 0 ? { imageTierBias } : {}),
    });
  } catch (error) {
    const classified = classifyAdapterBuildRequestError(
      error,
      options.abortSignal,
    );
    return {
      ok: false,
      event: {
        type: "error",
        message: classified.message,
        status: classified.status,
      },
    };
  }
  recordAdapterRequestMetadata(logCtx, continuationRequest);
  const continuationEstimate =
    typeof continuationRequest.usageLog?.inputTokens === "number"
      ? continuationRequest.usageLog.inputTokens
      : undefined;
  if (continuationEstimate !== undefined) {
    logCtx.usageLogInputTokens = continuationEstimate;
  }
  try {
    if (state.activeAdapter.fetchResponse) {
      noteAttemptSend(logCtx.activeAttempt, continuationEstimate);
      const response = await state.activeAdapter.fetchResponse(
        continuationRequest,
        {
          abortSignal: upstream.signal,
          timeoutMs: connectMs,
          skip429Retry: antigravityPoolOwns429,
          stream: nextParsed.stream,
        },
      );
      return { ok: true, response };
    }
    const response = await fetchWithResetRetry(
      (recovery) => {
        noteAttemptSend(logCtx.activeAttempt, continuationEstimate, recovery);
        return fetchWithHeaderTimeout(
          continuationRequest.url,
          applyUpstreamRecoveryInit(
            {
              method: continuationRequest.method,
              headers: continuationRequest.headers,
              body: continuationRequest.body,
            },
            recovery,
          ),
          upstream.signal,
          connectMs,
          nextParsed.stream,
          providerFetch(route.provider),
        );
      },
      {
        abortSignal: upstream.signal,
        label: safeHostLabel(continuationRequest.url),
      },
    );
    return { ok: true, response };
  } catch (error) {
    if (options.abortSignal?.aborted) {
      return {
        ok: false,
        event: {
          type: "error",
          message: "client closed request during terminal continuation",
          status: 499,
        },
      };
    }
    return {
      ok: false,
      event: {
        type: "error",
        message: `Provider continuation failed: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
}

async function tryContinuationKeyOrPoolRotation(
  ctx: TranslatedUpstreamContext,
  state: TranslatedRecoveryState,
  nextParsed: OcxParsedRequest,
  response: Response,
): Promise<boolean> {
  const { config, persistConfig, route, logCtx, options, oauthPoolSessionKey } =
    ctx;
  const needsPoolOutcome =
    isAccountPoolHopStatus(response.status) || response.status === 402;
  const hopMessage = needsPoolOutcome
    ? await peekUpstreamErrorText(response, options.abortSignal)
    : undefined;
  if (needsPoolOutcome) {
    const rotated = resolveOutcome({
      config,
      persistConfig,
      providerName: route.providerName,
      routedProvider: route.provider,
      status: response.status,
      retryAfter: response.headers.get("retry-after"),
      now: Date.now(),
      attemptedKey: route.provider.apiKey,
      promptCacheKey: nextParsed.options.promptCacheKey,
      message: hopMessage,
    });
    if (rotated) {
      cancelBodySafe(response);
      route.provider = rotated;
      state.activeAdapter = resolveAdapter(
        resolveWireProtocolOverride(
          route.providerName,
          route.modelId,
          route.provider,
        ),
        config.cacheRetention,
      );
      return true;
    }
  }
  if (
    isOauthAccountPoolHopStatus(response.status) &&
    state.anthropicPoolAccountId &&
    isOAuthAccountPoolEnabled("anthropic", config) &&
    state.anthropicPoolFailovers <
      getOAuthPoolMaxFailoversPerRequest("anthropic") &&
    (await upstreamAllowsRotateOrCool(
      state.activeAdapter.name,
      response,
      options.abortSignal,
    ))
  ) {
    const hop = await resolveAnthropicPoolOutcome({
      config,
      status: response.status,
      failedAccountId: state.anthropicPoolAccountId,
      routedProvider: route.provider,
      retryAfter: response.headers.get("retry-after"),
      sessionKey: oauthPoolSessionKey,
    });
    if (hop) {
      cancelBodySafe(response);
      state.anthropicPoolAccountId = hop.accountId;
      state.anthropicPoolFailovers += 1;
      route.provider = hop.provider;
      logCtx.provider = hop.logProvider;
      bindLogProviderAccount(logCtx, "oauth", "anthropic", hop.accountId);
      state.activeAdapter = resolveAdapter(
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
        state.activeAdapter.name,
        hop.accountId,
      );
      return true;
    }
    if (needsPoolOutcome || isOauthAccountPoolHopStatus(response.status)) {
      recordCapOutcome({
        config,
        persistConfig,
        providerName: route.providerName,
        status: response.status,
        message: hopMessage,
        ...(isOauthAccountPoolExhausted(
          config,
          route.providerName,
          route.provider,
        )
          ? { allowPooled: true }
          : {}),
      });
    }
  }
  return false;
}

export function createTerminalGuardContinuation(
  ctx: TranslatedUpstreamContext,
  state: TranslatedRecoveryState,
): (nextParsed: OcxParsedRequest) => AsyncGenerator<AdapterEvent> {
  return async function* fetchTerminalGuardContinuation(
    nextParsed: OcxParsedRequest,
  ): AsyncGenerator<AdapterEvent> {
    let imageTierBias = 0;
    let response: Response | undefined;
    let shouldRetry: boolean;
    do {
      shouldRetry = false;
      const fetched = await fetchSingleContinuationResponse(
        ctx,
        state,
        nextParsed,
        imageTierBias,
      );
      if (!fetched.ok) {
        yield fetched.event;
        return;
      }
      response = fetched.response;
      if (
        await tryContinuationKeyOrPoolRotation(ctx, state, nextParsed, response)
      ) {
        shouldRetry = true;
      } else if (
        shouldAttemptImageTierRetry({
          status: response.status,
          adapterName: state.activeAdapter.name,
          parsed: nextParsed,
          alreadyAttempted: imageTierBias > 0,
        })
      ) {
        imageTierBias = 1;
        cancelBodySafe(response);
        shouldRetry = true;
      }
    } while (shouldRetry);

    if (!response.ok) {
      const errorText =
        (await readBoundedErrorText(response, ctx.upstream.signal)) ??
        "unknown error";
      yield {
        type: "error",
        status: response.status,
        message: `Provider continuation error ${response.status}: ${redactSecretString(
          sanitizeCloudflareBlockPayload(errorText, response.status).slice(
            0,
            500,
          ),
        )}`,
      };
      return;
    }

    try {
      const detachContinuationBodyGuard = cancelBodyOnAbort(
        response.body,
        ctx.upstream.signal,
      );
      try {
        if (nextParsed.stream) {
          yield* state.activeAdapter.parseStream(response);
        } else if (state.activeAdapter.parseResponse) {
          yield* await state.activeAdapter.parseResponse(response);
        } else {
          yield {
            type: "error",
            message: "Provider continuation does not support response parsing",
          };
        }
      } finally {
        detachContinuationBodyGuard();
      }
    } catch (error) {
      if (ctx.options.abortSignal?.aborted) {
        yield {
          type: "error",
          message: "client closed request during terminal continuation",
          status: 499,
        };
      } else {
        yield {
          type: "error",
          message: `Provider continuation parse failed: ${redactSecretString(error instanceof Error ? error.message : String(error))}`,
        };
      }
    }
  };
}
