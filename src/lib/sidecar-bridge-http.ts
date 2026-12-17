/**
 * HTTP iteration acquisition, 429/529 pool-key hop peeking, and bounded error-body
 * formatting for sidecar bridge loops.
 */
import type { AdapterRequest, ProviderAdapter } from "../adapters/base";
import { isAccountPoolHopStatus } from "../availability/classify";
import type { AdapterEvent, OcxParsedRequest } from "../types";
import { clearableDeadline } from "./abort";
import {
  BOUNDED_BODY_TIMEOUT_MS,
  readBoundedResponseBody,
} from "./bounded-body";
import { LoopError } from "./sidecar-bridge-protocol";
import { fetchWithResetRetry } from "./upstream-retry";

/**
 * Bounded wait window when peeking a 429/529 body for hard-cap messages before account-pool
 * rotation. Long enough to capture delayed hard-cap JSON bodies arriving after headers, while
 * preventing a hanging 429/529 body from stalling failover.
 */
export const BRIDGE_HOP_PEEK_TIMEOUT_MS = 200;

/** Explicit bounded timeout when reading a non-2xx upstream error body after headers arrive. */
export const BRIDGE_ERROR_BODY_TIMEOUT_MS = BOUNDED_BODY_TIMEOUT_MS;

export async function peekBridgeHopMessage(
  response: Response,
  signal?: AbortSignal,
  timeoutMs: number = BRIDGE_HOP_PEEK_TIMEOUT_MS,
): Promise<string | undefined> {
  try {
    const body = await readBoundedResponseBody(response.clone(), {
      signal,
      totalTimeoutMs: timeoutMs,
      inactivityTimeoutMs: timeoutMs,
    });
    return body.displaySafe ? body.text : undefined;
  } catch {
    return undefined;
  }
}

export interface IterationResponse {
  response: Response;
  responseAdapter: ProviderAdapter;
}

export type SidecarOn429Hook = (
  retryAfterHeader: string | null,
  hop?: { status: number; message?: string; headers?: Headers },
) => ProviderAdapter | null;

export interface PrepareHttpIterationOptions {
  iterParsed: OcxParsedRequest;
  adapter: ProviderAdapter;
  signal: AbortSignal;
  connectTimeoutMs: number;
  /** Caller label used in timeout, abort, and retry-log messages (e.g. "image-bridge" or "web-search"). */
  label: string;
  /** Forwarded headers or factory invoked per attempt so callers can clone headers per request. */
  headers: Headers | (() => Headers);
  onRequestBuilt?: (request: AdapterRequest) => void;
  onAttemptSend?: () => void;
  fetchImpl?: typeof globalThis.fetch;
  on429?: SidecarOn429Hook;
  /** Invoked whenever 429/529 failover swaps to a rotated adapter so the caller can persist it. */
  onAdapterRotated?: (adapter: ProviderAdapter) => void;
  /** Bounded timeout for reading a non-2xx error body; defaults to `BRIDGE_ERROR_BODY_TIMEOUT_MS`. */
  errorBodyTimeoutMs?: number;
  /** Bounded timeout for peeking a 429/529 body before rotation; defaults to `BRIDGE_HOP_PEEK_TIMEOUT_MS`. */
  hopPeekTimeoutMs?: number;
}

async function fetchIterationOnce(
  requestAdapter: ProviderAdapter,
  options: PrepareHttpIterationOptions,
  headerSignal: AbortSignal,
): Promise<IterationResponse> {
  const headers =
    typeof options.headers === "function" ? options.headers() : options.headers;
  const request = await requestAdapter.buildRequest(options.iterParsed, {
    headers,
    abortSignal: headerSignal,
  });
  try {
    options.onRequestBuilt?.(request);
  } catch {
    /* diagnostics are best-effort */
  }
  options.onAttemptSend?.();

  const response = requestAdapter.fetchResponse
    ? await requestAdapter.fetchResponse(request, {
        abortSignal: headerSignal,
        timeoutMs: options.connectTimeoutMs,
        returnRawErrors: true,
        stream: true,
      })
    : await fetchWithResetRetry(
        () => {
          const h = new Headers(request.headers);
          if (!h.has("accept-encoding")) h.set("accept-encoding", "identity");
          const fetchFn = options.fetchImpl ?? globalThis.fetch;
          return fetchFn(request.url, {
            method: request.method,
            headers: h,
            body: request.body,
            signal: headerSignal,
          });
        },
        { abortSignal: headerSignal, label: `${options.label}-loop` },
      );
  return { response, responseAdapter: requestAdapter };
}

