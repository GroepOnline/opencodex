import type { AdapterRequest, ProviderAdapter } from "../adapters/base";
import type {
  AdapterEvent,
  OcxMessage,
  OcxParsedRequest,
  OcxProviderConfig,
  OcxThinkingContent,
  OcxUsage,
} from "../types";
import { bridgeToResponsesSSE } from "../bridge";
import {
  runWebSearch,
  type SidecarOutcome,
  type SidecarOutcomeRecorder,
  type SidecarSettings,
} from "./executor";
import { runAnthropicWebSearch } from "./anthropic-executor";
import { redactSecretString } from "../lib/redact";
import {
  drainIterationGenerator,
  prepareHttpIterationEvents,
  type IterationResponse,
} from "../lib/sidecar-bridge-http";
import {
  SSE_HEADERS,
  LoopError,
  createLinkedAbort,
  extractBridgeToolMetadata,
  jsonError,
  replay,
} from "../lib/sidecar-bridge-protocol";
import { consumeIterationStream } from "../lib/sidecar-bridge-stream";
import { extractIterationThinking } from "../lib/sidecar-bridge-thinking";
import { formatWebSearchResults } from "./format-result";
import { WEB_SEARCH_TOOL_NAME } from "./synthetic-tool";

interface WebSearchCall {
  id: string;
  // One or more queries the model batched into a single web_search call. Always length >= 0; an
  // empty array means the model called the tool with neither `query` nor `queries` (handled as an
  // empty-query placeholder).
  queries: string[];
}

/**
 * Normalize a web_search tool call's raw JSON args into a canonical `queries[]`. Accepts native
 * plural `queries: string[]` or singular `query: string` (the model may send either). Non-string /
 * empty entries are dropped; malformed JSON yields `[]` (handled downstream as an empty-query call).
 */
function parseQueries(argsBuf: string): string[] {
  try {
    const o: unknown = JSON.parse(argsBuf || "{}");
    if (!o || typeof o !== "object") return [];
    const obj = o as { query?: unknown; queries?: unknown };
    if (Array.isArray(obj.queries)) {
      const qs = obj.queries.filter(
        (q): q is string => typeof q === "string" && q.trim() !== "",
      );
      if (qs.length > 0) return qs;
    }
    if (typeof obj.query === "string" && obj.query.trim() !== "")
      return [obj.query];
  } catch {
    /* malformed args → empty */
  }
  return [];
}

/**
 * Split a non-streaming turn's adapter events into (a) the web_search calls to intercept and (b) the
 * events to pass through to Codex. A web_search tool-call's own start/delta/end events are dropped
 * (Codex never sees the synthetic tool); every other event — text, thinking, real tool calls, done —
 * is preserved in order.
 */
export function scanEventsForWebSearch(events: AdapterEvent[]): {
  calls: WebSearchCall[];
  passthrough: AdapterEvent[];
  hasRealToolCall: boolean;
} {
  const calls: WebSearchCall[] = [];
  const passthrough: AdapterEvent[] = [];
  let hasRealToolCall = false;
  let pending: {
    name: string;
    id: string;
    argsBuf: string;
    events: AdapterEvent[];
  } | null = null;
  const flushPending = (): void => {
    if (pending && pending.name !== WEB_SEARCH_TOOL_NAME) {
      passthrough.push(...pending.events);
      hasRealToolCall = true;
    }
    pending = null;
  };
  for (const e of events) {
    if (e.type === "tool_call_start") {
      flushPending();
      pending = { name: e.name, id: e.id, argsBuf: "", events: [e] };
    } else if (e.type === "tool_call_delta" && pending) {
      pending.argsBuf += e.arguments;
      pending.events.push(e);
    } else if (e.type === "tool_call_end" && pending) {
      pending.events.push(e);
      if (pending.name === WEB_SEARCH_TOOL_NAME) {
        calls.push({ id: pending.id, queries: parseQueries(pending.argsBuf) });
      } else {
        passthrough.push(...pending.events);
        hasRealToolCall = true;
      }
      pending = null;
    } else {
      passthrough.push(e);
    }
  }
  flushPending();
  return { calls, passthrough, hasRealToolCall };
}

