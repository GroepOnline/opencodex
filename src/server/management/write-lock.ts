import type { OcxConfig } from "../../types";

const writeQueues = new WeakMap<OcxConfig, Promise<void>>();

/**
 * Serializes management mutations that validate-and-write the shared runtime
 * config object. The queue is keyed by the config object so separate server
 * instances in one process do not block each other, while all writers sharing
 * one live config observe one FIFO critical section.
 */
export function queueManagementConfigWrite<T>(
  config: OcxConfig,
  run: () => Promise<T> | T,
): Promise<T> {
  const previous = writeQueues.get(config) ?? Promise.resolve();
  const result = previous.then(run);
  writeQueues.set(
    config,
    result.then(
      () => undefined,
      () => undefined,
    ),
  );
  return result;
}

const UNSERIALIZED_POST_PATHS = new Set([
  // Interactive probes, long-running login flows, storage scans and process/
  // service control do not themselves perform a synchronous shared-config
  // commit; serializing them would create avoidable head-of-line blocking.
  "/api/oauth/login",
  "/api/oauth/login/code",
  "/api/oauth/login/cancel",
  "/api/codex-auth/login",
  "/api/codex-auth/login/code",
  "/api/codex-auth/login/cancel",
  // Manual account import verifies the credential against ChatGPT before its
  // short local config commit; that commit is queued inside the route instead.
  "/api/codex-auth/accounts",
  // Reset-credit consume only performs external ChatGPT work plus credential/
  // quota-store refreshes; it never commits the shared runtime config.
  "/api/codex-auth/reset-credits/consume",
  "/api/providers/test",
  "/api/startup-action",
  "/api/windows-tray",
  "/api/update/run",
  "/api/system/restart",
  "/api/stop",
  "/api/grok/apply",
  "/api/response-cache/clear",
  "/api/providers/models/refresh",
  "/api/budgets/test-webhook",
  "/api/sync",
  "/api/storage/cleanup",
  "/api/storage/cleanup/preview",
  "/api/storage/cleanup-policy/run",
  "/api/storage/trash/restore",
  "/api/storage/trash/restore/test-stream",
]);

const UNSERIALIZED_WRITE_PATHS = new Set([
  // Bulk quota validation fans out to ChatGPT before its short pause/save
  // commit; the route queues that commit itself.
  "/api/codex-auth/accounts/pause-exhausted",
]);

function isUnserializedPostPath(pathname: string): boolean {
  return UNSERIALIZED_POST_PATHS.has(pathname);
}

/**
 * Conservative route-level classification. PUT/PATCH/DELETE management routes
 * are mutations by contract except routes that explicitly queue only their short
 * local commit after external work. POST is mixed, so long probe/login/storage
 * work is excluded explicitly; the remaining POST mutations share the write queue.
 */
export function requiresManagementConfigWriteSerialization(
  req: Request,
  url: URL,
): boolean {
  if (!url.pathname.startsWith("/api/")) return false;
  if (UNSERIALIZED_WRITE_PATHS.has(url.pathname)) return false;
  if (
    req.method === "PUT" ||
    req.method === "PATCH" ||
    req.method === "DELETE"
  ) {
    return true;
  }
  return req.method === "POST" && !isUnserializedPostPath(url.pathname);
}
