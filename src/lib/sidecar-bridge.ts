/**
 * Barrel re-exporting the focused sidecar bridge helper modules.
 *
 * Prefer importing directly from the owning submodule:
 * - `./sidecar-bridge-protocol` (SSE headers, replay, LoopError, abort linking, tool metadata)
 * - `./sidecar-bridge-thinking` (thinking and raw-reasoning extraction)
 * - `./sidecar-bridge-http` (HTTP iteration acquisition, 429/529 hop peek, bounded error body)
 * - `./sidecar-bridge-stream` (progress-guarded stream consumption and terminal validation)
 */
export {
  SSE_HEADERS,
  LoopError,
  createLinkedAbort,
  extractBridgeToolMetadata,
  jsonError,
  replay,
  type BridgeToolMetadata,
  type LinkedAbort,
} from "./sidecar-bridge-protocol";
export { extractIterationThinking } from "./sidecar-bridge-thinking";
export {
  BRIDGE_ERROR_BODY_TIMEOUT_MS,
  BRIDGE_HOP_PEEK_TIMEOUT_MS,
  drainIterationGenerator,
  peekBridgeHopMessage,
  prepareHttpIterationEvents,
  type IterationResponse,
  type PrepareHttpIterationOptions,
  type SidecarOn429Hook,
} from "./sidecar-bridge-http";
export {
  consumeIterationStream,
  type ConsumeIterationStreamOptions,
} from "./sidecar-bridge-stream";
