/**
 * Shared runtime helpers for sidecar agentic bridge loops (image/video bridge and web-search).
 *
 * Centralizes SSE headers, 429/529 pool-key hop peeking, thinking/raw-reasoning extraction,
 * linked abort lifecycle, bridge tool-metadata extraction, HTTP iteration preparation, and
 * progress-guarded stream consumption so protocol fixes apply once to every sidecar loop.
 */
import type { AdapterRequest, ProviderAdapter } from "../adapters/base";
import { isAccountPoolHopStatus } from "../availability/classify";
import type {
  AdapterEvent,
  OcxParsedRequest,
  OcxThinkingContent,
  OcxTool,
} from "../types";
import { namespacedToolName } from "../types";
import { clearableDeadline } from "./abort";
import { readBoundedResponseBody } from "./bounded-body";
import { fetchWithResetRetry } from "./upstream-retry";
import {
  parseStreamWithProgress,
  RoutedModelInactivityError,
  WebSearchStreamProtocolError,
} from "../web-search/progress-stream";

export const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

/** Hard-cap JSON is already buffered; a hanging 429 body must not stall rotation. */
export const BRIDGE_HOP_PEEK_TIMEOUT_MS = 25;

export async function peekBridgeHopMessage(
  response: Response,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const body = await readBoundedResponseBody(response.clone(), {
      signal,
      totalTimeoutMs: BRIDGE_HOP_PEEK_TIMEOUT_MS,
      inactivityTimeoutMs: BRIDGE_HOP_PEEK_TIMEOUT_MS,
    });
    return body.displaySafe ? body.text : undefined;
  } catch {
    return undefined;
  }
}

export async function* replay(
  events: AdapterEvent[],
): AsyncGenerator<AdapterEvent> {
  for (const e of events) yield e;
}

/**
 * Collect the thinking blocks that preceded a sidecar tool call in this iteration's events, so the
 * replayed assistant turn can carry them. Anthropic extended thinking REQUIRES the assistant
 * message that contains tool_use to start with its signed thinking/redacted_thinking blocks —
 * replaying a bare toolCall 400s ("Expected `thinking` or `redacted_thinking`, but found
 * `tool_use`"). The signature validity gate stays in the anthropic adapter; other adapters
 * ignore or serialize the part harmlessly.
 *
 * Each signed block keeps its OWN signature and text: a signature authenticates the exact block
 * it closed, so flattening two blocks under the last signature 400s on replay.
 *
 * Raw reasoning (`reasoning_raw_delta`, what OpenAI-compatible providers emit instead of signed
 * thinking) accumulates into a SEPARATE UNSIGNED part. It must never join a signed block: the
 * anthropic serializer skips signature-less parts, while openai-chat serializes their text as
 * `reasoning_content` — which DeepSeek V4 thinking mode requires back alongside the replayed
 * tool_calls, and whose absence ended the turn as a provider 400 (issue #688).
 *
 * This assumes raw reasoning never interleaves INSIDE an unfinished signed block: Anthropic-family
 * adapters emit thinking_delta/signature and OpenAI-compatible ones emit reasoning_raw_delta, and
 * the two never share a stream. Honoring a genuinely mixed stream would need per-segment state,
 * not another accumulator.
 */
export function extractIterationThinking(
  events: AdapterEvent[],
): OcxThinkingContent[] {
  const parts: OcxThinkingContent[] = [];
  let thinking = "";
  let signature: string | undefined;
  let rawReasoning = "";

  const flushVisible = (): void => {
    if (!thinking && !signature) return;
    parts.push({
      type: "thinking",
      thinking,
      ...(signature ? { signature } : {}),
    });
    thinking = "";
    signature = undefined;
  };
  const flushRaw = (): void => {
    if (!rawReasoning) return;
    parts.push({ type: "thinking", thinking: rawReasoning });
    rawReasoning = "";
  };

  for (const e of events) {
    if (e.type === "thinking_delta") {
      flushRaw();
      thinking += e.thinking;
    } else if (e.type === "reasoning_raw_delta") {
      flushVisible();
      rawReasoning += e.text;
    } else if (e.type === "thinking_signature") {
      signature = e.signature;
      flushVisible();
    } else if (e.type === "redacted_thinking") {
      flushVisible();
      flushRaw();
      parts.push({ type: "thinking", thinking: "", redacted: [e.data] });
    }
  }
  flushVisible();
  flushRaw();
  return parts;
}

export function jsonError(status: number, message: string): Response {
  return new Response(
    JSON.stringify({ error: { message, type: "upstream_error", code: null } }),
    {
      status,
      headers: { "Content-Type": "application/json" },
    },
  );
}

/**
 * Hard provider/parse failure inside an iteration. The eager first iteration converts it to a
 * non-2xx jsonError; later (already-streaming) iterations surface it as an in-stream error event.
 */
