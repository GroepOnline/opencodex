/**
 * Media bridge agentic loop — supports both image and video generation sidecars.
 *
 * The routed (non-OpenAI) model runs in a bounded loop. Each iteration is streamed and fully
 * buffered internally. If the model calls an image-generation or video-generation tool, the
 * bridge fulfills it via the xAI sidecar, injects the result as a tool_result, and loops
 * (bounded by maxRounds). When the model produces a real tool call or the budget is exhausted,
 * the passthrough events are replayed to the bridge for final SSE output.
 *
 * Removed vs web-search: no sidecar backend selection, no forced-answer nudge, no failed-query
 * dedup, no describeImages/structuredOutput, no recordSidecarOutcome.
 */
import type { AdapterRequest, ProviderAdapter } from "../adapters/base";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createAdapterEventQueue } from "../adapters/run-turn-queue";
import type {
  AdapterEvent,
  OcxMessage,
  OcxParsedRequest,
  OcxProviderContinuationState,
  OcxRequestOptions,
  OcxUsage,
} from "../types";
import { namespacedToolName } from "../types";
import { bridgeToResponsesSSE } from "../bridge";
import { idleDeadline } from "../lib/abort";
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
import { fulfillImageCall } from "./fulfill";
import {
  parseVideoCallArgs,
  pollVideoWithHeartbeats,
  buildVideoResult,
  createVideoBudget,
} from "./fulfill-video";
import { submitVideoJob } from "./xai-video-client";
import {
  downloadVideoToArtifact,
  createImageBudget,
  pruneArtifacts,
} from "./artifacts";
import { IMAGE_GEN_TOOL_NAME, VIDEO_GEN_TOOL_NAME } from "./synthetic-tool";
import type { ImageBridgePlan, VideoBridgePlan } from "./types";

const CONNECT_TIMEOUT_MS = 200_000;
const STALL_TIMEOUT_MS = 200_000;
export const DEFAULT_MAX_ROUNDS = 3;
/** Absolute ceiling so a hand-edited `images.maxRounds: 10000` cannot unbound paid xAI calls. */
export const MAX_ROUNDS_HARD_LIMIT = 10;
/** Cap paid xAI image fulfillments per turn (parallel calls in one round count separately). */
export const MAX_IMAGE_CALLS_PER_TURN = 10;
/** Cap paid xAI video fulfillments per turn (video is slower/costlier than image). */
export const MAX_VIDEO_CALLS_PER_TURN = 3;

/**
 * Clamp a configured maxRounds value to a safe integer in [0, MAX_ROUNDS_HARD_LIMIT].
 * Non-finite / non-number inputs fall back to DEFAULT_MAX_ROUNDS.
 */
export function clampImageMaxRounds(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    return DEFAULT_MAX_ROUNDS;
  return Math.max(0, Math.min(MAX_ROUNDS_HARD_LIMIT, Math.floor(value)));
}

/**
 * Resolve the effective post-batch artifact retention limit when both image and video plans
 * may configure `artifactsKeepCount` for the shared `artifacts/` directory.
 *
 * Honors the strictest positive cap across all configured plans so neither plan's retention
 * ceiling is silently overridden; returns `0` only when every configured cap disables pruning,
 * and `undefined` when no plan specifies a cap (falling back to `DEFAULT_ARTIFACT_KEEP_COUNT`).
 */
export function resolveArtifactsKeepCount(
  ...keepCounts: (number | undefined)[]
): number | undefined {
  const defined = keepCounts.filter(
    (count): count is number =>
      typeof count === "number" && Number.isFinite(count),
  );
  if (defined.length === 0) return undefined;
  const positive = defined.filter((count) => count > 0);
  if (positive.length > 0) return Math.min(...positive);
  return 0;
}

