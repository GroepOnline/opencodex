import {
  budgetConfigSchema,
  saveConfigPreservingClaudeCode,
} from "../../config";
import { getBudgetTracker, type BudgetConfig } from "../../usage/budgets";
import { scanStorageForManagement } from "../../storage/scanner-job";
import {
  listTrashEntries,
  pickWireCleanupTestHooks,
  previewArchivedCleanup,
  type CleanupMode,
  type RestoreErrorCode,
} from "../../storage/cleanup";
import { runArchivedCleanupJob } from "../../storage/cleanup-job";
import {
  getRestoreTrashTestStreamResponse,
  runRestoreTrashEntryJob,
} from "../../storage/restore-job";
import {
  normalizeStorageCleanupPolicy,
  parseStorageCleanupPolicyInput,
  writeStorageCleanupPolicyToConfig,
} from "../../storage/policy";
import {
  getStorageCleanupPolicyJobState,
  getStorageCleanupPolicyTestStreamResponse,
  requestStorageCleanupPolicyRun,
} from "../../storage/policy-job";
import { resolveCodexHomeDir } from "../../codex/home";
import {
  currentUsageLogRevision,
  readUsageSnapshotForManagement,
  usageLogRevisionKey,
  type PersistedUsageEntry,
} from "../../usage/log";
import { getUsageDebugLogEntries } from "../../usage/debug";
import {
  parseRange,
  parseUsageSurface,
  summarizeUsage,
  type UsageRange,
  type UsageSummary,
  type UsageSurface,
} from "../../usage/summary";
import { getDebugLogEntries } from "../../lib/debug-log-buffer";
import { getInjectionDebugLogEntries } from "../../lib/injection-debug-log";
import {
  clearDebugSetting,
  clearDebugSettings,
  getDebugSettings,
  setDebugSettings,
  type DebugFlag,
} from "../../lib/debug-settings";
import {
  readJsonBodyCapped,
  RequestBodyTooLargeError,
} from "../../lib/request-body";
import { filterRequestLogs, getRequestLogEntries } from "../request-log";
import { jsonResponse } from "../auth-cors";
import { parseDebugLogQuery, requestLogDto } from "./shared";
import type { ManagementContext } from "./context";
const USAGE_DAY_MS = 86_400_000;
const usageSummaryCache = new Map<
  string,
  {
    revisionKey: string;
    expiresAt: number;
    summary: UsageSummary;
  }
>();

function usageEntryMatchesSurface(
  entry: PersistedUsageEntry,
  surface: UsageSurface,
): boolean {
  if (surface === "claude")
    return entry.surface === "claude" || entry.surface === "claude-desktop";
  if (surface === "grok") return entry.surface === "grok";
  if (surface === "codex")
    return entry.surface === undefined || entry.surface === "codex";
  return true;
}

function nextLocalMidnight(now: number): number {
  const next = new Date(now);
  next.setHours(24, 0, 0, 0);
  return next.getTime();
}

function usageSummaryExpiresAt(
  entries: PersistedUsageEntry[],
  range: UsageRange,
  surface: UsageSurface,
  now: number,
): number {
  let expiresAt = nextLocalMidnight(now);
  const windowMs =
    range === "7d"
      ? 7 * USAGE_DAY_MS
      : range === "30d"
        ? 30 * USAGE_DAY_MS
        : null;
  if (windowMs === null) return expiresAt;
  for (const entry of entries) {
    if (!usageEntryMatchesSurface(entry, surface)) continue;
    const expiry = entry.timestamp + windowMs;
    if (expiry > now && expiry < expiresAt) expiresAt = expiry;
  }
  return expiresAt;
}

function refreshedUsageSummary(
  summary: UsageSummary,
  range: UsageRange,
  now: number,
): UsageSummary {
  const since =
    range === "7d"
      ? now - 7 * USAGE_DAY_MS
      : range === "30d"
        ? now - 30 * USAGE_DAY_MS
        : null;
  return { ...summary, since, generatedAt: now };
}

