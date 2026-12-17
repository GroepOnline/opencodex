import { createHash, type Hash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  appendFileSync,
  statSync,
  type Stats,
} from "node:fs";
import { open as openAsync, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { maskClientAddress } from "../lib/client-ip";
import { sanitizeClientUserAgent } from "../lib/client-user-agent";
import { getConfigDir } from "../config";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { sanitizeUsageDurationMs } from "./duration";
import { assertUsageLogPathIsolatedForTests } from "./isolation";
import { usageDisplayTotalTokens } from "./totals";
import type { OcxUsage } from "../types";
import {
  normalizePromptCacheRequestObservation,
  type PromptCacheRequestObservation,
} from "../prompt-cache/observability";
import { normalizeUsageTraceMeta, type UsageTraceMeta } from "../trace/types";
import { UsageRollup } from "./rollup";
import type { UsageRange, UsageSummary, UsageSurface } from "./summary";

export type UsageStatus =
  "reported" | "unreported" | "unsupported" | "estimated";

export type AttemptRecoveryKind =
  | "transient-5xx"
  | "connection-reset"
  | "oauth-401"
  | "key-429"
  | "anthropic-oauth-429"
  | "google-antigravity-oauth-429"
  | "image-413";

export interface PersistedUsageAttempt {
  ordinal: number;
  provider: string;
  model: string;
  adapter: string;
  status: number;
  durationMs: number;
  /** TTFT relative to THIS attempt's start (WP4); unset for non-streaming/tool-only. */
  firstOutputMs?: number;
  sendCount: number;
  recoveryKinds: AttemptRecoveryKind[];
  usageStatus: UsageStatus;
  inputTokenEstimate?: number;
  usage?: OcxUsage;
  totalTokens?: number;
  errorCode?: string;
  /** Target-specific reasoning intent and exact adapter-normalized wire parameter. */
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number;
  /**
   * Account identity for attribution. OAuth and key-pool rows carry the stable store id;
   * Codex rows carry a privacy-safe pseudonym (`main` or `p<hex6>`), never the raw store id.
   * Distinct from `account`, which remains the display label suffix when present.
   */
  providerAccountId?: string;
}

export interface PersistedUsageEntry {
  requestId: string;
  timestamp: number;
  provider: string;
  model: string;
  /** Adapter that produced the final upstream wire request. */
  adapter?: string;
  /** Structural prompt-cache metadata from the final outbound request. */
  promptCache?: PromptCacheRequestObservation;
  surface?: "claude" | "claude-desktop" | "codex" | "grok";
  /** Inbound client attribution captured at the fetch boundary (masked peer prefix / User-Agent). */
  clientAddress?: string;
  clientUserAgent?: string;
  /** Best-effort chat/session correlation for Logs grouping (#330). */
  conversationId?: string;
  /**
   * Pseudonymized Codex account label extracted from the provider display label at
   * write time (the `p<hex6>` suffix account-label.ts appends, or legacy `main`).
   * Absent on rows whose provider carries no account suffix.
   */
  account?: string;
  /**
   * Account identity for attribution. OAuth and key-pool rows carry the stable store id;
   * Codex rows carry a privacy-safe pseudonym (`main` or `p<hex6>`), never the raw store id.
   * Distinct from `account`, which remains the display label suffix when present.
   */
  providerAccountId?: string;
  resolvedModel?: string;
  requestedModel?: string;
  /** Reasoning effort / service-tier metadata for GUI Logs after restart. */
  requestedEffort?: string;
  /** Adapter-normalized tier and exact upstream parameter emitted for this request. */
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number;
  requestedServiceTier?: string;
  requestedSpeedLabel?: string;
  configuredServiceTier?: string;
  configuredSpeedLabel?: string;
  modelSupportsServiceTier?: boolean;
  responseServiceTier?: string;
  /** Whether the client requested a streamed generation. */
  stream?: boolean;
  status: number;
  durationMs: number;
  /** TTFT relative to the request start (WP4); unset for non-streaming/tool-only. */
  firstOutputMs?: number;
  usageStatus: UsageStatus;
  usage?: OcxUsage;
  totalTokens?: number;
  attempts?: PersistedUsageAttempt[];
  // Failure diagnostics (devlog/_plan/260716_claudecode_hardening/030): persisted for
  // status>=400 or non-completed terminals so incidents survive the in-memory ring buffer.
  errorCode?: string;
  terminalStatus?: string;
  closeReason?:
    | "terminal"
    | "client_cancel"
    | "non_stream"
    | "body_stall"
    | "body_overflow";
  /** Already redacted + capped at capture (request-log.ts redactSecretString().slice(0,500)). */
  upstreamError?: string;
  /** Key into trace.sqlite; present only when this request's bodies were stored there. */
  traceId?: string;
  /** Payload-free trace summary (sizes, counts, hashes); see src/trace. */
  trace?: UsageTraceMeta;
}

const KNOWN_USAGE_SURFACES = new Set<
  NonNullable<PersistedUsageEntry["surface"]>
>(["claude", "claude-desktop", "codex", "grok"]);

/**
 * The serializer guard for `surface`. Two failure modes shaped this: a literal
 * whitelist ("claude" | "claude-desktop" only) silently dropped every NEW surface at
 * write time, while a plain truthy spread would persist junk values from hand-edited
 * logs. Membership in this set is the middle path: adding a surface here is one edit,
 * and unknown values are still dropped.
 */
export function isKnownUsageSurface(
  value: unknown,
): value is NonNullable<PersistedUsageEntry["surface"]> {
  return (
    typeof value === "string" &&
    KNOWN_USAGE_SURFACES.has(
      value as NonNullable<PersistedUsageEntry["surface"]>,
    )
  );
}

export function usageLogPath(): string {
  return join(getConfigDir(), "usage.jsonl");
}

export function usageTotalTokens(
  usage: OcxUsage | undefined,
): number | undefined {
  return usageDisplayTotalTokens(usage);
}

/**
 * Providers whose adapters can only estimate usage (no authoritative per-turn frame).
 * Callers should pass the route ADAPTER when available; the name-prefix match is a
 * fallback for paths that only know the configured provider name (e.g. "cursor-mykey").
 */
function isEstimatedUsageProvider(providerOrAdapter: string): boolean {
  return (
    providerOrAdapter === "kiro" ||
    providerOrAdapter.startsWith("kiro-") ||
    providerOrAdapter === "cursor" ||
    providerOrAdapter.startsWith("cursor-")
  );
}

export function usageForFinalLog(
  provider: string,
  usage: OcxUsage | undefined,
): OcxUsage | undefined {
  if (!usage) return undefined;
  if (usage.estimated || isEstimatedUsageProvider(provider))
    return { ...usage, estimated: true };
  return usage;
}

export function usageStatusForFinalLog(
  usage: OcxUsage | undefined,
): UsageStatus {
  if (!usage) return "unreported";
  return usage.estimated ? "estimated" : "reported";
}

function normalizeUsageValue(
  usage: OcxUsage | undefined,
): OcxUsage | undefined {
  if (!usage) return undefined;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    // Absolute active-context checkpoint (types.ts). Stateful providers such as Kiro report
    // per-attempt usage only, so this field is the ONLY carrier of the cumulative context
    // figure once the log records raw adapter usage instead of re-parsing the bridged wire
    // (usageFromBridge, request-log.ts). Omitting it here silently dropped Kiro's context
    // growth from every persisted row. It is deliberately NOT folded into totalTokens:
    // a checkpoint is not a per-request total and must never be summed across requests.
    ...(typeof usage.contextTotalTokens === "number"
      ? { contextTotalTokens: usage.contextTotalTokens }
      : {}),
    ...(typeof usage.totalTokens === "number"
      ? { totalTokens: usage.totalTokens }
      : {}),
    ...(typeof usage.cachedInputTokens === "number"
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    ...(typeof usage.cacheReadInputTokens === "number"
      ? { cacheReadInputTokens: usage.cacheReadInputTokens }
      : {}),
    ...(typeof usage.cacheCreationInputTokens === "number"
      ? { cacheCreationInputTokens: usage.cacheCreationInputTokens }
      : {}),
    ...(typeof usage.reasoningOutputTokens === "number"
      ? { reasoningOutputTokens: usage.reasoningOutputTokens }
      : {}),
    ...(usage.estimated ? { estimated: true } : {}),
  };
}

const ATTEMPT_RECOVERY_KINDS = new Set<AttemptRecoveryKind>([
  "transient-5xx",
  "connection-reset",
  "oauth-401",
  "key-429",
  "anthropic-oauth-429",
  "image-413",
]);
const USAGE_STATUSES = new Set<UsageStatus>([
  "reported",
  "unreported",
  "unsupported",
  "estimated",
]);

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function normalizeAttemptUsage(raw: unknown): OcxUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const usage = raw as Record<string, unknown>;
  if (
    !isNonNegativeFiniteNumber(usage.inputTokens) ||
    !isNonNegativeFiniteNumber(usage.outputTokens)
  )
    return null;
  for (const key of [
    "contextTotalTokens",
    "totalTokens",
    "cachedInputTokens",
    "cacheReadInputTokens",
    "cacheCreationInputTokens",
    "reasoningOutputTokens",
  ] as const) {
    if (key in usage && !isNonNegativeFiniteNumber(usage[key])) return null;
  }
  if ("estimated" in usage && typeof usage.estimated !== "boolean") return null;
  return normalizeUsageValue(usage as unknown as OcxUsage) ?? null;
}

