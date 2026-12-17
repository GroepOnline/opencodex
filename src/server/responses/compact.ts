import { formatErrorResponse } from "../../bridge";
import { resolveEnvValue } from "../../config";
import {
  buildCompactV1Output,
  decodeCompactionSummary,
  extractCompactUserMessages,
} from "../../responses/compaction";
import {
  FORWARD_HEADERS,
  sanitizeReasoningInputContent,
} from "../../adapters/openai-responses";
import { routeModel } from "../../router";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { selectCandidate } from "../../availability";
import { providerCredentialRef } from "../../providers/credential";
import {
  codexProbeLeaseId,
  codexProbeQuotaScope,
  type CodexAuthContext,
} from "../../codex/auth-context";
import {
  recordCodexUpstreamOutcome,
  type CodexUpstreamOutcome,
} from "../../codex/routing";
import {
  codexPaceBeforeSend,
  configuredCodexPoolSize,
} from "../../codex/pacer";
import {
  fetchWithTransientRetry,
  applyUpstreamRecoveryInit,
} from "../../lib/upstream-retry";
import {
  ForwardAdmissionCredentialError,
  validateForwardAdmissionCredential,
} from "../auth-cors";
import {
  supportsNativeRemoteCompactionV2,
  supportsNativeResponsesCompactEndpoint,
} from "../../providers/openai-tiers";
import { resolveOpenAiCompactModel } from "../../providers/openai-virtual-models";
import { readJsonRequestBody } from "../request-decompress";
import {
  readBoundedErrorText,
  readCappedResponseJson,
  UpstreamBodyTooLargeError,
} from "../../lib/bounded-body";
import { redactSecretString } from "../../lib/redact";
import {
  bindLogFromSelectCandidate,
  type RequestLogContext,
} from "../request-log";

import {
  decodeRequestErrorResponse,
  handleResponses,
  usesCodexForwardPoolAuth,
} from "./core";
import {
  fetchWithHeaderTimeout,
  providerFetch,
  safeHostLabel,
} from "./fetch-helpers";
import { selectCandidateFailResponse } from "./select-http";

export const COMPACT_RESPONSE_MAX_BYTES = 32 * 1024 * 1024;

export function compactResponseTooLargeError(): Response {
  return new Response(
    JSON.stringify({
      error: {
        message: "Compact response exceeded 32 MiB",
        type: "compact_response_too_large",
        code: "compact_response_too_large",
      },
    }),
    { status: 502, headers: { "Content-Type": "application/json" } },
  );
}

export async function bufferCompactResponse(
  upstream: Response,
  signal: AbortSignal,
): Promise<Response> {
  const reader = upstream.body?.getReader();
  const contentType =
    upstream.headers.get("content-type") ?? "application/json";
  if (!reader)
    return new Response(null, {
      status: upstream.status,
      headers: { "Content-Type": contentType },
    });
  const declaredLength = Number(upstream.headers.get("content-length"));
  if (
    Number.isFinite(declaredLength) &&
    declaredLength > COMPACT_RESPONSE_MAX_BYTES
  ) {
    await reader.cancel("compact_response_too_large").catch(() => undefined);
    return compactResponseTooLargeError();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel(signal.reason).catch(() => undefined);
        return formatErrorResponse(
          499,
          "client_cancelled",
          "Client cancelled compact request",
        );
      }
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > COMPACT_RESPONSE_MAX_BYTES) {
        await reader
          .cancel("compact_response_too_large")
          .catch(() => undefined);
        return compactResponseTooLargeError();
      }
      chunks.push(value);
    }
  } catch {
    if (signal.aborted)
      return formatErrorResponse(
        499,
        "client_cancelled",
        "Client cancelled compact request",
      );
    return formatErrorResponse(
      502,
      "upstream_error",
      "Failed to read compact response",
    );
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Response(body, {
    status: upstream.status,
    headers: { "Content-Type": contentType },
  });
}

function supportsSyntheticCompactFallback(
  providerName: string,
  provider: OcxProviderConfig,
): boolean {
  return (
    supportsNativeResponsesCompactEndpoint(providerName, provider) &&
    !supportsNativeRemoteCompactionV2(providerName, provider)
  );
}