function parseBudgetPutBody(
  raw: unknown,
  existing: BudgetConfig | undefined,
): { ok: true; budgets: BudgetConfig } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "budgets payload must be an object" };
  }
  const body = raw as Record<string, unknown>;
  const candidate: Record<string, unknown> = {};

  for (const key of ["tokenDaily", "tokenWeekly", "costDailyEur"] as const) {
    const val = body[key];
    if (val !== undefined && val !== null && val !== "") {
      candidate[key] = val;
    }
  }
  if (body.alertActions !== undefined)
    candidate.alertActions = body.alertActions;
  if (typeof body.webhookUrl === "string" && body.webhookUrl.trim()) {
    candidate.webhookUrl = body.webhookUrl.trim();
  } else if (
    body.webhookUrl !== undefined &&
    body.webhookUrl !== null &&
    body.webhookUrl !== ""
  ) {
    candidate.webhookUrl = body.webhookUrl;
  }
  if (body.enforcementMode !== undefined) {
    candidate.enforcementMode = body.enforcementMode;
  }

  // Secret handling: omit = keep existing, empty string or clearWebhookSecret = clear.
  const shouldClearSecret =
    body.clearWebhookSecret === true || body.webhookSecret === "";
  if (!shouldClearSecret) {
    if (typeof body.webhookSecret === "string" && body.webhookSecret.trim()) {
      candidate.webhookSecret = body.webhookSecret.trim();
    } else if (
      body.webhookSecret !== undefined &&
      body.webhookSecret !== null
    ) {
      candidate.webhookSecret = body.webhookSecret;
    } else if (existing?.webhookSecret?.trim()) {
      candidate.webhookSecret = existing.webhookSecret.trim();
    }
  }

  const parsed = budgetConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    return {
      ok: false,
      error: `${path}${issue?.message ?? "invalid budget config"}`,
    };
  }
  return { ok: true, budgets: parsed.data };
}