function normalizeUsageAttempt(raw: unknown): PersistedUsageAttempt | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const attempt = raw as Record<string, unknown>;
  if (
    typeof attempt.ordinal !== "number" ||
    !Number.isInteger(attempt.ordinal) ||
    attempt.ordinal < 1 ||
    typeof attempt.provider !== "string" ||
    !attempt.provider ||
    typeof attempt.model !== "string" ||
    !attempt.model ||
    typeof attempt.adapter !== "string" ||
    !attempt.adapter ||
    typeof attempt.status !== "number" ||
    !Number.isInteger(attempt.status) ||
    attempt.status < 100 ||
    attempt.status > 599 ||
    typeof attempt.durationMs !== "number" ||
    !Number.isFinite(attempt.durationMs) ||
    attempt.durationMs < 0 ||
    typeof attempt.sendCount !== "number" ||
    !Number.isInteger(attempt.sendCount) ||
    attempt.sendCount < 0 ||
    typeof attempt.usageStatus !== "string" ||
    !USAGE_STATUSES.has(attempt.usageStatus as UsageStatus)
  ) {
    return null;
  }
  if (
    "inputTokenEstimate" in attempt &&
    !isNonNegativeFiniteNumber(attempt.inputTokenEstimate)
  )
    return null;
  if (
    "firstOutputMs" in attempt &&
    !isNonNegativeFiniteNumber(attempt.firstOutputMs)
  )
    return null;
  if (
    "totalTokens" in attempt &&
    !isNonNegativeFiniteNumber(attempt.totalTokens)
  )
    return null;
  const usage =
    "usage" in attempt ? normalizeAttemptUsage(attempt.usage) : undefined;
  if ("usage" in attempt && usage === null) return null;
  const recoveryKinds = Array.isArray(attempt.recoveryKinds)
    ? [
        ...new Set(
          attempt.recoveryKinds.filter(
            (value): value is AttemptRecoveryKind =>
              typeof value === "string" &&
              ATTEMPT_RECOVERY_KINDS.has(value as AttemptRecoveryKind),
          ),
        ),
      ]
    : [];
  return {
    ordinal: attempt.ordinal as number,
    provider: attempt.provider,
    model: attempt.model,
    adapter: attempt.adapter,
    status: attempt.status,
    durationMs: attempt.durationMs,
    ...(isNonNegativeFiniteNumber(attempt.firstOutputMs)
      ? { firstOutputMs: attempt.firstOutputMs }
      : {}),
    sendCount: attempt.sendCount as number,
    recoveryKinds,
    usageStatus: attempt.usageStatus as UsageStatus,
    ...(isNonNegativeFiniteNumber(attempt.inputTokenEstimate)
      ? { inputTokenEstimate: attempt.inputTokenEstimate }
      : {}),
    ...(usage ? { usage } : {}),
    ...(isNonNegativeFiniteNumber(attempt.totalTokens)
      ? { totalTokens: attempt.totalTokens }
      : {}),
    ...(typeof attempt.errorCode === "string"
      ? { errorCode: attempt.errorCode }
      : {}),
    ...(typeof attempt.providerAccountId === "string" &&
    attempt.providerAccountId.trim()
      ? {
          providerAccountId: capMetadataString(
            attempt.providerAccountId.trim(),
          ),
        }
      : {}),
    ...(typeof attempt.requestedEffort === "string" && attempt.requestedEffort
      ? { requestedEffort: capMetadataString(attempt.requestedEffort) }
      : {}),
    ...(typeof attempt.effectiveEffort === "string" && attempt.effectiveEffort
      ? { effectiveEffort: capMetadataString(attempt.effectiveEffort) }
      : {}),
    ...(typeof attempt.reasoningWireField === "string" &&
    attempt.reasoningWireField
      ? { reasoningWireField: capMetadataString(attempt.reasoningWireField) }
      : {}),
    ...(typeof attempt.reasoningWireValue === "string" &&
    attempt.reasoningWireValue
      ? { reasoningWireValue: capMetadataString(attempt.reasoningWireValue) }
      : isNonNegativeFiniteNumber(attempt.reasoningWireValue)
        ? { reasoningWireValue: attempt.reasoningWireValue }
        : {}),
  };
}