/** Drop image/video-specific tool_choice when media tools are stripped for a forced-final pass. */
function stripMediaToolChoice(
  options: OcxRequestOptions,
  plan?: ImageBridgePlan,
  videoPlan?: VideoBridgePlan,
): OcxRequestOptions {
  const tc = options.toolChoice;
  if (!tc || typeof tc !== "object") return options;
  const isMediaTool = (name: string): boolean =>
    name === IMAGE_GEN_TOOL_NAME ||
    name === VIDEO_GEN_TOOL_NAME ||
    (plan?.toolNames.has(name) ?? false) ||
    (videoPlan?.toolNames.has(name) ?? false);
  if ("name" in tc && typeof tc.name === "string") {
    if (isMediaTool(tc.name)) {
      return { ...options, toolChoice: "auto" };
    }
    return options;
  }
  if ("allowedTools" in tc && Array.isArray(tc.allowedTools)) {
    const filtered = tc.allowedTools.filter((name) => !isMediaTool(name));
    if (filtered.length === tc.allowedTools.length) return options;
    if (filtered.length === 0) return { ...options, toolChoice: "auto" };
    return { ...options, toolChoice: { ...tc, allowedTools: filtered } };
  }
  return options;
}

interface ImageCall {
  id: string;
  name: string;
  args: string;
}

/**
 * Split an iteration's adapter events into (a) the image-generation tool calls to intercept and
 * (b) the events to pass through to Codex. An image tool-call's own start/delta/end events are
 * dropped (Codex never sees the synthetic tool); every other event — text, thinking, real tool
 * calls, done — is preserved in order.
 */
function scanEventsForImageCall(
  events: AdapterEvent[],
  toolNames: Set<string>,
): {
  calls: ImageCall[];
  passthrough: AdapterEvent[];
  hasRealToolCall: boolean;
} {
  const calls: ImageCall[] = [];
  const passthrough: AdapterEvent[] = [];
  let hasRealToolCall = false;
  let pending: {
    name: string;
    id: string;
    argsBuf: string;
    events: AdapterEvent[];
  } | null = null;
  const flushPending = (): void => {
    if (!pending) return;
    if (toolNames.has(pending.name)) {
      // Unterminated image call still carries buffered args — fulfill so malformed JSON
      // becomes a normal tool_result error instead of silently vanishing.
      calls.push({ id: pending.id, name: pending.name, args: pending.argsBuf });
    } else {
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
      if (toolNames.has(pending.name)) {
        calls.push({
          id: pending.id,
          name: pending.name,
          args: pending.argsBuf,
        });
      } else {
        passthrough.push(...pending.events);
        hasRealToolCall = true;
      }
      pending = null;
    } else {
      flushPending();
      passthrough.push(e);
    }
  }
  flushPending();
  return { calls, passthrough, hasRealToolCall };
}

export interface ImageBridgeDeps {
  parsed: OcxParsedRequest;
  adapter: ProviderAdapter;
  plan?: ImageBridgePlan;
  videoPlan?: VideoBridgePlan;
  /** Per-video generation timeout (ms) including polling. */
  videoTimeoutMs?: number;
  /** Headers forwarded from the original request (e.g. Codex auth). Cloned per iteration. */
  forwardHeaders?: Headers;
  /** Called before each routed-model dispatch in the bridge loop, for attempt telemetry. */
  onAttemptSend?: () => void;
  /** Called after each upstream request is built (parity with web-search / normal path). */
  onRequestBuilt?: (request: AdapterRequest) => void;
  abortSignal?: AbortSignal;
  onFirstOutput?: () => void;
  /** Max image-generation rounds before forcing a final answer. Defaults to 3; clamped to [0, 10]. */
  maxRounds?: number;
  /** Connect / response-header budget for non-runTurn iterations. */
  connectTimeoutMs?: number;
  /** Stall budget (seconds) forwarded to bridgeToResponsesSSE; also bounds runTurn collect. */
  stallTimeoutSec?: number;
  /** Provider-specific fetch (e.g. xAI transport wrapper). Falls back to global fetch. */
  fetchImpl?: typeof globalThis.fetch;
  /** Raw adapter usage at the terminal event, pre wire-normalization (see bridgeToResponsesSSE onUsage). */
  onUsage?: (usage: OcxUsage | undefined) => void;
  /**
   * Optional 429/529 key-failover for the routed (non-xAI) model. Return a rebuilt adapter
   * for the rotated key, or null when the pool is exhausted. `hop` carries the status, a
   * bounded peek of the upstream body and the response HEADERS so Availability can apply
   * hard-cap windows and provider-specific rate-limit cooldowns (Fase C) without any
   * additional body read.
   */
  on429?: (
    retryAfterHeader: string | null,
    hop?: { status: number; message?: string; headers?: Headers },
  ) => ProviderAdapter | null;
  /** Called when the bridged Responses stream completes (parity with runTurn / routed paths). */
  onCompletedResponse?: (
    response: Record<string, unknown>,
    providerState?: OcxProviderContinuationState,
  ) => void;
  /** WebSocket Responses path only — leave response id empty for protocol compatibility. */
  forceEmptyResponseId?: boolean;
}