async function nativeCompactEndpointUnsupported(
  response: Response,
): Promise<boolean> {
  if (response.status !== 404 && response.status !== 405) return false;
  const text = (
    (await readBoundedErrorText(response.clone())) ?? ""
  ).toLowerCase();
  if (
    text.includes("/responses/compact") ||
    text.includes("compact endpoint")
  ) {
    return true;
  }
  if (response.status === 405) {
    return (
      text.includes("method not allowed") ||
      text.includes("not allowed on this url") ||
      text.includes("post method is not allowed")
    );
  }
  return false;
}

function syntheticCompactTurnError(json: {
  output?: unknown[];
  status?: unknown;
  error?: unknown;
}): Response | null {
  // The internal turn answers 200 even when it failed or was truncated, so the body
  // has to be inspected. Reporting a failure beats installing "(no summary
  // available)" as replacement history and silently losing the conversation (#422).
  if (json.error) {
    const rawDetail =
      typeof json.error === "string"
        ? json.error
        : (json.error as { message?: unknown })?.message;
    const detail = typeof rawDetail === "string" ? rawDetail : "unknown error";
    process.stderr.write(
      `[opencodex] synthetic compaction turn failed: ${redactSecretString(detail).slice(0, 200)}\n`,
    );
    return formatErrorResponse(
      502,
      "upstream_error",
      "Upstream compaction request failed",
    );
  }
  if (json.status !== "completed") {
    return formatErrorResponse(
      502,
      "upstream_error",
      `compaction turn did not complete (status: ${String(json.status ?? "unknown")})`,
    );
  }
  return null;
}

function syntheticCompactOutput(
  json: { output?: unknown[]; status?: unknown; error?: unknown },
  inputItems: unknown[],
): Response {
  const turnError = syntheticCompactTurnError(json);
  if (turnError) return turnError;
  const compactionItems = (json.output ?? []).filter(
    (item): item is { type: string; encrypted_content?: string } =>
      !!item &&
      typeof item === "object" &&
      (item as { type?: string }).type === "compaction",
  );
  if (compactionItems.length !== 1) {
    return formatErrorResponse(
      502,
      "invalid_response_error",
      `compaction turn produced ${compactionItems.length} compaction items, expected exactly 1`,
    );
  }
  const encrypted = compactionItems[0]!.encrypted_content;
  const decoded =
    typeof encrypted === "string" ? decodeCompactionSummary(encrypted) : null;
  // An empty `ocx1:` envelope decodes to "" rather than null, so length is what matters.
  if (decoded === null || decoded.trim().length === 0) {
    return formatErrorResponse(
      502,
      "invalid_response_error",
      "compaction turn produced an empty summary",
    );
  }
  const output = buildCompactV1Output(
    extractCompactUserMessages(inputItems),
    decoded,
  );
  return new Response(JSON.stringify({ output }), {
    headers: { "Content-Type": "application/json" },
  });
}

async function runSyntheticCompact(
  raw: { model?: unknown; input?: unknown },
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
): Promise<Response> {
  const inputItems = Array.isArray(raw.input) ? (raw.input as unknown[]) : [];
  const internalBody = {
    ...raw,
    stream: false,
    input: [...inputItems, { type: "compaction_trigger" }],
  };
  const internalHeaders = new Headers({ "content-type": "application/json" });
  for (const name of FORWARD_HEADERS) {
    const value = req.headers.get(name);
    if (value) internalHeaders.set(name, value);
  }
  const internalReq = new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: internalHeaders,
    body: JSON.stringify(internalBody),
  });
  const response = await handleResponses(internalReq, config, logCtx, {
    abortSignal: req.signal,
  });
  if (!response.ok) return response;
  let json: { output?: unknown[]; status?: unknown; error?: unknown };
  try {
    json = await readCappedResponseJson<{
      output?: unknown[];
      status?: unknown;
      error?: unknown;
    }>(response, { signal: req.signal });
  } catch (error) {
    if (error instanceof UpstreamBodyTooLargeError)
      return formatErrorResponse(error.status, "upstream_error", error.message);
    return formatErrorResponse(
      502,
      "server_error",
      "compaction turn returned a non-JSON response",
    );
  }
  return syntheticCompactOutput(json, inputItems);
}