function normalizedAttempts(raw: unknown): PersistedUsageAttempt[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(normalizeUsageAttempt)
    .filter((attempt): attempt is PersistedUsageAttempt => attempt !== null);
}

const MAX_METADATA_STRING_LEN = 64;
function capMetadataString(s: string): string {
  return s.length > MAX_METADATA_STRING_LEN
    ? s.slice(0, MAX_METADATA_STRING_LEN)
    : s;
}

/**
 * Normalizes a persisted usage entry for storage.
 *
 * Removes invalid optional fields, trims and caps metadata strings, normalizes usage and attempts, and preserves valid request, status, timing, and diagnostic data.
 *
 * @returns The normalized persisted usage entry
 */
function normalizeUsageEntry(entry: PersistedUsageEntry): PersistedUsageEntry {
  const attempts = normalizedAttempts(entry.attempts);
  const promptCache = normalizePromptCacheRequestObservation(entry.promptCache);
  const clientUserAgent = sanitizeClientUserAgent(entry.clientUserAgent);
  const clientAddress = maskClientAddress(entry.clientAddress);
  return {
    requestId: entry.requestId,
    timestamp: entry.timestamp,
    provider: entry.provider,
    model: entry.model,
    ...(typeof entry.adapter === "string" && entry.adapter.trim()
      ? { adapter: capMetadataString(entry.adapter.trim()) }
      : {}),
    ...(promptCache ? { promptCache } : {}),
    ...(isKnownUsageSurface(entry.surface) ? { surface: entry.surface } : {}),
    ...(clientAddress ? { clientAddress } : {}),
    ...(clientUserAgent ? { clientUserAgent } : {}),
    ...(typeof entry.conversationId === "string" && entry.conversationId.trim()
      ? { conversationId: entry.conversationId.trim().slice(0, 128) }
      : {}),
    ...(typeof entry.account === "string" && entry.account.trim()
      ? { account: capMetadataString(entry.account.trim()) }
      : {}),
    ...(typeof entry.providerAccountId === "string" &&
    entry.providerAccountId.trim()
      ? { providerAccountId: capMetadataString(entry.providerAccountId.trim()) }
      : {}),
    ...(entry.resolvedModel ? { resolvedModel: entry.resolvedModel } : {}),
    ...(entry.requestedModel ? { requestedModel: entry.requestedModel } : {}),
    ...(typeof entry.requestedEffort === "string" && entry.requestedEffort
      ? { requestedEffort: capMetadataString(entry.requestedEffort) }
      : {}),
    ...(typeof entry.effectiveEffort === "string" && entry.effectiveEffort
      ? { effectiveEffort: capMetadataString(entry.effectiveEffort) }
      : {}),
    ...(typeof entry.reasoningWireField === "string" && entry.reasoningWireField
      ? { reasoningWireField: capMetadataString(entry.reasoningWireField) }
      : {}),
    ...(typeof entry.reasoningWireValue === "string" && entry.reasoningWireValue
      ? { reasoningWireValue: capMetadataString(entry.reasoningWireValue) }
      : isNonNegativeFiniteNumber(entry.reasoningWireValue)
        ? { reasoningWireValue: entry.reasoningWireValue }
        : {}),
    ...(typeof entry.requestedServiceTier === "string" &&
    entry.requestedServiceTier
      ? { requestedServiceTier: capMetadataString(entry.requestedServiceTier) }
      : {}),
    ...(typeof entry.requestedSpeedLabel === "string" &&
    entry.requestedSpeedLabel
      ? { requestedSpeedLabel: capMetadataString(entry.requestedSpeedLabel) }
      : {}),
    ...(typeof entry.configuredServiceTier === "string" &&
    entry.configuredServiceTier
      ? {
          configuredServiceTier: capMetadataString(entry.configuredServiceTier),
        }
      : {}),
    ...(typeof entry.configuredSpeedLabel === "string" &&
    entry.configuredSpeedLabel
      ? { configuredSpeedLabel: capMetadataString(entry.configuredSpeedLabel) }
      : {}),
    ...(typeof entry.modelSupportsServiceTier === "boolean"
      ? { modelSupportsServiceTier: entry.modelSupportsServiceTier }
      : {}),
    ...(typeof entry.responseServiceTier === "string" &&
    entry.responseServiceTier
      ? { responseServiceTier: capMetadataString(entry.responseServiceTier) }
      : {}),
    ...(typeof entry.stream === "boolean" ? { stream: entry.stream } : {}),
    status: entry.status,
    durationMs: entry.durationMs,
    ...(isNonNegativeFiniteNumber(entry.firstOutputMs)
      ? { firstOutputMs: entry.firstOutputMs }
      : {}),
    usageStatus: entry.usageStatus,
    ...(entry.usage ? { usage: normalizeUsageValue(entry.usage) } : {}),
    ...(typeof entry.totalTokens === "number"
      ? { totalTokens: entry.totalTokens }
      : {}),
    ...(attempts.length > 0 ? { attempts } : {}),
    ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
    ...(entry.terminalStatus ? { terminalStatus: entry.terminalStatus } : {}),
    ...(entry.closeReason ? { closeReason: entry.closeReason } : {}),
    ...(entry.upstreamError ? { upstreamError: entry.upstreamError } : {}),
    ...(typeof entry.traceId === "string" && entry.traceId
      ? { traceId: capMetadataString(entry.traceId) }
      : {}),
    ...(normalizeUsageTraceMeta(entry.trace)
      ? { trace: normalizeUsageTraceMeta(entry.trace) }
      : {}),
  };
}

