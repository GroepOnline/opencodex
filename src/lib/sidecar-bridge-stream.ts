/**
 * Progress-guarded response stream consumption and terminal-event validation
 * for sidecar bridge loops.
 */
import type { AdapterEvent } from "../types";
import {
  parseStreamWithProgress,
  RoutedModelInactivityError,
  WebSearchStreamProtocolError,
} from "../web-search/progress-stream";
import type { IterationResponse } from "./sidecar-bridge-http";
import { LoopError } from "./sidecar-bridge-protocol";

export interface ConsumeIterationStreamOptions {
  signal: AbortSignal;
  inactivityTimeoutMs: number;
  /** Caller label used in abort and protocol-error messages (e.g. "image-bridge" or "web-search"). */
  label: string;
  /** Forward `text_delta` events with `phase === "commentary"` immediately instead of buffering. */
  isPassthroughCommentary?: boolean;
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
  const { signal, inactivityTimeoutMs, label, isPassthroughCommentary } =
    options;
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
        isPassthroughCommentary &&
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