export async function handleResponsesCompact(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
): Promise<Response> {
  let body: unknown;
  try {
    body = await readJsonRequestBody(req);
  } catch (err) {
    return decodeRequestErrorResponse(err, "responses-compact");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return formatErrorResponse(
      400,
      "invalid_request_error",
      "Invalid compaction request body",
    );
  }
  const raw = body as { model?: unknown; input?: unknown };
  if (typeof raw.model !== "string" || raw.model.length === 0) {
    return formatErrorResponse(
      400,
      "invalid_request_error",
      "compaction request requires a model",
    );
  }

  let route;
  try {
    route = routeModel(config, raw.model);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[opencodex] responses/compact model routing failed: ${redactSecretString(detail).slice(0, 200)}\n`,
    );
    return formatErrorResponse(
      404,
      "invalid_request_error",
      "Requested model is not available",
    );
  }
  const selectedModelId = route.modelId;
  logCtx.requestedModel = raw.model;
  logCtx.model = selectedModelId;
  logCtx.provider = route.providerName;
  logCtx.providerAdapter = route.provider.adapter;
  const virtual = resolveOpenAiCompactModel(
    route.providerName,
    selectedModelId,
  );
  if (virtual) {
    route.modelId = virtual.wireModelId;
    logCtx.model = virtual.selectedModelId;
    logCtx.resolvedModel = virtual.wireModelId;
  } else {
    logCtx.resolvedModel = route.modelId;
  }

  if (route.codexAccountMode === "direct") {
    try {
      validateForwardAdmissionCredential(req.headers, config);
    } catch (err) {
      if (err instanceof ForwardAdmissionCredentialError)
        return formatErrorResponse(401, "authentication_error", err.message);
      throw err;
    }
  }

  // Native /responses/compact exists on the canonical ChatGPT backend and on the
  // official OpenAI API. Any other Responses-shaped gateway must take the routed
  // summarizer path below, or compaction fails against an endpoint it never had (#422).
  if (
    supportsNativeResponsesCompactEndpoint(route.providerName, route.provider)
  ) {
    // Native ChatGPT/OpenAI model: forward the compact request verbatim to the real backend.
    // Resolve the SAME pool/thread auth context as /v1/responses — forwarding the caller's raw
    // headers would run compaction on the wrong account (or 401) whenever a pool account is
    // active for this thread while normal turns succeed.
    const pick = await selectCandidate({
      providerName: route.providerName,
      config,
      routedProvider: route.provider,
      ...(route.codexAccountMode
        ? {
            headers: req.headers,
            mode: route.codexAccountMode,
            modelId: selectedModelId,
          }
        : {}),
    });
    if (!pick.ok)
      return selectCandidateFailResponse(pick, {
        providerName: route.providerName,
        config,
      });
    bindLogFromSelectCandidate(logCtx, pick, { config });
    const compactProvider = pick.provider;
    const authCtx: CodexAuthContext = pick.authCtx ?? {
      kind: "main",
      accountId: null,
    };
    // Codex/OAuth compact reuses the caller's ChatGPT session. Key-auth compact must not:
    // FORWARD_HEADERS includes authorization, chatgpt-account-id, and session ids, and
    // pick.headers is unset for key-auth so the previous fallback copied the caller onto
    // a third-party upstream.
    const relayCallerIdentity =
      compactProvider.authMode === "forward" ||
      compactProvider.authMode === "oauth";
    const headers = new Headers({ "content-type": "application/json" });
    if (relayCallerIdentity) {
      const selectedForwardHeaders = pick.headers ?? req.headers;
      for (const name of FORWARD_HEADERS) {
        const value = selectedForwardHeaders.get(name);
        if (value) headers.set(name, value);
      }
    }
    const override = (
      compactProvider as {
        _codexAccountOverride?: {
          accessToken: string;
          chatgptAccountId: string;
        };
      }
    )._codexAccountOverride;
    if (override) {
      headers.set("authorization", `Bearer ${override.accessToken}`);
      headers.set("chatgpt-account-id", override.chatgptAccountId);
    } else if (!relayCallerIdentity) {
      // Same fail-closed lease as /v1/responses: a chefvault-backed provider must not compact
      // against the upstream without an Authorization header. A configured key may be an `$ENV`
      // reference; a leased secret is already on the candidate and must not be expanded.
      const compactAuthKey = providerCredentialRef(compactProvider)
        ? compactProvider.apiKey
        : resolveEnvValue(compactProvider.apiKey);
      if (compactAuthKey)
        headers.set("authorization", `Bearer ${compactAuthKey}`);
    }
    const base = (compactProvider.baseUrl ?? "").replace(/\/$/, "");
    const { reasoning: _reasoning, ...compactBodyRaw } = raw as typeof raw & {
      reasoning?: unknown;
    };
    // The regular /v1/responses path applies sanitizeReasoningInputContent via the adapter's
    // buildRequest, but the compact endpoint forwards directly. Apply the same sanitizer here
    // so routed-model reasoning items (reasoning_text content) don't 400 the ChatGPT backend.
    const compactBody = sanitizeReasoningInputContent(
      compactBodyRaw,
    ) as typeof compactBodyRaw;
    const compactUrl = `${base}/responses/compact`;
    const compactThreadId = req.headers.get("x-codex-parent-thread-id");
    const connectMs = config.connectTimeoutMs ?? 200_000;
    const recordCompactPoolOutcome = (
      outcome: CodexUpstreamOutcome,
      meta: { retryAfter?: string | null; resetAt?: unknown | unknown[] } = {},
    ) => {
      if (!usesCodexForwardPoolAuth(authCtx, route.provider)) return;
      recordCodexUpstreamOutcome(config, authCtx.accountId, outcome, {
        ...meta,
        threadId: compactThreadId,
        modelId: selectedModelId,
        probeLeaseId: codexProbeLeaseId(authCtx),
        probeQuotaScope: codexProbeQuotaScope(authCtx),
      });
    };
    let upstream: Response;
    // Same Codex pool pacing as /v1/responses (no-op when disabled / non-pool auth).
    // req.signal makes a queued wait abortable: a client disconnect stops the
    // pacing wait and returns the cancellation response before any upstream send.
    if (usesCodexForwardPoolAuth(authCtx, route.provider)) {
      // prettier-ignore
      await codexPaceBeforeSend(config, authCtx.accountId, configuredCodexPoolSize(config), req.signal);
      if (req.signal.aborted) {
        return formatErrorResponse(
          499,
          "client_cancelled",
          "Client cancelled compact request",
        );
      }
    }
    try {
      // Same connect timeout + keep-alive reset + transient-5xx recovery as /v1/responses —
      // compact hits the same ChatGPT host and must soft-avoid / clear affinity (#186).
      upstream = await fetchWithTransientRetry(
        (recovery) =>
          fetchWithHeaderTimeout(
            compactUrl,
            applyUpstreamRecoveryInit(
              {
                method: "POST",
                headers,
                body: JSON.stringify({ ...compactBody, model: route.modelId }),
              },
              recovery,
            ),
            req.signal,
            connectMs,
            false,
            providerFetch(compactProvider),
          ),
        { abortSignal: req.signal, label: safeHostLabel(compactUrl) },
      );
    } catch (err) {
      if (req.signal.aborted) {
        recordCompactPoolOutcome(499);
        return formatErrorResponse(
          499,
          "client_cancelled",
          "Client cancelled compact request",
        );
      }
      const outcome =
        err instanceof Error && err.name === "TimeoutError"
          ? "timeout"
          : "connect_error";
      recordCompactPoolOutcome(outcome);
      return formatErrorResponse(
        502,
        "upstream_error",
        "Failed to connect to compact upstream",
      );
    }
    const retryAfter = upstream.headers.get("retry-after");
    const resetAt = [
      upstream.headers.get("x-codex-primary-reset-at"),
      upstream.headers.get("x-codex-secondary-reset-at"),
      upstream.headers.get("x-codex-tertiary-reset-at"),
    ].filter(Boolean);
    const buffered = await bufferCompactResponse(upstream, req.signal);
    // Record pool health only after the body is fully delivered (or definitively failed).
    // A premature 200 would clear soft-avoid while the client still sees a buffer 502.
    if (buffered.status === 499) {
      recordCompactPoolOutcome(499);
      return buffered;
    }
    // Always record the real upstream status: a local buffering failure after a
    // 200 upstream response must not soft-avoid a healthy account or rotate a thread.
    recordCompactPoolOutcome(upstream.status, { retryAfter, resetAt });
    if (
      supportsSyntheticCompactFallback(route.providerName, route.provider) &&
      !req.signal.aborted &&
      (await nativeCompactEndpointUnsupported(buffered))
    ) {
      return runSyntheticCompact(raw, req, config, logCtx);
    }
    return buffered;
  }

  // ROUTED model: run the v2 synthetic-compaction turn internally (appends COMPACT_PROMPT, no
  // tools) and decode the resulting ocx1 envelope into plain v1 replacement-history items.
  return runSyntheticCompact(raw, req, config, logCtx);
}