function ensureUsageLogDir(): void {
  const dir = getConfigDir();
  recordOwnedConfigPath(dir, usageLogPath());
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best-effort on platforms that ignore chmod */
  }
}

/**
 * Bounded structural observation of one successfully appended usage row.
 *
 * Carries fixed enums, scalar counts, and provider/model identifiers needed by
 * usage-derived observers (runtime metrics and budget tracking). Request IDs,
 * accounts, conversations, errors, attempts, paths, and free-form metadata
 * never appear here.
 */
export interface UsageAppendObservation {
  surface?: NonNullable<PersistedUsageEntry["surface"]>;
  provider?: string;
  model?: string;
  status: number;
  durationMs: number;
  firstOutputMs?: number;
  terminalStatus?: "completed" | "incomplete" | "failed";
  usage?: OcxUsage;
}

export type UsageAppendObserver = (observation: UsageAppendObservation) => void;

interface BufferedUsageRow {
  /** Log path captured at append time; a later config-dir switch cannot misdirect the row. */
  path: string;
  /** Config dir the path belongs to, captured alongside it. */
  dir: string;
  /**
   * Config-dir generation at append time (dev:ino:birthtimeMs). A deleted-then-
   * recreated directory reuses the same path string; rows queued under the old
   * generation must drop at flush instead of writing into the replacement.
   */
  dirId: string;
  line: string;
  entry: PersistedUsageEntry;
}

/**
 * Internal infrastructure bound, not a dynamic plugin system. The process registers a
 * small fixed set of observers (runtime metrics today); overflow is a programming error
 * surfaced loudly at registration time rather than an unbounded fan-out.
 */
const MAX_USAGE_APPEND_OBSERVERS = 8;
const usageAppendObservers: UsageAppendObserver[] = [];

/**
 * Subscribe to successful usage appends. Observers are invoked in registration
 * order, strictly AFTER the row is durably appended. Writes are buffered (see
 * appendUsageEntry), so notification may fire on a later event-loop turn than the
 * append call itself; a failed append never notifies. Returns an idempotent
 * unsubscribe function.
 */
export function subscribeUsageAppends(
  observer: UsageAppendObserver,
): () => void {
  if (usageAppendObservers.length >= MAX_USAGE_APPEND_OBSERVERS) {
    throw new RangeError(
      `usage append observer limit of ${MAX_USAGE_APPEND_OBSERVERS} exceeded`,
    );
  }
  usageAppendObservers.push(observer);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const index = usageAppendObservers.indexOf(observer);
    if (index >= 0) usageAppendObservers.splice(index, 1);
  };
}

function usageAppendObservation(
  entry: PersistedUsageEntry,
): UsageAppendObservation {
  // `entry` is the already-normalized row that was appended. Copy only the bounded
  // structural fields; the usage object is cloned so no observer can mutate another
  // observer's payload or retained state.
  return {
    ...(isKnownUsageSurface(entry.surface) ? { surface: entry.surface } : {}),
    ...(typeof entry.provider === "string" && entry.provider.trim()
      ? { provider: entry.provider }
      : {}),
    ...(typeof entry.model === "string" && entry.model.trim()
      ? { model: entry.model }
      : {}),
    status: entry.status,
    durationMs: entry.durationMs,
    ...(isNonNegativeFiniteNumber(entry.firstOutputMs)
      ? { firstOutputMs: entry.firstOutputMs }
      : {}),
    ...(entry.terminalStatus === "completed" ||
    entry.terminalStatus === "incomplete" ||
    entry.terminalStatus === "failed"
      ? { terminalStatus: entry.terminalStatus }
      : {}),
    ...(entry.usage ? { usage: { ...entry.usage } } : {}),
  };
}

function notifyUsageAppendObservers(entry: PersistedUsageEntry): void {
  for (const observer of [...usageAppendObservers]) {
    try {
      observer(usageAppendObservation(entry));
    } catch {
      // Observer defects are isolated: a successful usage append must never fail,
      // and later observers still run in order.
    }
  }
}

/**
 * Buffered usage.jsonl writer.
 *
 * appendFileSync-per-request put an open/write/close + chmod burst on the hot
 * request path. Instead, appendUsageEntry only normalizes and queues the line;
 * rows flush as one batched write on an unref'd interval, immediately once
 * USAGE_LOG_FLUSH_ROW_THRESHOLD rows are pending, before every read entry point
 * (readers always observe their own writes), on graceful drain, and at process
 * exit. A write failure never reaches the request path: the failed batch is
 * dropped and counted (telemetry loss stays observable, memory stays bounded).
 */
const USAGE_LOG_FLUSH_INTERVAL_MS = 250;
const USAGE_LOG_FLUSH_ROW_THRESHOLD = 64;
const USAGE_LOG_MAX_BUFFERED_ROWS = 4_096;

const bufferedUsageRows: BufferedUsageRow[] = [];
let usageLogFlushTimer: ReturnType<typeof setTimeout> | null = null;
let usageLogExitHookInstalled = false;
const usageLogWriterStats = {
  flushedRows: 0,
  droppedRows: 0,
  writeFailures: 0,
  lastError: "",
};

/** Test/debug observability into the buffered writer. */
export function usageLogWriterStatsForTests(): Readonly<
  typeof usageLogWriterStats