interface ReadFormattedHttpErrorOptions {
  response: Response;
  responseAdapter: ProviderAdapter;
  signal: AbortSignal;
  label: string;
  errorBodyTimeoutMs?: number;
}

async function readFormattedHttpError(
  options: ReadFormattedHttpErrorOptions,
): Promise<LoopError> {
  const {
    response,
    responseAdapter,
    signal,
    label,
    errorBodyTimeoutMs = BRIDGE_ERROR_BODY_TIMEOUT_MS,
  } = options;
  let body: Awaited<ReturnType<typeof readBoundedResponseBody>>;
  try {
    body = await readBoundedResponseBody(response, {
      signal,
      totalTimeoutMs: errorBodyTimeoutMs,
      inactivityTimeoutMs: errorBodyTimeoutMs,
    });
  } catch {
    // The response status is authoritative even when its untrusted error body fails while
    // being read (including a synchronous getReader() failure). A parent/client cancellation
    // still owns the request lifecycle as 499.
    if (signal.aborted) {
      return new LoopError(499, `client closed request during ${label}`);
    }
    return new LoopError(response.status, `Provider error ${response.status}`);
  }
  let formatted = "";
  if (
    body.displaySafe &&
    !body.truncated &&
    body.text.trim() &&
    responseAdapter.formatErrorBody
  ) {
    try {
      formatted = responseAdapter
        .formatErrorBody(response.status, response.headers, body.text)
        .trim();
    } catch {
      /* formatter hooks are best-effort; unsafe raw text is never the fallback */
    }
  }
  const suffix = formatted ? `: ${formatted.slice(0, 400)}` : "";
  return new LoopError(
    response.status,
    `Provider error ${response.status}${suffix}`,
  );
}

/**
 * Acquire one HTTP iteration's final response headers under a cumulative `clearableDeadline`,
 * handling 429/529 account-pool rotation and bounded error-body formatting.
 */
export async function* prepareHttpIterationEvents(
  options: PrepareHttpIterationOptions,
): AsyncGenerator<AdapterEvent, IterationResponse> {
  const {
    signal,
    connectTimeoutMs,
    label,
    on429,
    onAdapterRotated,
    errorBodyTimeoutMs = BRIDGE_ERROR_BODY_TIMEOUT_MS,
    hopPeekTimeoutMs = BRIDGE_HOP_PEEK_TIMEOUT_MS,
  } = options;
  let currentAdapter = options.adapter;
  const headerDeadline = clearableDeadline(connectTimeoutMs, signal);

  try {
    let prepared = await fetchIterationOnce(
      currentAdapter,
      options,
      headerDeadline.signal,
    );
    while (isAccountPoolHopStatus(prepared.response.status) && on429) {
      const hopMessage = await peekBridgeHopMessage(
        prepared.response,
        headerDeadline.signal,
        hopPeekTimeoutMs,
      );
      const rotated = on429(prepared.response.headers.get("retry-after"), {
        status: prepared.response.status,
        ...(hopMessage !== undefined ? { message: hopMessage } : {}),
        // Fase C: provider-specific rate-limit parsing reads these without touching the body.
        headers: prepared.response.headers,
      });
      if (!rotated) break;
      try {
        void prepared.response.body?.cancel().catch(() => {});
      } catch {
        /* already closed */
      }
      currentAdapter = rotated;
      onAdapterRotated?.(rotated);
      yield { type: "heartbeat" };
      prepared = await fetchIterationOnce(
        currentAdapter,
        options,
        headerDeadline.signal,
      );
    }

    // Final headers have arrived. Clear only the deadline timer before ANY body read.
    headerDeadline.clear();
    if (!prepared.response.ok) {
      throw await readFormattedHttpError({
        response: prepared.response,
        responseAdapter: prepared.responseAdapter,
        signal,
        label,
        errorBodyTimeoutMs,
      });
    }
    return prepared;
  } catch (error) {
    if (headerDeadline.didExpire()) {
      throw new LoopError(
        504,
        `Provider response-header timeout after ${connectTimeoutMs}ms during ${label}`,
      );
    }
    if (signal.aborted) {
      throw new LoopError(499, `client closed request during ${label}`);
    }
    if (error instanceof LoopError) throw error;
    throw new LoopError(
      502,
      `Provider unreachable: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    headerDeadline.clear();
  }
}

/** Drain an iteration preparation generator to its final return value, discarding heartbeats. */
export async function drainIterationGenerator<T>(
  generator: AsyncGenerator<AdapterEvent, T>,
): Promise<T> {
  let result = await generator.next();
  while (!result.done) result = await generator.next();
  return result.value;
}