export async function handleLogsUsageRoutes(
  ctx: ManagementContext,
): Promise<Response | null> {
  const { req, url, config } = ctx;

  if (url.pathname === "/api/logs" && req.method === "GET") {
    const logs = filterRequestLogs(getRequestLogEntries(), url.searchParams);
    return jsonResponse(logs.map(requestLogDto));
  }

  if (url.pathname === "/api/debug" && req.method === "GET") {
    return jsonResponse(getDebugSettings());
  }

  if (url.pathname === "/api/debug/logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/debug/usage-logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getUsageDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/claude/inbound-debug" && req.method === "GET") {
    const { getClaudeInboundDebugEntries } =
      await import("../../claude/inbound-debug");
    const { isClaudeDebugEnabled } = await import("../../lib/debug-settings");
    return jsonResponse({
      enabled: isClaudeDebugEnabled(),
      entries: getClaudeInboundDebugEntries(),
    });
  }

  if (url.pathname === "/api/debug/injection-logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getInjectionDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/debug" && req.method === "PUT") {
    let body: {
      debug?: unknown;
      usage?: unknown;
      injection?: unknown;
      claude?: unknown;
      reset?: unknown;
    };
    try {
      body = await readJsonBodyCapped(req);
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) throw err;
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (body.reset === true) return jsonResponse(clearDebugSettings());
    if (body.reset === "debug" || body.reset === "provider")
      return jsonResponse(clearDebugSetting("debug"));
    if (body.reset === "usage") return jsonResponse(clearDebugSetting("usage"));
    if (body.reset === "injection")
      return jsonResponse(clearDebugSetting("injection"));
    if (body.reset === "claude")
      return jsonResponse(clearDebugSetting("claude"));
    const partial: Partial<Record<DebugFlag, boolean>> = {};
    for (const key of ["debug", "usage", "injection", "claude"] as const) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== "boolean")
        return jsonResponse({ error: `${key} must be a boolean` }, 400);
      partial[key] = body[key];
    }
    if (Object.keys(partial).length === 0) {
      return jsonResponse(
        {
          error: "provide debug/usage/injection/claude booleans or reset:true",
        },
        400,
      );
    }
    // Turning capture off should also flush already-captured entries (privacy contract).
    if (partial.claude === false) {
      const { clearClaudeInboundDebug } =
        await import("../../claude/inbound-debug");
      clearClaudeInboundDebug();
    }
    return jsonResponse(setDebugSettings(partial));
  }

  if (url.pathname === "/api/usage" && req.method === "GET") {
    const range = parseRange(url.searchParams.get("range"));
    const surface = parseUsageSurface(url.searchParams.get("surface"));
    const now = Date.now();
    try {
      const cacheKey = `${range}:${surface}`;
      const observedRevisionKey = usageLogRevisionKey(
        currentUsageLogRevision(),
      );
      const cached = usageSummaryCache.get(cacheKey);
      if (
        cached &&
        cached.revisionKey === observedRevisionKey &&
        now < cached.expiresAt
      ) {
        return jsonResponse(refreshedUsageSummary(cached.summary, range, now));
      }
      const snapshot = await readUsageSnapshotForManagement();
      const summary = summarizeUsage(snapshot.entries, range, now, surface);
      usageSummaryCache.set(cacheKey, {
        revisionKey: usageLogRevisionKey(snapshot.revision),
        expiresAt: usageSummaryExpiresAt(snapshot.entries, range, surface, now),
        summary,
      });
      return jsonResponse(summary);
    } catch {
      return jsonResponse({
        range,
        surface,
        since: null,
        generatedAt: now,
        summary: {
          requests: 0,
          attemptCount: 0,
          measuredRequests: 0,
          reportedRequests: 0,
          unreportedRequests: 0,
          unsupportedRequests: 0,
          estimatedRequests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: 0,
          coverageRatio: 0,
          estimatedCostUsd: 0,
          pricedRequests: 0,
          unpricedRequests: 0,
          unmeteredRequests: 0,
          p95LatencyMs: 0,
          p95TtftMs: 0,
          cacheReadRatio: 0,
          ratio429: 0,
          ratio502: 0,
        },
        days: [],
        models: [],
        providers: [],
        error: "read_failed",
      });
    }
  }

  if (url.pathname === "/api/budgets" && req.method === "GET") {
    const tracker = getBudgetTracker(config.budgets);
    return jsonResponse(tracker.getStatus());
  }

  if (url.pathname === "/api/budgets" && req.method === "PUT") {
    let raw: unknown;
    try {
      raw = await readJsonBodyCapped(req);
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) throw err;
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const parsed = parseBudgetPutBody(raw, config.budgets);
    if (!parsed.ok) {
      return jsonResponse({ error: parsed.error }, 400);
    }
    config.budgets = parsed.budgets;
    saveConfigPreservingClaudeCode(config);
    const tracker = getBudgetTracker(config.budgets);
    tracker.updateConfig(config.budgets);
    return jsonResponse({ ok: true, ...tracker.getStatus() });
  }

  if (url.pathname === "/api/budgets/test-webhook" && req.method === "POST") {
    let body: {
      webhookUrl?: unknown;
      webhookSecret?: unknown;
      clearWebhookSecret?: unknown;
    } = {};
    try {
      const text = await req.text();
      if (text.trim()) {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as {
            webhookUrl?: unknown;
            webhookSecret?: unknown;
            clearWebhookSecret?: unknown;
          };
        }
      }
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const targetUrl =
      typeof body.webhookUrl === "string" && body.webhookUrl.trim()
        ? body.webhookUrl.trim()
        : config.budgets?.webhookUrl?.trim();
    if (!targetUrl) {
      return jsonResponse({ error: "No webhook URL configured" }, 400);
    }
    const targetSecret =
      body.clearWebhookSecret === true
        ? undefined
        : typeof body.webhookSecret === "string" && body.webhookSecret.trim()
          ? body.webhookSecret.trim()
          : config.budgets?.webhookSecret;
    const tracker = getBudgetTracker(config.budgets);
    const delivery = await tracker.sendTestWebhook({
      webhookUrl: targetUrl,
      webhookSecret: targetSecret,
      clearWebhookSecret: body.clearWebhookSecret === true,
    });
    return jsonResponse(
      { ok: delivery.status === "delivered", delivery },
      delivery.status === "rejected" ? 400 : 200,
    );
  }

  if (url.pathname === "/api/budgets/deliveries" && req.method === "GET") {
    const tracker = getBudgetTracker(config.budgets);
    return jsonResponse({ deliveries: tracker.getDeliveries() });
  }

  if (url.pathname === "/api/storage" && req.method === "GET") {
    try {
      return jsonResponse(await scanStorageForManagement());
    } catch {
      return jsonResponse({
        codexHome: resolveCodexHomeDir(),
        generatedAt: Date.now(),
        total: { bytes: 0, fileCount: 0 },
        buckets: [],
        error: "scan_failed",
      });
    }
  }

  if (
    url.pathname === "/api/storage/cleanup/preview" &&
    req.method === "POST"
  ) {
    let body: { percent?: unknown };
    try {
      body = await readJsonBodyCapped(req);
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) throw err;
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const percent =
      typeof body?.percent === "number" ? body.percent : Number.NaN;
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      return jsonResponse({ error: "invalid_percent" }, 400);
    }
    const preview = previewArchivedCleanup(percent);
    // Omit absolute host paths (codexHome / absPath) from the wire response.
    return jsonResponse({
      percent: preview.percent,
      count: preview.count,
      bytes: preview.bytes,
      digest: preview.digest,
      // Dashboard only lists a handful; count/bytes/digest already bind the full set.
      candidates: preview.candidates
        .slice(0, 50)
        .map(({ relPath, bytes, mtimeMs, physicalRelPaths }) => ({
          relPath,
          bytes,
          mtimeMs,
          physicalRelPaths,
        })),
    });
  }

  if (url.pathname === "/api/storage/cleanup" && req.method === "POST") {
    let body: {
      percent?: unknown;
      mode?: unknown;
      digest?: unknown;
      _test?: unknown;
    };
    try {
      body = await readJsonBodyCapped(req);
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) throw err;
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const percent =
      typeof body?.percent === "number" ? body.percent : Number.NaN;
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      return jsonResponse({ error: "invalid_percent" }, 400);
    }
    const mode = body?.mode;
    if (mode !== "quarantine" && mode !== "permanent") {
      return jsonResponse({ error: "invalid_mode" }, 400);
    }
    const digest = typeof body?.digest === "string" ? body.digest : "";
    const testHooks =
      process.env.OPENCODEX_CLEANUP_TEST_HOOKS === "1" &&
      body &&
      typeof body === "object" &&
      "_test" in body
        ? pickWireCleanupTestHooks(body._test)
        : undefined;
    try {
      const result = await runArchivedCleanupJob({
        percent,
        mode: mode as CleanupMode,
        digest,
        ...(testHooks ? { _test: testHooks } : {}),
      });
      if (!result.ok) {
        const status =
          result.error === "codex_busy" ||
          result.error === "stale_preview" ||
          result.error === "referenced_history" ||
          result.error === "storage_mutation_busy" ||
          result.error === "restore_pending_overlap"
            ? 409
            : result.error === "invalid_mode" ||
                result.error === "invalid_digest"
              ? 400
              : 500;
        const messages: Record<string, string> = {
          codex_busy:
            "Codex is using state.sqlite — try again after quitting Codex.",
          storage_mutation_busy:
            "Another storage cleanup or restore is in progress — try again shortly.",
          stale_preview:
            "Archived files changed since preview — run Preview again.",
          restore_pending_overlap:
            "Selected archives overlap an incomplete trash restore — finish or retry restore first.",
          referenced_history:
            "Selected archives are still referenced by forked or paginated history.",
          invalid_digest: "Preview digest is missing or invalid.",
          invalid_mode: "mode must be quarantine or permanent.",
          fs_failed:
            "Filesystem cleanup failed. Some changes may already be applied — check CODEX_HOME/.trash and any recovery path in the response.",
          db_reconcile_failed: "Could not update Codex state database.",
          cleanup_failed: "Cleanup failed.",
        };
        return jsonResponse(
          {
            ok: false,
            error: result.error ?? "cleanup_failed",
            message: messages[result.error ?? ""] ?? messages.cleanup_failed,
            ...(result.trashDir ? { trashDir: result.trashDir } : {}),
          },
          status,
        );
      }
      return jsonResponse({
        ok: true,
        mode: result.mode,
        percent: result.percent,
        count: result.count,
        bytes: result.bytes,
        ...(result.trashDir ? { trashDir: result.trashDir } : {}),
        removedPaths: result.removedPaths,
      });
    } catch {
      return jsonResponse(
        {
          ok: false,
          error: "cleanup_failed",
          message: "Cleanup failed.",
        },
        500,
      );
    }
  }

  if (url.pathname === "/api/storage/trash" && req.method === "GET") {
    try {
      const entries = listTrashEntries();
      return jsonResponse({
        entries: entries.map(
          ({ id, epoch, fileCount, bytes, quarantinedAt, mode }) => ({
            id,
            epoch,
            fileCount,
            bytes,
            ...(quarantinedAt !== undefined ? { quarantinedAt } : {}),
            ...(mode ? { mode } : {}),
          }),
        ),
      });
    } catch {
      return jsonResponse({ error: "trash_list_failed", entries: [] }, 500);
    }
  }

  if (
    url.pathname === "/api/storage/trash/restore/test-stream" &&
    req.method === "GET"
  ) {
    if (process.env.OPENCODEX_CLEANUP_TEST_HOOKS === "1") {
      const stream = getRestoreTrashTestStreamResponse();
      if (stream) return stream;
    }
    // Always answer this test-only path — never fall through to the GUI SPA (200 HTML).
    return jsonResponse({ error: "not_available" }, 404);
  }

  if (url.pathname === "/api/storage/trash/restore" && req.method === "POST") {
    let body: { id?: unknown };
    try {
      body = await readJsonBodyCapped(req);
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) throw err;
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const id = typeof body?.id === "string" ? body.id : "";
    if (!id.trim()) {
      return jsonResponse(
        { error: "invalid_trash", message: "Trash entry id is required." },
        400,
      );
    }
    try {
      const result = await runRestoreTrashEntryJob(id);
      if (!result.ok) {
        const status =
          result.error === "codex_busy" ||
          result.error === "dest_exists" ||
          result.error === "storage_mutation_busy"
            ? 409
            : result.error === "missing_trash"
              ? 404
              : result.error === "invalid_trash"
                ? 400
                : 500;
        const messages: Record<RestoreErrorCode, string> = {
          invalid_trash: "Trash entry id is missing or invalid.",
          missing_trash: "Trash entry was not found.",
          codex_busy:
            "Codex is using state.sqlite — try again after quitting Codex.",
          storage_mutation_busy:
            "Another storage cleanup or restore is in progress — try again shortly.",
          dest_exists:
            "Restore destination already exists — remove or rename the archived file and retry.",
          fs_failed:
            "Filesystem restore failed. Some files may already be restored — check archived_sessions and .trash.",
          db_reconcile_failed: "Could not restore Codex state database rows.",
          restore_failed: "Restore failed.",
          restore_worker_timeout:
            "Restore took too long (over 10 minutes) and was stopped.",
          restore_worker_aborted: "Restore was cancelled during shutdown.",
          restore_worker_failed:
            "Restore worker crashed or failed unexpectedly.",
        };
        const errorCode = result.error ?? "restore_failed";
        const baseMessage = messages[errorCode] ?? messages.restore_failed;
        const message =
          result.message && errorCode === "restore_worker_failed"
            ? `${baseMessage} (${result.message})`
            : baseMessage;
        return jsonResponse(
          {
            ok: false,
            error: errorCode,
            message,
            count: result.count,
            bytes: result.bytes,
            restoredPaths: result.restoredPaths,
            ...(result.trashDir ? { trashDir: result.trashDir } : {}),
          },
          status,
        );
      }
      return jsonResponse({
        ok: true,
        trashDir: result.trashDir,
        count: result.count,
        bytes: result.bytes,
        restoredPaths: result.restoredPaths,
      });
    } catch {
      return jsonResponse(
        {
          ok: false,
          error: "restore_failed",
          message: "Restore failed.",
        },
        500,
      );
    }
  }

  if (
    url.pathname === "/api/storage/cleanup-policy/test-stream" &&
    req.method === "GET"
  ) {
    const stream = getStorageCleanupPolicyTestStreamResponse();
    if (stream) return stream;
    // Production: hook is off. Return an explicit JSON 404 — do not fall through to the GUI.
    return jsonResponse({ error: "not_found" }, 404);
  }

  if (url.pathname === "/api/storage/cleanup-policy" && req.method === "GET") {
    const policy = normalizeStorageCleanupPolicy(config.storageCleanupPolicy);
    return jsonResponse({
      ...policy,
      job: getStorageCleanupPolicyJobState(),
    });
  }

  if (url.pathname === "/api/storage/cleanup-policy" && req.method === "PUT") {
    let raw: unknown;
    try {
      raw = await readJsonBodyCapped(req);
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) throw err;
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const previous = normalizeStorageCleanupPolicy(config.storageCleanupPolicy);
    const parsed = parseStorageCleanupPolicyInput(raw, previous);
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
    // Never enable implicitly: if client omitted enabled, keep previous (default false).
    const body = raw as Record<string, unknown>;
    if (body.enabled === undefined) parsed.policy.enabled = previous.enabled;
    const saved = writeStorageCleanupPolicyToConfig(parsed.policy);
    config.storageCleanupPolicy = saved;
    return jsonResponse({
      ok: true,
      policy: saved,
      job: getStorageCleanupPolicyJobState(),
    });
  }

  if (
    url.pathname === "/api/storage/cleanup-policy/run" &&
    req.method === "POST"
  ) {
    try {
      const accepted = requestStorageCleanupPolicyRun({
        reason: "manual",
        force: true,
      });
      if (!accepted.accepted) {
        return jsonResponse(
          {
            ok: false,
            started: false,
            error: "already_running",
            message: "A cleanup policy run is already in progress.",
            job: accepted.state,
            policy: normalizeStorageCleanupPolicy(config.storageCleanupPolicy),
          },
          409,
        );
      }
      // Return promptly — clients poll GET for skip/defer/success/error outcomes.
      return jsonResponse({
        ok: true,
        started: true,
        job: accepted.state,
        policy: normalizeStorageCleanupPolicy(config.storageCleanupPolicy),
      });
    } catch {
      return jsonResponse({ ok: false, error: "cleanup_failed" }, 500);
    }
  }

  return null;
}