> & { bufferedRows: number } {
  return { ...usageLogWriterStats, bufferedRows: bufferedUsageRows.length };
}

function scheduleUsageLogFlush(): void {
  if (usageLogFlushTimer !== null) return;
  usageLogFlushTimer = setTimeout(() => {
    usageLogFlushTimer = null;
    flushUsageLog();
  }, USAGE_LOG_FLUSH_INTERVAL_MS);
  // Telemetry must not keep a dying process alive; the exit hook still flushes.
  usageLogFlushTimer.unref?.();
}

function enforceUsageLogBufferBound(): void {
  const overflow = bufferedUsageRows.length - USAGE_LOG_MAX_BUFFERED_ROWS;
  if (overflow <= 0) return;
  bufferedUsageRows.splice(0, overflow);
  usageLogWriterStats.droppedRows += overflow;
}

/**
 * Durably append every buffered row in FIFO order, batching rows that share a
 * captured log path into a single write. Never throws: a failed batch is dropped
 * (counted in usageLogWriterStatsForTests) and emits no append observation,
 * because the observer contract is "strictly after durable append". Read entry
 * points and shutdown call this directly.
 */
export function flushUsageLog(): void {
  if (usageLogFlushTimer !== null) {
    clearTimeout(usageLogFlushTimer);
    usageLogFlushTimer = null;
  }
  if (bufferedUsageRows.length === 0) return;
  const pending = bufferedUsageRows.splice(0, bufferedUsageRows.length);
  let start = 0;
  while (start < pending.length) {
    let end = start + 1;
    while (
      end < pending.length &&
      pending[end]!.path === pending[start]!.path &&
      pending[end]!.dirId === pending[start]!.dirId
    ) {
      end += 1;
    }
    const batch = pending.slice(start, end);
    try {
      // A queued row whose config dir was deleted (and maybe recreated) must not
      // write into the replacement generation.
      const stat = statSync(batch[0]!.dir);
      if (`${stat.dev}:${stat.ino}:${stat.birthtimeMs}` !== batch[0]!.dirId) {
        usageLogWriterStats.droppedRows += batch.length;
        start = end;
        continue;
      }
      appendFileSync(batch[0]!.path, batch.map((row) => row.line).join(""), {
        encoding: "utf-8",
        mode: 0o600,
      });
      try {
        chmodSync(batch[0]!.path, 0o600);
      } catch {
        /* best-effort on platforms that ignore chmod */
      }
      usageLogWriterStats.flushedRows += batch.length;
      for (const row of batch) notifyUsageAppendObservers(row.entry);
    } catch (err) {
      usageLogWriterStats.writeFailures += 1;
      usageLogWriterStats.droppedRows += batch.length;
      usageLogWriterStats.lastError =
        err instanceof Error ? err.message : String(err);
    }
    start = end;
  }
}

function ensureUsageLogExitHook(): void {
  if (usageLogExitHookInstalled) return;
  usageLogExitHookInstalled = true;
  // "exit" also covers process.exit() callers that bypass drainAndShutdown; the
  // flush is synchronous, which is all the exit event permits anyway.
  process.on("exit", () => flushUsageLog());
}

export function appendUsageEntry(entry: PersistedUsageEntry): void {
  const path = usageLogPath();
  assertUsageLogPathIsolatedForTests(path);
  ensureUsageLogDir();
  const dir = getConfigDir();
  const stat = statSync(dir);
  const normalized = normalizeUsageEntry({
    ...entry,
    durationMs: sanitizeUsageDurationMs(entry.durationMs, {
      persisted: true,
    }),
  });
  bufferedUsageRows.push({
    path,
    dir,
    dirId: `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`,
    line: `${JSON.stringify(normalized)}\n`,
    entry: normalized,
  });
  enforceUsageLogBufferBound();
  ensureUsageLogExitHook();
  if (bufferedUsageRows.length >= USAGE_LOG_FLUSH_ROW_THRESHOLD)
    flushUsageLog();
  else scheduleUsageLogFlush();
}

export type UsageLogRevision = {
  path: string;
  dev: number;
  ino: number;
  birthtimeMs: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
};

const USAGE_READ_CHUNK_BYTES = 512 * 1024;

interface UsageReaderWatermark {
  path: string;
  dev: number;
  ino: number;
  birthtimeMs: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  offset: number;
  consumedDigest: string;
}

interface UsageManagementReaderState {
  watermark: UsageReaderWatermark;
  revision: UsageLogRevision;
  rollup: UsageRollup;
}

interface IncrementalUsageReadOptions {
  handle: FileHandle;
  path: string;
  fileStat: Stats;
  prev: UsageManagementReaderState | null;
  prefetched?: { buffer: Buffer; bytesRead: number };
}

type UsageParseYieldHook = () => void | Promise<void>;

let usageReadCacheStats = { fullReads: 0, tailReads: 0, parsedLines: 0 };
let managementReaderState: UsageManagementReaderState | null = null;
let managementReadGeneration = 0;
let managementCommittedGeneration = 0;
let managementUsageReadInflight: {
  key: string;
  revision: UsageLogRevision;
  promise: Promise<UsageManagementReaderState | null>;
} | null = null;
let managementSnapshotReadInflight: {
  key: string;
  promise: Promise<{
    entries: PersistedUsageEntry[];
    revision: UsageLogRevision;
  }>;
} | null = null;
let usageParseYieldHookForTests: UsageParseYieldHook | null = null;

/** Test-only observability for proving that unchanged prefixes are not reparsed. */
export function usageReadCacheStatsForTests(): Readonly<
  typeof usageReadCacheStats
> {
  return { ...usageReadCacheStats };
}

/** Test-only observability for verifying bounded reader state and ENOENT invalidation. */
export function managementReaderStateForTests(): {
  hasState: boolean;
  hasRetainedEntries: boolean;
  offset: number | null;
} {
  return {
    hasState: managementReaderState !== null,
    hasRetainedEntries:
      managementReaderState !== null && "entries" in managementReaderState,
    offset: managementReaderState?.watermark.offset ?? null,
  };
}

