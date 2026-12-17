import type { AdapterRequest, ProviderAdapter } from "../../adapters/base";
import { sanitizeCloudflareBlockPayload } from "../../adapters/upstream-http-error";
import {
  isOauthAccountPoolExhausted,
  recordCapOutcome,
} from "../../availability";
import { formatErrorResponse } from "../../bridge";
import { recordSubagentQuotaFailureForThreadSpawn } from "../../codex/subagent-model-fallback";
import { readBoundedErrorText } from "../../lib/bounded-body";
import { redactSecretString } from "../../lib/redact";
import { resolveClientRetryAfter } from "../../lib/retry-after";
import {
  applyUpstreamRecoveryInit,
  fetchWithResetRetry,
} from "../../lib/upstream-retry";
import type { OAuthAccessSnapshot } from "../../oauth";
import type { RouteResult } from "../../router";
import type { OcxConfig, OcxParsedRequest } from "../../types";
import type { AttemptRecoveryKind } from "../../usage/log";
import {
  noteAttemptSend,
  recordAdapterRequestMetadata,
  sealRequestAttemptIdentity,
  type RequestLogContext,
} from "../request-log";
import {
  clientCancelledResponse,
  consumeComboFailure,
  resolveAdapterBuildRequestError,
} from "./error-responses";
import {
  fetchWithHeaderTimeout,
  providerFetch,
  safeHostLabel,
} from "./fetch-helpers";
import { adapterOwnsAttemptBudget } from "./outcome-recorders";
import type { HandleResponsesOptions } from "./types";
import { describeUpstreamConnectFailure } from "./upstream-error";

export interface TranslatedRecoveryState {
  activeAdapter: ProviderAdapter;
  upstreamResponse: Response;
  request: AdapterRequest;
  inputTokenEstimate?: number;
  sentOAuthSnapshot?: OAuthAccessSnapshot;
  anthropicPoolAccountId: string | null;
  anthropicPoolFailovers: number;
  googleAntigravityPoolAccountId: string | null;
  googleAntigravityPoolFailovers: number;
}

export interface TranslatedUpstreamContext {
  req: Request;
  config: OcxConfig;
  persistConfig: OcxConfig;
  route: RouteResult;
  parsed: OcxParsedRequest;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  selectedForwardHeaders: Headers;
  upstream: AbortController;
  cleanupUpstreamAbort: () => void;
  connectMs: number;
  isOAuth401ReplayProvider: boolean;
  oauthPoolSessionKey: string | null;
  antigravityPoolOwns429: boolean;
  subagentQuotaFailureModel: string;
  subagentFallbackAccountId: string | null;
}

export function cancelResponseBodySafe(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    /* already consumed/closed */
  }
}

export async function sendInitialTranslatedRequest(
  ctx: TranslatedUpstreamContext,
  adapter: ProviderAdapter,
): Promise<
  | {
      ok: true;
      request: AdapterRequest;
      upstreamResponse: Response;
      inputTokenEstimate?: number;
    }
  | { ok: false; response: Response }
> {
  const {
    route,
    parsed,
    logCtx,
    options,
    selectedForwardHeaders,
    upstream,
    cleanupUpstreamAbort,
    connectMs,
    antigravityPoolOwns429,
  } = ctx;
  let request: AdapterRequest;
  try {
    request = await adapter.buildRequest(parsed, {
      headers: selectedForwardHeaders,
    });
  } catch (err) {
    cleanupUpstreamAbort();
    return {
      ok: false,
      response: resolveAdapterBuildRequestError(err, options.abortSignal),
    };
  }
  recordAdapterRequestMetadata(logCtx, request);
  const inputTokenEstimate =
    typeof request.usageLog?.inputTokens === "number"
      ? request.usageLog.inputTokens
      : undefined;
  if (inputTokenEstimate !== undefined) {
    logCtx.usageLogInputTokens = inputTokenEstimate;
  }

  try {
    let upstreamResponse: Response;
    if (adapter.fetchResponse) {
      if (
        !adapterOwnsAttemptBudget(adapter.name) &&
        options.attemptBudget &&
        !options.attemptBudget.tryBegin()
      ) {
        return {
          ok: false,
          response: formatErrorResponse(
            502,
            "upstream_error",
            "OCX upstream attempt budget exhausted",
          ),
        };
      }
      noteAttemptSend(logCtx.activeAttempt, inputTokenEstimate);
      upstreamResponse = await adapter.fetchResponse(request, {
        abortSignal: upstream.signal,
        timeoutMs: connectMs,
        skip429Retry: antigravityPoolOwns429,
        stream: parsed.stream,
        ...(adapterOwnsAttemptBudget(adapter.name)
          ? { attemptBudget: options.attemptBudget }
          : {}),
      });
    } else {
      upstreamResponse = await fetchWithResetRetry(
        (recovery) => {
          noteAttemptSend(logCtx.activeAttempt, inputTokenEstimate, recovery);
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
        },
      );
    }
    return { ok: true, request, upstreamResponse, inputTokenEstimate };
  } catch (err) {
    cleanupUpstreamAbort();
    upstream.abort();
    if (options.abortSignal?.aborted) {
      return { ok: false, response: clientCancelledResponse() };
    }
    const msg = describeUpstreamConnectFailure(err, connectMs);
    return {
      ok: false,
      response: formatErrorResponse(502, "upstream_error", msg),
    };
  }
}