/** Normalize a query for failed-query de-duplication (case/whitespace-insensitive). */
function normalizeQuery(q: string): string {
  return q.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Transient developer-role nudge appended ONLY to the forced-answer pass's request (never the
 * persisted `messages`). It tells the model to ground its final answer in the web results already
 * gathered this turn. Citation wording is conditional — a failed/empty search still wants an answer,
 * just without fabricated sources.
 */
function forcedAnswerNudge(): OcxMessage {
  return {
    role: "developer",
    content:
      "Answer the user's question now using the web search results already gathered above. " +
      "Ground your answer in what those results actually say, and reference the relevant sources " +
      "when they are available. Do not claim you lack information that the results contain, and do " +
      "not invent sources that were not returned.",
    timestamp: Date.now(),
  };
}

export interface WebSearchLoopDeps {
  parsed: OcxParsedRequest;
  adapter: ProviderAdapter;
  /** Which executor runs searches. Defaults to "openai" so existing callers keep the ChatGPT path (audit F4). */
  backend?: "openai" | "anthropic";
  /** Required for the openai backend; unused (and typically undefined) for the anthropic backend. */
  forwardProvider?: OcxProviderConfig;
  /** Required for the anthropic backend: the stored-OAuth provider that runs web_search_20250305. */
  anthropicSidecar?: { providerName: string; provider: OcxProviderConfig };
  hostedTool: Record<string, unknown>;
  selectedForwardHeaders: Headers;
  settings: SidecarSettings;
  maxSearches: number;
  forceEmptyResponseId?: boolean;
  abortSignal?: AbortSignal;
  recordSidecarOutcome?: SidecarOutcomeRecorder;
  /** Cumulative per-iteration deadline for DNS/TCP/TLS and final response headers only. */
  connectTimeoutMs?: number;
  /** Continuous routed-model response-body raw-byte inactivity deadline. Default 200000ms. */
  routedModelStallTimeoutMs?: number;
  /**
   * Effective bridge stall deadline for this turn (seconds). Computed by planWebSearch
   * (webSearchStallTimeoutSec) to cover response-header wait, routed-model body inactivity, and one
   * sidecar search, so a legitimately slow-but-progressing unit never trips the bridge watchdog.
   */
  stallTimeoutSec?: number;
  /** One-shot TTFT callback: first non-empty model output observed (WP4). */
  onFirstOutput?: () => void;
  /** Raw adapter usage at the terminal event, pre wire-normalization (see bridgeToResponsesSSE onUsage). */
  onUsage?: (usage: OcxUsage | undefined) => void;
  /** Observe the exact adapter request selected for each routed-model iteration. */
  onRequestBuilt?: (request: AdapterRequest) => void;
  /**
   * 429/529 key-failover hook: rotate the provider's active pool key and return a rebuilt
   * adapter, or null when the pool is exhausted (same semantics as the normal routed path).
   * `hop` carries the status, a bounded peek of the upstream body and the response HEADERS so
   * Availability can apply hard-cap windows and provider-specific rate-limit cooldowns
   * (Fase C) without any additional body read.
   */
  on429?: (
    retryAfterHeader: string | null,
    hop?: { status: number; message?: string; headers?: Headers },
  ) => ProviderAdapter | null;
}

/**
 * Run the main (non-OpenAI) model in a small agentic loop. Each upstream iteration is streamed and
 * fully buffered internally so raw byte progress is observable without leaking a synthetic tool or
 * preliminary assistant output. If the model invokes web_search, run it via the hosted sidecar,
 * inject the answer as a tool_result, and loop (bounded by `maxSearches`).
 */