/** Test-only hook invoked at cooperative parse yields for deterministic concurrency tests. */
export function setUsageParseYieldHookForTests(
  hook: UsageParseYieldHook | null,
): void {
  usageParseYieldHookForTests = hook;
}

export function resetUsageReadCacheForTests(): void {
  // Drain leftovers first: queued rows carry their captured path, so rows appended
  // under a previous OPENCODEX_HOME still land in their own log, never the next one.
  flushUsageLog();
  usageReadCacheStats = { fullReads: 0, tailReads: 0, parsedLines: 0 };
  managementReaderState = null;
  managementUsageReadInflight = null;
  managementSnapshotReadInflight = null;
  usageParseYieldHookForTests = null;
  managementReadGeneration += 1;
  managementCommittedGeneration = managementReadGeneration;
}

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

async function readRangeAsync(
  handle: FileHandle,
  length: number,
  position: number,
): Promise<Buffer | null> {
  if (length <= 0) return Buffer.alloc(0);
  const output = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const toRead = Math.min(USAGE_READ_CHUNK_BYTES, length - offset);
    const { bytesRead } = await handle.read(
      output,
      offset,
      toRead,
      position + offset,
    );
    if (bytesRead === 0) return null;
    offset += bytesRead;
  }
  return output;
}

function usageLogRevision(path: string, stat: Stats): UsageLogRevision {
  if (!stat.isFile()) throw new Error("usage log is not a regular file");
  return {
    path,
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    birthtimeMs: Number(stat.birthtimeMs),
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeMs),
    ctimeMs: Number(stat.ctimeMs),
  };
}

export function usageLogRevisionKey(revision: UsageLogRevision | null): string {
  if (!revision) return "missing";
  return [
    revision.path,
    revision.dev,
    revision.ino,
    revision.birthtimeMs,
    revision.size,
    revision.mtimeMs,
    revision.ctimeMs,
  ].join("\0");
}

