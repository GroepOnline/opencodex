/**
 * Antigravity (Cloud Code Assist) thoughtSignature reasoning-replay cache.
 *
 * Gemini-3 interleaved thinking is stateless upstream: each model content part carries a
 * `thoughtSignature` that MUST be echoed back on the matching part in the next request, or the
 * upstream rejects the turn (HTTP 400). We observe signatures on the response stream, cache them
 * per `model + session`, and re-inject them into the outgoing `request.contents` on the next turn.
 *
 * Mirrors CLIProxyAPI `internal/runtime/executor/antigravity_reasoning_replay.go`. Gemini-only;
 * Claude-on-Antigravity uses inline signature sanitization instead (see google-antigravity-wire).
 */

import { canonicalJsonString } from "../lib/canonical-json";

interface ReplayEntry {
  /** thoughtSignature keyed by functionCall identity plus its occurrence in the session. */
  byCall: Map<string, string>;
  /** Next occurrence index per functionCall identity (name + canonical args). */
  callOccurrences: Map<string, number>;
  expiresAtMs: number;
}

/**
 * Official Google dummy signature that skips upstream validation
 * (https://ai.google.dev/gemini-api/docs/thought-signatures). Vertex-style validators accept only
 * this spelling, so it is the safe choice for Cloud Code Assist. Filled onto model functionCall
 * parts whose real signature is unknown (proxy restart, TTL expiry, clear-on-invalid, or history
 * imported from another model/session): Gemini-3 otherwise hard-fails the whole turn with
 * HTTP 400 "Function call is missing a thought_signature". Degraded reasoning beats a dead session.
 */
export const DUMMY_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

const MIN_SIGNATURE_LEN = 16;
const REPLAY_TTL_MS = 60 * 60 * 1000; // 1h
const REPLAY_MAX_ENTRIES = 10_240;
const REPLAY_EVICT_BATCH = 128;

const replayCache = new Map<string, ReplayEntry>();

function replayKey(model: string, sessionId: string): string {
  return `${model}::session:${sessionId}`;
}

/** Stable identity for a functionCall part: name + recursively canonicalized args. */
function functionCallKey(name: unknown, args: unknown): string | undefined {
  if (typeof name !== "string" || name.length === 0) return undefined;
  let argsKey: string;
  try {
    argsKey = canonicalJsonString(args ?? {});
  } catch {
    argsKey = "";
  }
  return `${name}::${argsKey}`;
}

function occurrenceCallKey(baseKey: string, occurrence: number): string {
  return `${baseKey}::occurrence:${occurrence}`;
}

function extractSignature(part: Record<string, unknown>): string | undefined {
  const direct = part.thoughtSignature ?? part.thought_signature;
  if (typeof direct === "string" && direct.length >= MIN_SIGNATURE_LEN)
    return direct;
  const extra = part.extra_content as
    { google?: { thought_signature?: unknown } } | undefined;
  const nested = extra?.google?.thought_signature;
  if (typeof nested === "string" && nested.length >= MIN_SIGNATURE_LEN)
    return nested;
  return undefined;
}

function evictIfNeeded(): void {
  if (replayCache.size <= REPLAY_MAX_ENTRIES) return;

  // Keep a max-heap of the REPLAY_EVICT_BATCH oldest entries seen so far. This is
  // O(entries log batch) instead of re-sorting all 10k entries for every overflow.
  const heap: [string, ReplayEntry][] = [];
  const expiresAt = (index: number): number => heap[index]![1].expiresAtMs;
  const swap = (left: number, right: number): void => {
    const value = heap[left]!;
    heap[left] = heap[right]!;
    heap[right] = value;
  };
  const siftUp = (start: number): void => {
    let child = start;
    while (child > 0) {
      const parent = (child - 1) >> 1;
      if (expiresAt(parent) >= expiresAt(child)) break;
      swap(parent, child);
      child = parent;
    }
  };
  const siftDown = (start: number): void => {
    let parent = start;
    for (;;) {
      const left = parent * 2 + 1;
      const right = left + 1;
      let largest = parent;
      if (left < heap.length && expiresAt(left) > expiresAt(largest))
        largest = left;
      if (right < heap.length && expiresAt(right) > expiresAt(largest))
        largest = right;
      if (largest === parent) break;
      swap(parent, largest);
      parent = largest;
    }
  };

  for (const entry of replayCache.entries()) {
    if (heap.length < REPLAY_EVICT_BATCH) {
      heap.push(entry);
      siftUp(heap.length - 1);
    } else if (entry[1].expiresAtMs < expiresAt(0)) {
      heap[0] = entry;
      siftDown(0);
    }
  }
  for (const [key] of heap) replayCache.delete(key);
}

function freshEntryPreservingOccurrences(entry: ReplayEntry): ReplayEntry {
  return {
    // Expiry invalidates signatures, not the session's occurrence ordering.
    // Carrying the counters forward keeps compacted/full-history requests aligned.
    byCall: new Map<string, string>(),
    callOccurrences: new Map(entry.callOccurrences),
    expiresAtMs: 0,
  };
}

/** Gemini/Flash/Agent use the replay cache; Claude does not (inline sanitization instead). */
export function antigravityUsesReplayCache(model: string): boolean {
  return !/claude/i.test(model);
}

/**
 * Observe a parsed CCA chunk's `candidates[0].content.parts` and record thought signatures keyed by
 * the functionCall identity (name + args). Accumulates across the whole session so a sequential
 * multi-step tool loop keeps EVERY prior call's signature, not just the latest part-index slot.
 * `parts` is the already-unwrapped `response.candidates[0].content.parts`.
 */
