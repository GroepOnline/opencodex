/**
 * Core protocol and lifecycle primitives shared by sidecar bridge loops
 * (image/video bridge and web-search).
 */
import type { AdapterEvent, OcxTool } from "../types";
import { namespacedToolName } from "../types";

export const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

export async function* replay(
  events: AdapterEvent[],
): AsyncGenerator<AdapterEvent> {
  for (const e of events) yield e;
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