export function currentUsageLogRevision(): UsageLogRevision | null {
  flushUsageLog();
  const path = usageLogPath();
  if (!existsSync(path)) return null;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    return usageLogRevision(path, fstatSync(fd));
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function parseUsageTextCooperatively(
  text: string,
): Promise<PersistedUsageEntry[]> {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  let nonEmptyCount = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim()) nonEmptyCount += 1;
  }
  usageReadCacheStats.parsedLines += nonEmptyCount;
  const entries: PersistedUsageEntry[] = [];
  const batchSize = 1_000;
  for (let offset = 0; offset < lines.length; offset += batchSize) {
    entries.push(...parseUsageLines(lines.slice(offset, offset + batchSize)));
    if (offset + batchSize < lines.length) {
      if (usageParseYieldHookForTests) {
        await usageParseYieldHookForTests();
      }
      // JSON parsing dominates large-log startup. Yield between bounded batches so
      // Bun can continue serving health and settings requests on the same thread.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  return entries;
}

async function foldEntriesCooperatively(
  rollup: UsageRollup,
  entries: readonly PersistedUsageEntry[],
): Promise<void> {
  const batchSize = 1_000;
  for (let offset = 0; offset < entries.length; offset += batchSize) {
    const end = Math.min(offset + batchSize, entries.length);
    for (let i = offset; i < end; i++) {
      rollup.add(entries[i]!);
    }
    if (end < entries.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
}

function sameFileIdentity(
  watermark: UsageReaderWatermark,
  revision: UsageLogRevision,
): boolean {
  return (
    watermark.path === revision.path &&
    watermark.dev === revision.dev &&
    watermark.ino === revision.ino &&
    watermark.birthtimeMs === revision.birthtimeMs
  );
}

function isValidUsageJsonLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  try {
    const parsed = JSON.parse(trimmed) as PersistedUsageEntry;
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      typeof parsed.requestId === "string"
    );
  } catch {
    return false;
  }
}

/**
 * Returns the byte length of complete, consumable usage log data in `bytes`.
 * Includes a complete, valid JSON usage row at EOF even without a trailing `\n`
 * (matching `readUsageEntries`), while deferring genuinely truncated/partial JSON
 * writes so they are retried safely once completed.
 */
function computeConsumedByteLength(bytes: Buffer): number {
  const lastNewline = bytes.lastIndexOf(0x0a);
  const newlineEnd = lastNewline >= 0 ? lastNewline + 1 : 0;
  if (newlineEnd < bytes.length) {
    const trailingText = bytes.subarray(newlineEnd).toString("utf-8");
    if (isValidUsageJsonLine(trailingText)) {
      return bytes.length;
    }
  }
  return newlineEnd;
}

async function verifyConsumedPrefixAsync(
  handle: FileHandle,
  offset: number,
  expectedDigest: string,
): Promise<Hash | null> {
  const hash = createHash("sha256");
  if (offset <= 0) {
    return hash.copy().digest("hex") === expectedDigest ? hash : null;
  }
  const chunkSize = Math.min(USAGE_READ_CHUNK_BYTES, offset);
  const chunk = Buffer.allocUnsafe(chunkSize);
  let position = 0;
  while (position < offset) {
    const toRead = Math.min(chunkSize, offset - position);
    const { bytesRead } = await handle.read(chunk, 0, toRead, position);
    if (bytesRead === 0) return null;
    hash.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.copy().digest("hex") === expectedDigest ? hash : null;
}

async function readUsageStateFullAsync(
  handle: FileHandle,
  path: string,
  fileStat: Stats,
  prefetched?: { buffer: Buffer; bytesRead: number },
): Promise<UsageManagementReaderState> {
  const revision = usageLogRevision(path, fileStat);
  let bytes: Buffer | null;
  if (prefetched && revision.size <= prefetched.bytesRead) {
    bytes = prefetched.buffer.subarray(0, revision.size);
  } else if (prefetched && prefetched.bytesRead > 0) {
    const rest = await readRangeAsync(
      handle,
      revision.size - prefetched.bytesRead,
      prefetched.bytesRead,
    );
    bytes =
      rest === null
        ? null
        : Buffer.concat([
            prefetched.buffer.subarray(0, prefetched.bytesRead),
            rest,
          ]);
  } else {
    bytes = await readRangeAsync(handle, revision.size, 0);
  }
  if (bytes === null) {
    throw new Error("usage log changed while it was being read");
  }
  const consumed = computeConsumedByteLength(bytes);
  const completeBytes = bytes.subarray(0, consumed);
  const entries = await parseUsageTextCooperatively(
    completeBytes.toString("utf-8"),
  );
  const rollup = new UsageRollup();
  await foldEntriesCooperatively(rollup, entries);
  usageReadCacheStats.fullReads += 1;

  return {
    watermark: {
      path: revision.path,
      dev: revision.dev,
      ino: revision.ino,
      birthtimeMs: revision.birthtimeMs,
      size: revision.size,
      mtimeMs: revision.mtimeMs,
      ctimeMs: revision.ctimeMs,
      offset: consumed,
      consumedDigest: sha256Hex(completeBytes),
    },
    revision,
    rollup,
  };
}

async function readUsageStateIncrementalAsync(
  options: IncrementalUsageReadOptions,
): Promise<UsageManagementReaderState> {
  const { handle, path, fileStat, prev, prefetched } = options;
  const revision = usageLogRevision(path, fileStat);

  if (prev && sameFileIdentity(prev.watermark, revision)) {
    if (
      revision.size === prev.watermark.size &&
      revision.mtimeMs === prev.watermark.mtimeMs &&
      revision.ctimeMs === prev.watermark.ctimeMs
    ) {
      return prev;
    }

    if (revision.size > prev.watermark.offset) {
      const prefixHash = await verifyConsumedPrefixAsync(
        handle,
        prev.watermark.offset,
        prev.watermark.consumedDigest,
      );
      if (prefixHash !== null) {
        const deltaLength = revision.size - prev.watermark.offset;
        const tailBytes = await readRangeAsync(
          handle,
          deltaLength,
          prev.watermark.offset,
        );
        if (tailBytes === null) {
          return await readUsageStateFullAsync(handle, path, fileStat);
        }
        const consumed = computeConsumedByteLength(tailBytes);
        if (consumed === 0) {
          // Incomplete trailing write without a terminating newline: preserve offset.
          return prev;
        }
        const completeSlice = tailBytes.subarray(0, consumed);
        const newEntries = await parseUsageTextCooperatively(
          completeSlice.toString("utf-8"),
        );
        await foldEntriesCooperatively(prev.rollup, newEntries);
        usageReadCacheStats.tailReads += 1;

        prefixHash.update(completeSlice);
        prev.watermark = {
          path: revision.path,
          dev: revision.dev,
          ino: revision.ino,
          birthtimeMs: revision.birthtimeMs,
          size: revision.size,
          mtimeMs: revision.mtimeMs,
          ctimeMs: revision.ctimeMs,
          offset: prev.watermark.offset + consumed,
          consumedDigest: prefixHash.digest("hex"),
        };
        prev.revision = revision;
        return prev;
      }
    }
  }

  return await readUsageStateFullAsync(handle, path, fileStat, prefetched);
}

function isAppendOnSameFile(
  prev: UsageLogRevision,
  next: UsageLogRevision,
): boolean {
  return (
    prev.path === next.path &&
    prev.dev === next.dev &&
    prev.ino === next.ino &&
    prev.birthtimeMs === next.birthtimeMs &&
    next.size > prev.size
  );
}

async function refreshUsageStateForManagement(): Promise<UsageManagementReaderState | null> {
  flushUsageLog();
  const path = usageLogPath();
  let handle: FileHandle;
  try {
    handle = await openAsync(path, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      managementReadGeneration += 1;
      managementCommittedGeneration = managementReadGeneration;
      managementReaderState = null;
      managementUsageReadInflight = null;
      return null;
    }
    throw err;
  }

  let fileStat: Stats;
  let observed: UsageLogRevision;
  let prefetched: { buffer: Buffer; bytesRead: number } | undefined;
  try {
    if (managementReaderState === null) {
      const firstBuf = Buffer.allocUnsafe(USAGE_READ_CHUNK_BYTES);
      const [st, readRes] = await Promise.all([
        handle.stat(),
        handle.read(firstBuf, 0, firstBuf.length, 0).catch(() => null),
      ]);
      fileStat = st;
      observed = usageLogRevision(path, fileStat);
      if (readRes) {
        prefetched = { buffer: firstBuf, bytesRead: readRes.bytesRead };
      }
    } else {
      fileStat = await handle.stat();
      observed = usageLogRevision(path, fileStat);
    }
  } catch (err) {
    await handle.close();
    throw err;
  }

  const key = usageLogRevisionKey(observed);

  const priorInflight = managementUsageReadInflight;
  if (priorInflight?.key === key) {
    await handle.close();
    return await priorInflight.promise;
  }

  // If a read is already in-flight on the same file and this caller observed an append,
  // wait for the in-flight read to finish so we tail-read only the remaining delta safely.
  // If the file was replaced/truncated, proceed independently without joining the stale read.
  const shouldChainAppend =
    priorInflight !== null &&
    isAppendOnSameFile(priorInflight.revision, observed);

  const generation = ++managementReadGeneration;
  const run = async (): Promise<UsageManagementReaderState | null> => {
    try {
      if (shouldChainAppend && priorInflight) {
        await priorInflight.promise.catch(() => {});
      }
      const baseState =
        priorInflight && !shouldChainAppend ? null : managementReaderState;
      const nextState = await readUsageStateIncrementalAsync({
        handle,
        path,
        fileStat,
        prev: baseState,
        prefetched,
      });
      if (generation >= managementCommittedGeneration) {
        managementReaderState = nextState;
        managementCommittedGeneration = generation;
      }
      return nextState;
    } finally {
      await handle.close();
    }
  };

  const inflight = {
    key,
    revision: observed,
    promise: run(),
  };
  managementUsageReadInflight = inflight;
  try {
    return await inflight.promise;
  } finally {
    if (managementUsageReadInflight === inflight) {
      managementUsageReadInflight = null;
    }
  }
}

/**
 * Management API summary reader: asynchronously tails newly appended bytes into
 * the in-memory `UsageRollup` and serves any `(range, surface)` query without
 * reparsing historical rows, retaining raw entries, or performing synchronous file reads.
 */
export async function readUsageSummaryForManagement(
  range: UsageRange,
  now: number,
  surface: UsageSurface = "all",
): Promise<UsageSummary> {
  const state = await refreshUsageStateForManagement();
  if (!state) {
    return new UsageRollup().summarize(range, now, surface);
  }
  return state.rollup.summarize(range, now, surface);
}

/**
 * Management API snapshot reader: full parses yield between bounded batches and
 * concurrent callers share work only when they observed the same exact file revision.
 * Parsed rows are returned to the caller and never retained in module state.
 */
export async function readUsageSnapshotForManagement(): Promise<{
  entries: PersistedUsageEntry[];
  revision: UsageLogRevision | null;
}> {
  flushUsageLog();
  const path = usageLogPath();
  let handle: FileHandle;
  try {
    handle = await openAsync(path, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { entries: [], revision: null };
    }
    throw err;
  }

  let observed: UsageLogRevision;
  try {
    const fileStat = await handle.stat();
    observed = usageLogRevision(path, fileStat);
  } catch (err) {
    await handle.close();
    throw err;
  }

  const key = usageLogRevisionKey(observed);
  if (managementSnapshotReadInflight?.key === key) {
    await handle.close();
    const shared = await managementSnapshotReadInflight.promise;
    return { entries: shared.entries.slice(), revision: shared.revision };
  }

  const run = async (): Promise<{
    entries: PersistedUsageEntry[];
    revision: UsageLogRevision;
  }> => {
    try {
      const bytes = await readRangeAsync(handle, observed.size, 0);
      if (bytes === null) {
        throw new Error("usage log changed while it was being read");
      }
      const consumed = computeConsumedByteLength(bytes);
      const entries = await parseUsageTextCooperatively(
        bytes.subarray(0, consumed).toString("utf-8"),
      );
      usageReadCacheStats.fullReads += 1;
      const revision =
        consumed === observed.size ? observed : { ...observed, size: consumed };
      return { entries, revision };
    } finally {
      await handle.close();
    }
  };

  const inflight = { key, promise: run() };
  managementSnapshotReadInflight = inflight;
  try {
    return await inflight.promise;
  } finally {
    if (managementSnapshotReadInflight === inflight) {
      managementSnapshotReadInflight = null;
    }
  }
}

export async function readUsageEntriesForManagement(): Promise<
  PersistedUsageEntry[]
> {
  return (await readUsageSnapshotForManagement()).entries;
}

export function readUsageEntries(): PersistedUsageEntry[] {
  flushUsageLog();
  const path = usageLogPath();
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf-8").split(/\r?\n/);
  const entries: PersistedUsageEntry[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as PersistedUsageEntry;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.requestId === "string"
      ) {
        entries.push(normalizeUsageEntry(parsed));
      }
    } catch {
      /* keep reading after a partially written or hand-edited line */
    }
  }
  return entries;
}