export async function rebuildAndRefetch(
  ctx: TranslatedUpstreamContext,
  state: TranslatedRecoveryState,
  imageTierBias: number,
  recovery: AttemptRecoveryKind,
): Promise<Response | { failed: Response }> {
  const {
    route,
    parsed,
    logCtx,
    options,
    selectedForwardHeaders,
    upstream,
    cleanupUpstreamAbort,
    connectMs,
    antigravityPoolOwns429,
  } = ctx;
  let retryRequest: AdapterRequest;
  try {
    retryRequest = await state.activeAdapter.buildRequest(parsed, {
      headers: selectedForwardHeaders,
      ...(imageTierBias > 0 ? { imageTierBias } : {}),
    });
  } catch (err) {
    cleanupUpstreamAbort();
    return {
      failed: resolveAdapterBuildRequestError(err, options.abortSignal),
    };
  }
  recordAdapterRequestMetadata(logCtx, retryRequest);
  const retryEstimate =
    typeof retryRequest.usageLog?.inputTokens === "number"
      ? retryRequest.usageLog.inputTokens
      : undefined;
  if (retryEstimate !== undefined) logCtx.usageLogInputTokens = retryEstimate;
  logCtx.providerAdapter = state.activeAdapter.name;
  sealRequestAttemptIdentity(
    logCtx.activeAttempt,
    logCtx.provider,
    state.activeAdapter.name,
  );
  noteAttemptSend(logCtx.activeAttempt, retryEstimate, recovery);
  try {
    if (state.activeAdapter.fetchResponse) {
      if (
        !adapterOwnsAttemptBudget(state.activeAdapter.name) &&
        options.attemptBudget &&
        !options.attemptBudget.tryBegin()
      ) {
        return {
          failed: formatErrorResponse(
            502,
            "upstream_error",
            "OCX upstream attempt budget exhausted",
          ),
        };
      }
      return await state.activeAdapter.fetchResponse(retryRequest, {
        abortSignal: upstream.signal,
        timeoutMs: connectMs,
        skip429Retry: antigravityPoolOwns429,
        stream: parsed.stream,
        ...(adapterOwnsAttemptBudget(state.activeAdapter.name)
          ? { attemptBudget: options.attemptBudget }
          : {}),
      });
    }
    if (options.attemptBudget && !options.attemptBudget.tryBegin()) {
      return {
        failed: formatErrorResponse(
          502,
          "upstream_error",
          "OCX upstream attempt budget exhausted",
        ),
      };
    }
    return await fetchWithHeaderTimeout(
      retryRequest.url,
      {
        method: retryRequest.method,
        headers: retryRequest.headers,
        body: retryRequest.body,
      },
      upstream.signal,
      connectMs,
      parsed.stream,
      providerFetch(route.provider),
    );
  } catch (err) {
    cleanupUpstreamAbort();
    upstream.abort();
    if (options.abortSignal?.aborted) {
      return { failed: clientCancelledResponse() };
    }
    const msg = describeUpstreamConnectFailure(err, connectMs);
    return { failed: formatErrorResponse(502, "upstream_error", msg) };
  }
}

export async function handleTranslatedTerminalError(
  ctx: TranslatedUpstreamContext,
  upstreamResponse: Response,
): Promise<Response> {
  const {
    req,
    config,
    persistConfig,
    route,
    options,
    upstream,
    cleanupUpstreamAbort,
    subagentQuotaFailureModel,
    subagentFallbackAccountId,
  } = ctx;
  const allowPooled = isOauthAccountPoolExhausted(
    config,
    route.providerName,
    route.provider,
  );
  if (options.comboAttempt) {
    const failure = await consumeComboFailure(
      upstreamResponse,
      options.abortSignal,
    ).finally(cleanupUpstreamAbort);
    recordCapOutcome({
      config,
      persistConfig,
      providerName: route.providerName,
      status: failure.response.status,
      message: failure.classificationText,
      ...(allowPooled ? { allowPooled: true } : {}),
    });
    options.onConsumedComboFailure?.(failure);
    return failure.response;
  }
  const errorText =
    (await readBoundedErrorText(upstreamResponse, upstream.signal)) ??
    "unknown error";
  const safeUpstreamText = redactSecretString(
    sanitizeCloudflareBlockPayload(errorText, upstreamResponse.status),
  ).slice(0, 500);
  recordCapOutcome({
    config,
    persistConfig,
    providerName: route.providerName,
    status: upstreamResponse.status,
    message: errorText,
    ...(allowPooled ? { allowPooled: true } : {}),
  });
  cleanupUpstreamAbort();
  recordSubagentQuotaFailureForThreadSpawn(
    req.headers,
    subagentQuotaFailureModel,
    upstreamResponse.status === 429 || upstreamResponse.status === 402
      ? upstreamResponse.status
      : `Provider error ${upstreamResponse.status}: ${safeUpstreamText}`,
    config,
    subagentFallbackAccountId,
  );
  const message = `Provider error ${upstreamResponse.status}: ${safeUpstreamText}`;
  const retryAfter = resolveClientRetryAfter({
    status: upstreamResponse.status,
    message,
    upstreamRetryAfter: upstreamResponse.headers.get("retry-after"),
  });
  return formatErrorResponse(
    upstreamResponse.status,
    "upstream_error",
    message,
    {
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    },
  );
}