export function observeAntigravityReplay(
  model: string,
  sessionId: string,
  parts: unknown[],
): void {
  if (
    !antigravityUsesReplayCache(model) ||
    !Array.isArray(parts) ||
    parts.length === 0
  )
    return;
  const key = replayKey(model, sessionId);
  let entry = replayCache.get(key);
  if (entry && entry.expiresAtMs <= Date.now()) {
    entry = freshEntryPreservingOccurrences(entry);
  }
  entry ??= {
    byCall: new Map<string, string>(),
    callOccurrences: new Map<string, number>(),
    expiresAtMs: 0,
  };
  let sawFunctionCall = false;
  for (const raw of parts) {
    if (!raw || typeof raw !== "object") continue;
    const part = raw as Record<string, unknown>;
    const fc = part.functionCall as
      { name?: unknown; args?: unknown } | undefined;
    const baseKey = fc ? functionCallKey(fc.name, fc.args) : undefined;
    if (!baseKey) continue; // only function-call signatures are replayable by identity
    sawFunctionCall = true;
    const occurrence = entry.callOccurrences.get(baseKey) ?? 0;
    entry.callOccurrences.set(baseKey, occurrence + 1);
    const sig = extractSignature(part);
    if (!sig) continue;
    const ck = occurrenceCallKey(baseKey, occurrence);
    if (entry.byCall.get(ck) !== sig) entry.byCall.set(ck, sig);
  }
  if (!sawFunctionCall) return;
  entry.expiresAtMs = Date.now() + REPLAY_TTL_MS;
  replayCache.set(key, entry);
  evictIfNeeded();
}

/**
 * Re-inject cached thought signatures into the outgoing `request.contents`, matched by functionCall
 * identity across ALL model turns (not just the last one). A functionCall part whose real signature
 * is unknown (cache miss) is filled with `DUMMY_THOUGHT_SIGNATURE` instead of being left bare,
 * because Gemini-3 rejects the entire turn (HTTP 400) on any uncovered functionCall part.
 * Returns the same array reference (mutated in place).
 */
export function applyAntigravityReplay(
  model: string,
  sessionId: string,
  contents: unknown[],
): unknown[] {
  if (!antigravityUsesReplayCache(model) || !Array.isArray(contents))
    return contents;
  const key = replayKey(model, sessionId);
  let entry = replayCache.get(key);
  if (entry && entry.expiresAtMs <= Date.now()) {
    entry = freshEntryPreservingOccurrences(entry);
    entry.expiresAtMs = Date.now() + REPLAY_TTL_MS;
    replayCache.set(key, entry);
  }
  const callOccurrences = new Map<string, number>();
  if (entry) {
    const retainedCounts = new Map<string, number>();
    for (const c of contents as { role?: string; parts?: unknown[] }[]) {
      if (
        !c ||
        typeof c !== "object" ||
        c.role !== "model" ||
        !Array.isArray(c.parts)
      )
        continue;
      for (const raw of c.parts) {
        if (!raw || typeof raw !== "object") continue;
        const fc = (raw as Record<string, unknown>).functionCall as
          { name?: unknown; args?: unknown } | undefined;
        const baseKey = fc ? functionCallKey(fc.name, fc.args) : undefined;
        if (baseKey)
          retainedCounts.set(baseKey, (retainedCounts.get(baseKey) ?? 0) + 1);
      }
    }
    // Clients compact by dropping old turns, so the retained calls are normally a
    // suffix of the session. Start at the occurrence offset of that suffix instead
    // of restarting every compacted request at occurrence zero.
    for (const [baseKey, retained] of retainedCounts) {
      const observed = entry.callOccurrences.get(baseKey) ?? 0;
      callOccurrences.set(baseKey, Math.max(0, observed - retained));
    }
  }
  for (const c of contents as { role?: string; parts?: unknown[] }[]) {
    if (
      !c ||
      typeof c !== "object" ||
      c.role !== "model" ||
      !Array.isArray(c.parts)
    )
      continue;
    for (const raw of c.parts) {
      if (!raw || typeof raw !== "object") continue;
      const part = raw as Record<string, unknown>;
      const fc = part.functionCall as
        { name?: unknown; args?: unknown } | undefined;
      if (!fc) continue;
      const baseKey = functionCallKey(fc.name, fc.args);
      let ck: string | undefined;
      if (baseKey) {
        const occurrence = callOccurrences.get(baseKey) ?? 0;
        callOccurrences.set(baseKey, occurrence + 1);
        ck = occurrenceCallKey(baseKey, occurrence);
      }
      const cached = ck ? entry?.byCall.get(ck) : undefined;
      const existing = part.thoughtSignature ?? part.thought_signature;
      if (existing !== undefined) {
        // Upgrade a dummy left by a previous fallback roundtrip when the real signature is known.
        if (cached && existing === DUMMY_THOUGHT_SIGNATURE) {
          part.thoughtSignature = cached;
          delete part.thought_signature;
        }
        continue;
      }
      part.thoughtSignature = cached ?? DUMMY_THOUGHT_SIGNATURE;
    }
  }
  return contents;
}

/** Drop the cache entry when upstream rejects a signature (clear-on-invalid). */
export function clearAntigravityReplay(model: string, sessionId: string): void {
  replayCache.delete(replayKey(model, sessionId));
}

/** Test seam. */
export function __resetAntigravityReplayCache(): void {
  replayCache.clear();
}

/** Test-only cache observability; production behavior stays keyed through the public helpers. */
export function __antigravityReplayCacheSizeForTests(): number {
  return replayCache.size;
}