export class LoopError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "LoopError";
  }
}

export interface LinkedAbort {
  controller: AbortController;
  signal: AbortSignal;
  unlink: () => void;
}

/**
 * Link an internal AbortController to the turn signal so a client cancel of the SSE body aborts
 * in-flight model fetches AND the sidecar without leaking listeners on the parent signal.
 */
export function createLinkedAbort(parentSignal?: AbortSignal): LinkedAbort {
  const controller = new AbortController();
  const linkAbort = (): void => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) linkAbort();
    else parentSignal.addEventListener("abort", linkAbort, { once: true });
  }
  const unlink = (): void => {
    parentSignal?.removeEventListener("abort", linkAbort);
  };
  return { controller, signal: controller.signal, unlink };
}

export interface BridgeToolMetadata {
  toolNsMap: Map<string, { namespace: string; name: string }>;
  freeform: Set<string>;
  toolSearch: Set<string>;
}

/** Extract namespace, freeform, and toolSearch sets required by `bridgeToResponsesSSE`. */
export function extractBridgeToolMetadata(
  tools?: OcxTool[],
): BridgeToolMetadata {
  const toolNsMap = new Map<string, { namespace: string; name: string }>();
  const freeform = new Set<string>();
  const toolSearch = new Set<string>();
  for (const t of tools ?? []) {
    if (t.namespace) {
      toolNsMap.set(namespacedToolName(t.namespace, t.name), {
        namespace: t.namespace,
        name: t.name,
      });
    }
    if (t.freeform) freeform.add(t.name);
    if (t.toolSearch) toolSearch.add(t.name);
  }
  return { toolNsMap, freeform, toolSearch };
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

async function readFormattedHttpError(
  response: Response,
  responseAdapter: ProviderAdapter,
  signal: AbortSignal,
  label: string,
): Promise<LoopError> {
  let body: Awaited<ReturnType<typeof readBoundedResponseBody>>;
  try {
    body = await readBoundedResponseBody(response, { signal });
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
  const { signal, connectTimeoutMs, label, on429, onAdapterRotated } = options;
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
      throw await readFormattedHttpError(
        prepared.response,
        prepared.responseAdapter,
        signal,
        label,
      );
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

export interface ConsumeIterationStreamOptions {
  signal: AbortSignal;
  inactivityTimeoutMs: number;
  /** Caller label used in abort and protocol-error messages (e.g. "image-bridge" or "web-search"). */
  label: string;
  /** Forward `text_delta` events with `phase === "commentary"` immediately instead of buffering. */
  passthroughCommentary?: boolean;
}

/**
 * Consume and validate one successful response body under a resettable raw-byte inactivity guard.
 * Invisible heartbeat events (and optional commentary text deltas) escape immediately while all
 * other semantic events remain buffered until the stream validates a single final terminal event.
 */
export async function* consumeIterationStream(
  prepared: IterationResponse,
  options: ConsumeIterationStreamOptions,
): AsyncGenerator<AdapterEvent, AdapterEvent[]> {
  const { signal, inactivityTimeoutMs, label, passthroughCommentary } = options;
  const events: AdapterEvent[] = [];
  try {
    const parse = prepared.responseAdapter.parseStream.bind(
      prepared.responseAdapter,
    );
    for await (const event of parseStreamWithProgress(
      prepared.response,
      parse,
      {
        signal,
        inactivityTimeoutMs,
      },
    )) {
      if (event.type === "heartbeat") yield event;
      else if (
        passthroughCommentary &&
        event.type === "text_delta" &&
        event.phase === "commentary"
      ) {
        yield event;
      } else {
        events.push(event);
      }
    }
  } catch (error) {
    if (signal.aborted) {
      throw new LoopError(499, `client closed request during ${label}`);
    }
    if (error instanceof RoutedModelInactivityError) {
      throw new LoopError(504, error.message);
    }
    if (error instanceof WebSearchStreamProtocolError) {
      throw new LoopError(502, error.message);
    }
    throw new LoopError(
      502,
      `Provider stream error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const terminalIndexes = events.flatMap((event, index) =>
    event.type === "done" ||
    event.type === "incomplete" ||
    event.type === "error"
      ? [index]
      : [],
  );
  if (
    terminalIndexes.length !== 1 ||
    terminalIndexes[0] !== events.length - 1
  ) {
    const protocolLabel = label.charAt(0).toUpperCase() + label.slice(1);
    throw new LoopError(
      502,
      `${protocolLabel} adapter stream protocol error: expected one final terminal event, received ${terminalIndexes.length}`,
    );
  }
  const terminal = events[terminalIndexes[0]!];
  if (terminal.type === "error") throw new LoopError(502, terminal.message);
  return events;
}