function parseUsageLines(lines: string[]): PersistedUsageEntry[] {
  const entries: PersistedUsageEntry[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as PersistedUsageEntry;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.requestId === "string"
      ) {
        entries.push(normalizeUsageEntry(parsed));
      }
    } catch {
      /* skip partial / hand-edited lines */
    }
  }
  return entries;
}

/**
 * Read only the newest `limit` usage.jsonl rows without loading the whole append-only
 * file into memory. Used by request-log hydration on `ocx start`.
 */
export function readRecentUsageEntries(limit: number): PersistedUsageEntry[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  flushUsageLog();
  const path = usageLogPath();
  if (!existsSync(path)) return [];
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return [];
    // ~4 KiB/row budget with a floor; expand once if the window yields too few lines.
    let windowBytes = Math.min(
      size,
      Math.max(64 * 1024, Math.ceil(limit) * 4 * 1024),
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const start = Math.max(0, size - windowBytes);
      const buf = Buffer.alloc(size - start);
      readSync(fd, buf, 0, buf.length, start);
      let text = buf.toString("utf-8");
      if (start > 0) {
        const nl = text.indexOf("\n");
        if (nl < 0) {
          if (start === 0) break;
          windowBytes = Math.min(size, windowBytes * 4);
          continue;
        }
        text = text.slice(nl + 1);
      }
      const lines = text.split(/\r?\n/).filter((line) => line.trim());
      // Parse ALL lines first, then take the last N valid entries. This way corrupt
      // or partial lines are filtered out during parsing and we always return the
      // most recent N valid rows (not N physical lines minus corrupt ones).
      const entries = parseUsageLines(lines);
      if (entries.length >= limit || start === 0 || windowBytes >= size)
        return entries.slice(-limit);
      windowBytes = Math.min(size, windowBytes * 4);
    }
    return [];
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Read usage.jsonl rows whose timestamp is >= `sinceMs` by scanning backwards from
 * the tail of the append-only file. Bounds startup rehydration latency on large
 * historical logs while remaining exact for the requested time window.
 */
export function readUsageEntriesSince(sinceMs: number): PersistedUsageEntry[] {
  if (!Number.isFinite(sinceMs)) return [];
  flushUsageLog();
  const path = usageLogPath();
  if (!existsSync(path)) return [];
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return [];
    let windowBytes = Math.min(size, 256 * 1024);
    for (;;) {
      const start = Math.max(0, size - windowBytes);
      const buf = Buffer.alloc(size - start);
      readSync(fd, buf, 0, buf.length, start);
      let text = buf.toString("utf-8");
      if (start > 0) {
        const nl = text.indexOf("\n");
        if (nl < 0) {
          if (windowBytes >= size) return [];
          windowBytes = Math.min(size, windowBytes * 4);
          continue;
        }
        text = text.slice(nl + 1);
      }
      const lines = text.split(/\r?\n/).filter((line) => line.trim());
      const entries = parseUsageLines(lines);
      const reachedBoundary =
        start === 0 ||
        windowBytes >= size ||
        (entries.length > 0 && entries[0]!.timestamp < sinceMs);
      if (reachedBoundary) {
        return entries.filter((entry) => entry.timestamp >= sinceMs);
      }
      windowBytes = Math.min(size, windowBytes * 4);
    }
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}