/**
 * Run the main (non-OpenAI) model in a small agentic loop. Each upstream iteration is streamed and
 * fully buffered internally so raw byte progress is observable without leaking the synthetic tool or
 * preliminary assistant output. If the model invokes image generation, run it via the xAI sidecar,
 * inject the answer as a tool_result, and loop (bounded by `maxRounds`).
 */
export async function runWithImageBridge(
  deps: ImageBridgeDeps,
): Promise<Response> {
  const { parsed, plan, videoPlan, videoTimeoutMs, abortSignal } = deps;
  let adapter = deps.adapter;
  const maxRounds = clampImageMaxRounds(deps.maxRounds ?? DEFAULT_MAX_ROUNDS);
  const HARD_CAP = maxRounds + 1;
  const connectTimeoutMs =
    typeof deps.connectTimeoutMs === "number" &&
    Number.isFinite(deps.connectTimeoutMs) &&
    deps.connectTimeoutMs > 0
      ? Math.floor(deps.connectTimeoutMs)
      : CONNECT_TIMEOUT_MS;
  const stallTimeoutMs =
    typeof deps.stallTimeoutSec === "number" &&
    Number.isFinite(deps.stallTimeoutSec) &&
    deps.stallTimeoutSec > 0
      ? Math.floor(deps.stallTimeoutSec * 1000)
      : STALL_TIMEOUT_MS;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  let paidImageCalls = 0;
  let paidVideoCalls = 0;
  let hiddenUsage: OcxUsage | undefined;

  const addUsage = (
    a: OcxUsage | undefined,
    b: OcxUsage | undefined,
  ): OcxUsage | undefined => {
    if (!a) return b;
    if (!b) return a;
    return {
      inputTokens: a.inputTokens + b.inputTokens,
      outputTokens: a.outputTokens + b.outputTokens,
      ...(a.contextTotalTokens !== undefined ||
      b.contextTotalTokens !== undefined
        ? {
            contextTotalTokens: Math.max(
              a.contextTotalTokens ?? 0,
              b.contextTotalTokens ?? 0,
            ),
          }
        : {}),
      ...(a.cachedInputTokens !== undefined || b.cachedInputTokens !== undefined
        ? {
            cachedInputTokens:
              (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0),
          }
        : {}),
      ...(a.cacheReadInputTokens !== undefined ||
      b.cacheReadInputTokens !== undefined
        ? {
            cacheReadInputTokens:
              (a.cacheReadInputTokens ?? 0) + (b.cacheReadInputTokens ?? 0),
          }
        : {}),
      ...(a.cacheCreationInputTokens !== undefined ||
      b.cacheCreationInputTokens !== undefined
        ? {
            cacheCreationInputTokens:
              (a.cacheCreationInputTokens ?? 0) +
              (b.cacheCreationInputTokens ?? 0),
          }
        : {}),
      ...(a.reasoningOutputTokens !== undefined ||
      b.reasoningOutputTokens !== undefined
        ? {
            reasoningOutputTokens:
              (a.reasoningOutputTokens ?? 0) + (b.reasoningOutputTokens ?? 0),
          }
        : {}),
      ...(a.estimated || b.estimated ? { estimated: true } : {}),
    };
  };
  const takeUsageFrom = (events: AdapterEvent[]): void => {
    for (const e of events) {
      if ((e.type === "done" || e.type === "incomplete") && e.usage) {
        hiddenUsage = addUsage(hiddenUsage, e.usage);
      }
    }
  };

  const messages: OcxMessage[] = [...parsed.context.messages];
  const allTools = parsed.context.tools ?? [];
  // Merge tool names from both plans for event scanning.
  const mediaToolNames = new Set<string>();
  if (plan) for (const n of plan.toolNames) mediaToolNames.add(n);
  if (videoPlan) for (const n of videoPlan.toolNames) mediaToolNames.add(n);
  // Forced-final must strip every image/video-generation alias the plans know about — not only
  // tools flagged `imageGeneration:true` or `videoGeneration:true`. Hosted `image_generation` /
  // function aliases would otherwise remain callable; scanEventsForImageCall would strip the
  // call while forceFinal blocks fulfillment, leaving the client an empty completion.
  const toolsNoMedia = allTools.filter((t) => {
    if (t.imageGeneration) return false;
    if (t.videoGeneration) return false;
    if (plan && plan.toolNames.has(t.name)) return false;
    if (
      plan &&
      t.namespace &&
      plan.toolNames.has(namespacedToolName(t.namespace, t.name))
    )
      return false;
    if (videoPlan && videoPlan.toolNames.has(t.name)) return false;
    return true;
  });
  const budget = createImageBudget();
  const vBudget = createVideoBudget();

  const {
    controller: internalAbort,
    signal,
    unlink: unlinkAbort,
  } = createLinkedAbort(abortSignal);

  type IterationSplit = ReturnType<typeof scanEventsForImageCall>;

  // Acquire one iteration's final response headers. The first call is drained eagerly so an initial
  // connect/header/HTTP failure stays a non-2xx JSON response — except for runTurn adapters, which
  // have no HTTP status surface and must not block SSE headers behind queue.collect().
  const prepareIterationEvents = async function* (
    forceFinal: boolean,
  ): AsyncGenerator<AdapterEvent, IterationResponse> {
    const iterParsed: OcxParsedRequest = {
      ...parsed,
      stream: true,
      context: {
        ...parsed.context,
        messages,
        tools: forceFinal ? toolsNoMedia : allTools,
      },
      options: forceFinal
        ? stripMediaToolChoice(parsed.options, plan, videoPlan)
        : parsed.options,
    };

    // runTurn adapters (Cursor) own all upstream communication via an emit callback. They don't
    // expose buildRequest/fetchResponse/parseStream to the bridge, so collect their events through
    // an AdapterEventQueue and wrap them in a pseudo-response whose parseStream replays them.
    if (adapter.runTurn) {
      const queue = createAdapterEventQueue({
        onBacklogExceeded: () =>
          internalAbort.abort("runTurn backlog exceeded"),
      });
      // Attempt telemetry must fire at dispatch time (parity with fetchOnce), not after collect.
      deps.onAttemptSend?.();
      void adapter
        .runTurn(
          iterParsed,
          {
            headers: deps.forwardHeaders
              ? new Headers(deps.forwardHeaders)
              : new Headers(),
            abortSignal: signal,
          },
          queue.push,
        )
        .then(() => queue.close())
        .catch((err) => {
          queue.push({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
          queue.close();
        });

      // Bound collect with a real *idle* deadline that resets on each emitted event.
      // A fixed wall-clock race would abort legitimate long Cursor turns that keep
      // producing tokens. Do NOT manufacture adapter heartbeats here — bridgeToResponsesSSE
      // treats those as upstream activity and would defeat the stall guard. SSE keepalives
      // come from the bridge heartbeat interval instead.
      //
      // On idle expiry: abort the runTurn signal AND close the queue so the consumer
      // unblocks even when adapter.runTurn ignores cancellation and never settles.
      let timedOut = false;
      const idle = idleDeadline(stallTimeoutMs, () => {
        timedOut = true;
        // Cancel the fire-and-forget runTurn so a well-behaved adapter can stop.
        internalAbort.abort(
          `runTurn inactivity timeout after ${stallTimeoutMs}ms`,
        );
        // Independently unblock queue.stream() — do not wait for runTurn to observe abort.
        queue.close();
      });
      const events: AdapterEvent[] = [];
      try {
        idle.reset();
        for await (const event of queue.stream()) {
          if (timedOut) break;
          idle.reset();
          events.push(event);
        }
      } finally {
        idle.cancel();
      }
      if (timedOut) {
        throw new LoopError(
          504,
          `runTurn inactivity timeout after ${stallTimeoutMs}ms during image-bridge`,
        );
      }

      // Preserve Cursor conversation continuity across image-loop iterations. runTurn mutates
      // iterParsed (shallow copy); copy the id back onto the shared parsed request.
      if (iterParsed._cursorConversationId) {
        parsed._cursorConversationId = iterParsed._cursorConversationId;
      }

      // runTurn adapters signal errors via {type:"error"} events, not HTTP status codes.
      const errorEvent = events.find((e) => e.type === "error");
      if (errorEvent && errorEvent.type === "error") {
        throw new LoopError(502, errorEvent.message);
      }

      const wrappedAdapter: ProviderAdapter = {
        ...adapter,
        async *parseStream() {
          for (const e of events) yield e;
        },
      };
      return {
        response: new Response(new Uint8Array(0), { status: 200 }),
        responseAdapter: wrappedAdapter,
      };
    }

    return yield* prepareHttpIterationEvents({
      iterParsed,
      adapter,
      signal,
      connectTimeoutMs,
      label: "image-bridge",
      headers: () =>
        deps.forwardHeaders ? new Headers(deps.forwardHeaders) : new Headers(),
      onRequestBuilt: deps.onRequestBuilt,
      onAttemptSend: deps.onAttemptSend,
      fetchImpl,
      on429: deps.on429,
      onAdapterRotated: (rotated) => {
        adapter = rotated;
      },
    });
  };

  const prepareIterationDrained = (
    forceFinal: boolean,
  ): Promise<IterationResponse> =>
    drainIterationGenerator(prepareIterationEvents(forceFinal));

  // Consume and validate one successful response body. Only invisible heartbeat events escape while
  // semantic output remains buffered for safe scanning.
  const consumeIterationEvents = async function* (
    prepared: IterationResponse,
  ): AsyncGenerator<AdapterEvent, IterationSplit> {
    const events = yield* consumeIterationStream(prepared, {
      signal,
      inactivityTimeoutMs: stallTimeoutMs,
      label: "image-bridge",
    });
    return scanEventsForImageCall(events, mediaToolNames);
  };

  // Eagerly acquire only the FIRST iteration's final headers so connect/header/HTTP failures remain
  // non-2xx JSON. Skip for runTurn adapters: their "headers" are synthetic, and awaiting
  // queue.collect() before returning SSE starves clients of headers/heartbeats on slow first turns.
  const skipEagerDrain = !!adapter.runTurn;
  let firstPrepared: IterationResponse | undefined;
  if (!skipEagerDrain) {
    try {
      firstPrepared = await prepareIterationDrained(maxRounds <= 0);
    } catch (e) {
      unlinkAbort();
      if (e instanceof LoopError) return jsonError(e.status, e.message);
      throw e;
    }
  }

  const { toolNsMap, freeform, toolSearch } = extractBridgeToolMetadata(
    parsed.context.tools,
  );

  // Drive the remaining iterations live. Image generation runs interleaved with the real sidecar
  // timing; the final answer's passthrough events come last.
  async function* produce(): AsyncGenerator<AdapterEvent> {
    let prepared = firstPrepared;
    try {
      for (let i = 0; i < HARD_CAP; i++) {
        const forceFinal = i >= maxRounds;
        try {
          // First loop turn reuses the eager HEADERS when present. runTurn (and later iterations)
          // acquire headers inside the live SSE stream so clients already have the response open.
          if (!prepared || i > 0) {
            yield { type: "heartbeat" };
            prepared = yield* prepareIterationEvents(forceFinal);
          }
          // Raw-byte progress heartbeats reach the bridge; semantic events remain buffered.
          const split = yield* consumeIterationEvents(prepared);
          prepared = undefined;

          // Loop (fulfill + re-ask) ONLY when the model's actionable output is purely image_gen. A
          // real tool call means this turn is terminal for Codex — finalize so those calls reach
          // Codex. forceFinal also finalizes.
          const shouldLoop =
            split.calls.length > 0 && !split.hasRealToolCall && !forceFinal;
          if (!shouldLoop) {
            if (hiddenUsage) {
              for (let i = split.passthrough.length - 1; i >= 0; i--) {
                const e = split.passthrough[i];
                if (e?.type === "done" || e?.type === "incomplete") {
                  split.passthrough[i] = {
                    ...e,
                    usage: addUsage(hiddenUsage, e.usage),
                  };
                  break;
                }
              }
            }
            yield* replay(split.passthrough);
            return;
          }

          // Discarded iteration still contributed tokens — accumulate for the final onUsage.
          takeUsageFrom(split.passthrough);

          // Fulfill each image/video call, then inject ONE assistant turn (thinking once + all tool
          // calls) so Anthropic extended-thinking continuations stay valid across parallel calls.
          const iterationThinking = extractIterationThinking(split.passthrough);
          const fulfilled: {
            call: ImageCall;
            result: Awaited<ReturnType<typeof fulfillImageCall>>;
            args: Record<string, unknown>;
          }[] = [];
          for (const call of split.calls) {
            const isVideoCall = videoPlan?.toolNames.has(call.name) === true;
            if (isVideoCall) {
              yield { type: "heartbeat" };
              if (paidVideoCalls >= MAX_VIDEO_CALLS_PER_TURN) {
                const vResult = {
                  ok: false,
                  model: videoPlan!.model,
                  prompt: "",
                  files: [],
                  count: 0,
                  error: `video call budget exhausted (max ${MAX_VIDEO_CALLS_PER_TURN} per turn)`,
                };
                let pArgs: Record<string, unknown> = {};
                try {
                  const raw: unknown = JSON.parse(call.args || "{}");
                  if (
                    raw !== null &&
                    typeof raw === "object" &&
                    !Array.isArray(raw)
                  )
                    pArgs = raw as Record<string, unknown>;
                } catch {
                  /* malformed args */
                }
                fulfilled.push({ call, result: vResult, args: pArgs });
                continue;
              }
              const vArgs = parseVideoCallArgs(call.args);
              let vResult;
              if (!vArgs.ok) {
                vResult = {
                  ok: false,
                  model: videoPlan!.model,
                  prompt: "",
                  files: [],
                  count: 0,
                  error: vArgs.error,
                };
              } else {
                paidVideoCalls += 1;
                const videoTimeout = videoTimeoutMs ?? 300_000;
                const deadlineSignal = AbortSignal.timeout(videoTimeout);
                try {
                  const videoDeadline = Date.now() + videoTimeout;
                  // Bind submit to the shared deadline so submit + poll fit one budget.
                  const linkedDeadline = signal
                    ? AbortSignal.any([signal, deadlineSignal])
                    : deadlineSignal;
                  const { requestId } = await submitVideoJob(
                    {
                      prompt: vArgs.prompt,
                      model: videoPlan!.model,
                      ...(vArgs.duration != null
                        ? { duration: vArgs.duration }
                        : {}),
                      ...(vArgs.resolution != null
                        ? { resolution: vArgs.resolution }
                        : {}),
                      ...(vArgs.aspectRatio != null
                        ? { aspectRatio: vArgs.aspectRatio }
                        : {}),
                    },
                    videoPlan!.auth,
                    linkedDeadline,
                  );
                  const remainingMs = videoDeadline - Date.now();
                  if (remainingMs <= 0) {
                    vResult = {
                      ok: false,
                      model: videoPlan!.model,
                      prompt: vArgs.prompt,
                      files: [],
                      count: 0,
                      error: `video generation timed out after ${Math.floor(videoTimeout / 1000)}s`,
                    };
                  } else {
                    const pollGen = pollVideoWithHeartbeats(
                      requestId,
                      videoPlan!.auth,
                      linkedDeadline,
                      remainingMs,
                    );
                    let pollResult:
                      | { ok: true; videoUrl: string }
                      | { ok: false; error: string };
                    try {
                      for (;;) {
                        const { value, done } = await pollGen.next();
                        if (done) {
                          pollResult = value;
                          break;
                        }
                        yield { type: "heartbeat" };
                      }
                    } finally {
                      await pollGen
                        .return({ ok: false, error: "cancelled" })
                        .catch(() => {});
                    }
                    if (signal.aborted)
                      throw new LoopError(
                        499,
                        "client closed request during video-bridge",
                      );
                    if (pollResult.ok) {
                      const dlPath = await downloadVideoToArtifact(
                        pollResult.videoUrl,
                        vBudget,
                        signal,
                      );
                      vResult = buildVideoResult(
                        dlPath,
                        vArgs.prompt,
                        videoPlan!.model,
                      );
                    } else {
                      vResult = {
                        ok: false,
                        model: videoPlan!.model,
                        prompt: vArgs.prompt,
                        files: [],
                        count: 0,
                        error: pollResult.error,
                      };
                    }
                  }
                } catch (e) {
                  if (deadlineSignal.aborted && !signal.aborted) {
                    vResult = {
                      ok: false,
                      model: videoPlan!.model,
                      prompt: vArgs.prompt ?? "",
                      files: [],
                      count: 0,
                      error: `video generation timed out after ${Math.floor(videoTimeout / 1000)}s`,
                    };
                  } else if (signal.aborted) {
                    throw new LoopError(
                      499,
                      "client closed request during video-bridge",
                    );
                  } else {
                    const error = e instanceof Error ? e.message : String(e);
                    vResult = {
                      ok: false,
                      model: videoPlan!.model,
                      prompt: vArgs.prompt ?? "",
                      files: [],
                      count: 0,
                      error,
                    };
                  }
                }
              }
              if (signal.aborted)
                throw new LoopError(
                  499,
                  "client closed request during video-bridge",
                );
              let vParsedArgs: Record<string, unknown> = {};
              try {
                const raw: unknown = JSON.parse(call.args || "{}");
                if (
                  raw !== null &&
                  typeof raw === "object" &&
                  !Array.isArray(raw)
                )
                  vParsedArgs = raw as Record<string, unknown>;
              } catch {
                /* malformed args */
              }
              fulfilled.push({ call, result: vResult, args: vParsedArgs });
            } else {
              yield { type: "heartbeat" };
              if (!plan) {
                fulfilled.push({
                  call,
                  result: {
                    ok: false,
                    model: "",
                    prompt: "",
                    files: [],
                    count: 0,
                    error: "image bridge not configured",
                  },
                  args: {},
                });
                continue;
              }
              let result: Awaited<ReturnType<typeof fulfillImageCall>>;
              if (paidImageCalls >= MAX_IMAGE_CALLS_PER_TURN) {
                result = {
                  ok: false,
                  model: plan.model,
                  prompt: "",
                  files: [],
                  count: 0,
                  error: `image call budget exhausted (max ${MAX_IMAGE_CALLS_PER_TURN} per turn)`,
                };
              } else {
                paidImageCalls += 1;
                result = await fulfillImageCall(
                  { id: call.id, name: call.name, arguments: call.args },
                  plan,
                  budget,
                  signal,
                );
              }
              if (signal.aborted)
                throw new LoopError(
                  499,
                  "client closed request during image-bridge",
                );
              let parsedArgs: Record<string, unknown> = {};
              try {
                const raw: unknown = JSON.parse(call.args || "{}");
                if (
                  raw !== null &&
                  typeof raw === "object" &&
                  !Array.isArray(raw)
                ) {
                  parsedArgs = raw as Record<string, unknown>;
                }
              } catch {
                /* malformed args */
              }
              fulfilled.push({ call, result, args: parsedArgs });
            }
          }
          // Prune artifacts once after the entire batch so a tight keepCount
          // cannot delete a video from an earlier call in this same iteration.
          pruneArtifacts(
            resolveArtifactsKeepCount(
              plan?.artifactsKeepCount,
              videoPlan?.artifactsKeepCount,
            ),
          );
          // Drop results whose artifact files were pruned — never hand the model a dead path.
          for (const f of fulfilled) {
            if (!f.result.ok || !f.result.files || f.result.files.length === 0)
              continue;
            const survivors = f.result.files.filter((p) => existsSync(p));
            if (survivors.length === f.result.files.length) continue; // nothing pruned
            if (survivors.length === 0) {
              f.result = {
                ok: false,
                model: f.result.model,
                prompt: f.result.prompt ?? "",
                files: [],
                count: 0,
                error:
                  "artifact was pruned before delivery (increase artifactsKeepCount)",
              } as typeof f.result;
            } else {
              // Some files survived — refresh from survivors
              f.result = {
                ...f.result,
                files: survivors,
                count: survivors.length,
              };
              const primary = survivors[0]!;
              (f.result as { path?: string }).path = primary;
              if ("markdown" in f.result && f.result.markdown) {
                // Image markdown references the primary path; video uses pathToFileURL
                if (f.result.markdown.startsWith("![")) {
                  (f.result as { markdown: string }).markdown =
                    `![image](${pathToFileURL(primary).href})`;
                } else {
                  (f.result as { markdown: string }).markdown =
                    `[video](${pathToFileURL(primary).href})`;
                }
              }
            }
          }
          const now = Date.now();
          messages.push({
            role: "assistant",
            content: [
              ...iterationThinking,
              ...fulfilled.map(({ call, args }) => ({
                type: "toolCall" as const,
                id: call.id,
                name: call.name,
                arguments: args,
              })),
            ],
            timestamp: now,
          });
          for (const { call, result } of fulfilled) {
            messages.push({
              role: "toolResult",
              toolCallId: call.id,
              toolName: call.name,
              content: JSON.stringify(result),
              isError: !result.ok,
              timestamp: now,
            });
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
            ...(e instanceof LoopError ? { status: e.status } : {}),
            ...(hiddenUsage ? { usage: hiddenUsage } : {}),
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
      internalAbort.abort("client closed responses stream");
    },
    2_000,
    {
      ...(deps.forceEmptyResponseId ? { responseId: "" } : {}),
      hideThinkingSummary: parsed.options.hideThinkingSummary,
      stallTimeoutSec: deps.stallTimeoutSec,
      ...(deps.onFirstOutput ? { onFirstOutput: deps.onFirstOutput } : {}),
      ...(deps.onUsage
        ? {
            // Terminal done/incomplete already includes hiddenUsage (merged above). Do not
            // add it again here or request logs double-count multi-iteration image turns.
            onUsage: (usage: OcxUsage | undefined) => deps.onUsage?.(usage),
          }
        : {}),
      ...(deps.onCompletedResponse
        ? { onCompletedResponse: deps.onCompletedResponse }
        : {}),
    },
  );
  return new Response(sse, { headers: SSE_HEADERS });
}