export async function runWithWebSearch(
  deps: WebSearchLoopDeps,
): Promise<Response> {
  const {
    parsed,
    selectedForwardHeaders,
    forwardProvider,
    hostedTool,
    settings,
    maxSearches,
    abortSignal,
    recordSidecarOutcome,
  } = deps;
  const backend = deps.backend ?? "openai";
  const anthropicSidecar = deps.anthropicSidecar;
  // Mutable: 429 key-failover (deps.on429) can swap in a rebuilt adapter mid-loop.
  let adapter = deps.adapter;

  const messages: OcxMessage[] = [...parsed.context.messages];
  const loopT0 = Date.now();
  const allTools = parsed.context.tools ?? [];
  // For the forced-answer pass we drop the synthetic web_search tool so the model MUST answer from the
  // results already in `messages` (can't search again) — this guarantees a non-empty final answer.
  const toolsNoWebSearch = allTools.filter((t) => !t.webSearch);
  let searchesExecuted = 0;
  let executedSearchCount = 0;
  // Queries whose search already failed this turn — repeats are short-circuited so a model that keeps
  // re-asking the same failing query doesn't burn the whole search budget on it.
  const failedQueries = new Set<string>();

  const {
    controller: internalAbort,
    signal,
    unlink: unlinkAbort,
  } = createLinkedAbort(abortSignal);

  // Hard iteration bound (termination safety net); forceAnswer normally ends the loop sooner.
  const HARD_CAP = maxSearches + 2;
  const connectTimeoutMs = deps.connectTimeoutMs ?? 200_000;
  const routedModelStallTimeoutMs = deps.routedModelStallTimeoutMs ?? 200_000;

  type IterationSplit = ReturnType<typeof scanEventsForWebSearch>;

  // Acquire one iteration's final response headers. The first call is drained eagerly so an initial
  // connect/header/HTTP failure stays a non-2xx JSON response. Its successful BODY is deliberately
  // left unread until the downstream Responses SSE bridge exists.
  const prepareIterationEvents = async function* (
    forceAnswer: boolean,
  ): AsyncGenerator<AdapterEvent, IterationResponse> {
    // On the forced-answer pass the synthetic web_search tool is gone, so the model MUST answer
    // from the results already in `messages`. A weak model can still produce a thin answer that
    // ignores what the search found, which reads to the user as "the search did nothing". Nudge it
    // (iteration-locally — never mutate the shared `messages`) to actually use the gathered results.
    // Only when a REAL search ran (executedSearchCount, not empty-query/limit/repeat placeholders).
    const iterMessages: OcxMessage[] =
      forceAnswer && executedSearchCount > 0
        ? [...messages, forcedAnswerNudge()]
        : messages;
    const iterParsed: OcxParsedRequest = {
      ...parsed,
      stream: true,
      context: {
        ...parsed.context,
        messages: iterMessages,
        tools: forceAnswer ? toolsNoWebSearch : allTools,
      },
    };
    return yield* prepareHttpIterationEvents({
      iterParsed,
      adapter,
      signal,
      connectTimeoutMs,
      label: "web-search",
      headers: selectedForwardHeaders,
      onRequestBuilt: deps.onRequestBuilt,
      on429: deps.on429,
      onAdapterRotated: (rotated) => {
        adapter = rotated;
      },
    });
  };

  const prepareIterationDrained = (
    forceAnswer: boolean,
  ): Promise<IterationResponse> =>
    drainIterationGenerator(prepareIterationEvents(forceAnswer));

  // Consume and validate one successful response body under a resettable raw-byte inactivity guard.
  // Only invisible heartbeat events (and Kiro commentary text deltas) escape while semantic output
  // remains buffered for safe scanning.
  const consumeIterationEvents = async function* (
    prepared: IterationResponse,
  ): AsyncGenerator<AdapterEvent, IterationSplit> {
    const events = yield* consumeIterationStream(prepared, {
      signal,
      inactivityTimeoutMs: routedModelStallTimeoutMs,
      label: "web-search",
      isPassthroughCommentary: true,
    });
    return scanEventsForWebSearch(events);
  };

  // Execute one model-requested web_search call. The call may batch several queries (native
  // `action.search.queries`); each query runs as its own sidecar search (budget-aware), but they are
  // paired as ONE assistant toolCall + ONE aggregated toolResult so function-call pairing stays
  // valid, and surface as ONE search cell carrying every attempted query. A real search (one that
  // hits the sidecar) shows the spinner WHILE the batch runs. Empty/limit/repeat placeholders never
  // emit a cell (matching the prior single-query behavior).
  async function* runSearchCall(
    call: WebSearchCall,
    precedingThinking: OcxThinkingContent[] = [],
  ): AsyncGenerator<AdapterEvent> {
    const results: { query: string; outcome: SidecarOutcome }[] = [];
    let beganCell = false;
    if (call.queries.length === 0) {
      // The model called web_search with neither query nor queries — count it against the budget
      // (loop-bounding) exactly as the old empty-query placeholder did, but emit no cell.
      searchesExecuted++;
      results.push({
        query: "",
        outcome: {
          text: "",
          sources: [],
          error: "the model called web_search with an empty query",
        },
      });
    }
    for (const query of call.queries) {
      // Stall-watchdog seam: batched queries run sequentially inside ONE begin/end cell, and
      // placeholder outcomes (repeat/limit) emit no cell at all — without this, consecutive
      // bounded units chain into one silent span past the stall deadline (audit 011 B1).
      yield { type: "heartbeat" };
      let outcome: SidecarOutcome;
      if (failedQueries.has(normalizeQuery(query))) {
        // Already failed this turn — don't spend another real search on it.
        outcome = {
          text: "",
          sources: [],
          error:
            "this query already failed earlier in the turn — do not call web_search again for it; answer from existing context",
        };
      } else if (searchesExecuted >= maxSearches) {
        outcome = {
          text: "",
          sources: [],
          error:
            "web search limit reached for this turn — answer from results already gathered",
        };
      } else {
        // Real sidecar search. Open the cell once, before the first real query runs.
        if (!beganCell) {
          beganCell = true;
          yield { type: "web_search_call_begin", id: call.id };
        }
        // F5: the anthropic sidecar authenticates with its own stored OAuth — it never touches the
        // ChatGPT forward headers and must NOT record a Codex/OpenAI pool outcome.
        // #398: the executors are "never throws", but enforce the contract defensively so a future
        // throw degrades to a failed tool result instead of aborting the whole turn. A genuine
        // parent abort MUST stay 499 — the executors catch abort and RETURN {error}, so check
        // signal.aborted both after the await and in the catch (a fulfilled {error} on an aborted
        // signal would otherwise look like an ordinary degradable failure).
        try {
          outcome =
            backend === "anthropic" && anthropicSidecar
              ? await runAnthropicWebSearch(
                  query,
                  anthropicSidecar.providerName,
                  anthropicSidecar.provider,
                  settings,
                  signal,
                )
              : await runWebSearch(
                  query,
                  hostedTool,
                  forwardProvider!,
                  selectedForwardHeaders,
                  settings,
                  signal,
                  recordSidecarOutcome,
                );
          if (signal.aborted)
            throw new LoopError(499, "client closed request during web-search");
        } catch (e) {
          if (e instanceof LoopError) throw e;
          if (signal.aborted)
            throw new LoopError(499, "client closed request during web-search");
          // Unexpected executor throw: degrade this query to a failed tool result (redacted).
          outcome = {
            text: "",
            sources: [],
            error: `sidecar failed: ${redactSecretString(e instanceof Error ? e.message : String(e))}`,
          };
        }
        searchesExecuted++;
        executedSearchCount++;
        if (outcome.error) failedQueries.add(normalizeQuery(query));
      }
      results.push({ query, outcome });
    }
    const now = Date.now();
    // Preserve the singular `{query}` arg shape for a single-query call (avoids prompt-history drift);
    // use `{queries}` only when the model actually batched several.
    const callArgs: Record<string, unknown> =
      call.queries.length > 1
        ? { queries: call.queries }
        : { query: call.queries[0] ?? "" };
    messages.push({
      role: "assistant",
      content: [
        // Signed thinking must precede tool_use on replay (Anthropic extended thinking), and
        // unsigned raw reasoning has to ride along for providers that require it back (#688).
        ...precedingThinking,
        {
          type: "toolCall" as const,
          id: call.id,
          name: WEB_SEARCH_TOOL_NAME,
          arguments: callArgs,
        },
      ],
      timestamp: now,
    });
    // One aggregated tool result. isError only when EVERY query failed (a partial success is usable).
    const allFailed = results.every((r) => !!r.outcome.error);
    messages.push({
      role: "toolResult",
      toolCallId: call.id,
      toolName: WEB_SEARCH_TOOL_NAME,
      content: formatWebSearchResults(results, !!parsed._structuredOutput),
      isError: allFailed,
      timestamp: now,
    });
    if (beganCell) {
      // The cell is "completed" if any query produced a usable result, else "failed". `queries`
      // carries every attempted query so Codex renders the native plural label.
      const anySuccess = results.some((r) => !r.outcome.error);
      // Collect the citations backing this batch (dedup by URL), so the bridge can attach them as
      // url_citation annotations on the following assistant message → the app's Sources chip.
      const sources: { url: string; title?: string }[] = [];
      const seenSrc = new Set<string>();
      for (const r of results) {
        for (const s of r.outcome.sources) {
          if (seenSrc.has(s.url)) continue;
          seenSrc.add(s.url);
          sources.push(
            s.title ? { url: s.url, title: s.title } : { url: s.url },
          );
        }
      }
      yield {
        type: "web_search_call_end",
        id: call.id,
        queries: call.queries,
        status: anySuccess ? "completed" : "failed",
        ...(sources.length > 0 ? { sources } : {}),
      };
    }
  }

  // Eagerly acquire only the FIRST iteration's final headers so connect/header/HTTP failures remain
  // non-2xx JSON. A successful body is consumed inside the bridge, where byte progress can keep the
  // downstream turn alive and body failures are correctly in-stream.
  let firstPrepared: IterationResponse;
  try {
    firstPrepared = await prepareIterationDrained(false);
  } catch (e) {
    unlinkAbort();
    if (e instanceof LoopError) return jsonError(e.status, e.message);
    throw e;
  }

  const { toolNsMap, freeform, toolSearch } = extractBridgeToolMetadata(
    parsed.context.tools,
  );

  // Drive the remaining iterations live. Search cells (begin/end) are yielded interleaved with the
  // real sidecar timing, the final answer's passthrough events come last — matching native ordering
  // (search cell BEFORE the assistant message). Iteration 2+ failures surface as an in-stream error.
  async function* produce(): AsyncGenerator<AdapterEvent> {
    let prepared = firstPrepared;
    try {
      for (let i = 0; i < HARD_CAP; i++) {
        const forceAnswer = searchesExecuted >= maxSearches;
        try {
          // First loop turn reuses the eager HEADERS. Subsequent header acquisitions run here.
          if (i > 0) {
            yield { type: "heartbeat" };
            prepared = yield* prepareIterationEvents(forceAnswer);
          }
          // Raw-byte progress heartbeats reach the bridge; semantic events remain buffered.
          const split = yield* consumeIterationEvents(prepared);

          // Loop (search + re-ask) ONLY when the model's actionable output is purely web_search. A real
          // tool call (e.g. shell/apply_patch) means this turn is terminal for Codex — finalize so those
          // calls reach Codex. forceAnswer also finalizes.
          const shouldLoop =
            split.calls.length > 0 && !split.hasRealToolCall && !forceAnswer;
          if (!shouldLoop) {
            if (executedSearchCount > 0) {
              const failedCount = failedQueries.size;
              console.warn(
                `[web-search-loop] done — ${executedSearchCount} search${executedSearchCount > 1 ? "es" : ""}` +
                  (failedCount > 0 ? ` (${failedCount} failed)` : "") +
                  `, ${i + 1} iteration${i > 0 ? "s" : ""}, ${Date.now() - loopT0}ms`,
              );
            }
            yield* replay(split.passthrough);
            return;
          }
          // The thinking that led to the search belongs to the FIRST call's assistant replay turn.
          const iterationThinking = extractIterationThinking(split.passthrough);
          for (const [callIndex, call] of split.calls.entries()) {
            yield* runSearchCall(
              call,
              callIndex === 0 ? iterationThinking : [],
            );
          }
        } catch (e) {
          yield {
            type: "error",
            message:
              e instanceof LoopError
                ? e.message
                : e instanceof Error
                  ? e.message
                  : String(e),
          };
          return;
        }
      }
    } finally {
      unlinkAbort();
    }
  }

  const sse = bridgeToResponsesSSE(
    produce(),
    parsed.modelId,
    toolNsMap,
    freeform,
    toolSearch,
    () => {
      const elapsed = Date.now() - loopT0;
      if (executedSearchCount > 0 || searchesExecuted > 0) {
        process.stderr.write(
          `[web-search-loop] cancelled — ${executedSearchCount} real searches, ${searchesExecuted - executedSearchCount} placeholders, ${elapsed}ms\n`,
        );
      }
      internalAbort.abort("client closed responses stream");
    },
    undefined,
    {
      ...(deps.forceEmptyResponseId ? { responseId: "" } : {}),
      hideThinkingSummary: parsed.options.hideThinkingSummary,
      ...(deps.stallTimeoutSec !== undefined
        ? { stallTimeoutSec: deps.stallTimeoutSec }
        : {}),
      ...(deps.onFirstOutput ? { onFirstOutput: deps.onFirstOutput } : {}),
      ...(deps.onUsage ? { onUsage: deps.onUsage } : {}),
    },
  );
  return new Response(sse, { headers: SSE_HEADERS });
}
