import { readFileSync, statSync } from "node:fs";
import type { ResponsesTerminalStatus } from "../bridge";
import {
  classifyError,
  httpStatusFromTerminalError as httpStatusFromClassifiedTerminalError,
  isClientClosedMessage,
} from "../lib/errors";
import { CODEX_CONFIG_PATH, readRootTomlString } from "../codex/paths";
import {
  codexProviderAccountIdForUsage,
  fallbackCodexAccountLogLabel,
} from "../codex/account-label";
import { readCodexCatalogPath } from "../codex/catalog";
import type { OcxConfig, OcxUsage } from "../types";
import type { AdapterRequest } from "../adapters/base";
import { redactSecretString } from "../lib/redact";
import { maskClientAddress } from "../lib/client-ip";
import { sanitizeClientUserAgent } from "../lib/client-user-agent";
import {
  appendTraceResponse,
  finalizeTrace,
  type TraceCapture,
} from "../trace/capture";
import type { UsageTraceMeta } from "../trace/types";
import { providerAccountLabel, baseProviderLabel } from "../providers/label";
import { getAccountSet } from "../oauth/store";
import {
  bindRequestProviderAccount,
  releaseRequestProviderAccount,
  type RequestAccountBinding,
} from "../providers/account-runtime-state";
import {
  appendUsageEntry,
  isKnownUsageSurface,
  readRecentUsageEntries,
  usageForFinalLog,
  usageStatusForFinalLog,
  usageTotalTokens,
  type AttemptRecoveryKind,
  type PersistedUsageAttempt,
  type PersistedUsageEntry,
  type UsageStatus,
} from "../usage/log";
import {
  elapsedUsageDurationMs,
  sanitizeUsageDurationMs,
} from "../usage/duration";
import {
  appendUsageDebug,
  isUsageDebugEnabled,
  truncateForDebug,
  USAGE_DEBUG_BODY_SAMPLE_BYTES,
  type UsageDebugBodyKind,
} from "../usage/debug";
import { getConfigPath, loadConfig } from "../config";
import {
  getBudgetTracker,
  hasBudgetTracker,
  type BudgetConfig,
} from "../usage/budgets";
import { matchesLogConversationId } from "./request-log-conversation";
import { captureRequestTelemetry } from "../telemetry/posthog-server";
import type { PromptCacheRequestObservation } from "../prompt-cache/observability";

export interface RequestLogContext {
  model: string;
  provider: string;
  /**
   * The `config.providers` key this request actually routed to. `provider` is a *display*
   * label that can carry a Codex account suffix (`chatgpt-work`), which collides with a real
   * provider of that name — so cap-cooldown attribution must use this, never `provider`.
   */
  providerConfigKey?: string;
  /** Whether the client requested a streamed generation. */
  stream?: boolean;
  /** TTFT: ms from request start to the first non-empty model output delta (WP4, devlog 040). */
  firstOutputMs?: number;
  /** Best-effort chat/session correlation for Logs grouping (#330). Opaque; omit when unknown. */
  conversationId?: string;
  surface?: "claude" | "claude-desktop" | "codex" | "grok";
  /** Inbound client attribution: masked socket peer prefix and User-Agent, captured at the fetch boundary. */
  clientAddress?: string;
  clientUserAgent?: string;
  requestedModel?: string;
  /** Internal structural combo identity; omitted from RequestLogEntry/JSONL. */
  comboId?: string;
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number;
  requestedServiceTier?: string;
  requestedSpeedLabel?: string;
  configuredServiceTier?: string;
  configuredSpeedLabel?: string;
  modelSupportsServiceTier?: boolean;
  responseServiceTier?: string;
  resolvedModel?: string;
  usage?: OcxUsage;
  usageLogInputTokens?: number;
  attempts?: PersistedUsageAttempt[];
  /** Internal mutable final attempt; omitted from RequestLogEntry/JSONL. */
  activeAttempt?: PersistedUsageAttempt;
  /** Internal wall-clock origin for the committed final attempt; never persisted. */
  activeAttemptStartedAt?: number;
  usageDebugBodyKind?: UsageDebugBodyKind;
  usageDebugBodySample?: string;
  usageDebugContentType?: string;
  /** Route adapter type ("cursor"/"kiro"/"anthropic"/…): drives estimated-usage detection
   *  independent of the user-chosen provider NAME (devlog 130 B2). */
  providerAdapter?: string;
  /** Structural prompt-cache metadata captured from the exact outbound adapter body. */
  promptCache?: PromptCacheRequestObservation;
  /**
   * Stable store id for the OAuth account or key-pool entry that served this request.
   * Distinct from the display `account` label persisted on the usage row.
   */
  providerAccountId?: string;
  providerAccountKind?: RequestAccountBinding["providerAccountKind"];
  providerAccountProvider?: string;
  /** Set when the bridge reported raw adapter usage via onUsage: the bridged wire now always
   *  carries synthetic zero-default token-detail objects (strict-client normalization, see
   *  responsesUsage in src/bridge.ts), so SSE/JSON re-parsing must not overwrite the raw
   *  provenance — a synthetic cached_tokens:0 is NOT a measured cache read. */
  usageFromBridge?: boolean;
  /** Secret-redacted upstream error reason (e.g. the granular Cursor "rate limit exceeded…"
   * message) extracted from a `response.failed` SSE payload or non-streaming error body, so the
   * request log / GUI shows the actual upstream failure rather than only the HTTP-mapped code. */
  upstreamError?: string;
  /** HTTP status derived from a terminal `response.failed` SSE payload (429/401/503/etc.). */
  terminalHttpStatus?: number;
  /** Structured reason from `response.incomplete`; internal-only input to log classification. */
  terminalIncompleteReason?: string;
  affinity?: "reused" | "new_bind" | "rebound" | "cleared";
  transportPhase?: "pre_headers" | "mid_stream" | "terminal_sse";
  terminalSource?: "upstream" | "synthetic";
  /** Internal per-request trace capture (src/trace); never persisted or serialized. */
  trace?: TraceCapture;
}

export interface RequestLogEntry {
  requestId: string;
  timestamp: number;
  model: string;
  provider: string;
  /** Adapter that produced the final upstream wire request. */
  adapter?: string;
  /** Structural prompt-cache metadata captured from the exact outbound adapter body. */
  promptCache?: PromptCacheRequestObservation;
  /** Whether the client requested a streamed generation. */
  stream?: boolean;
  /** TTFT: ms from request start to the first non-empty model output delta; unset for non-streaming/tool-only. */
  firstOutputMs?: number;
  surface?: "claude" | "claude-desktop" | "codex" | "grok";
  /** Inbound client attribution: socket peer address and User-Agent at the fetch boundary. */
  clientAddress?: string;
  clientUserAgent?: string;
  /** Best-effort chat/session correlation for Logs grouping (#330). */
  conversationId?: string;
  requestedModel?: string;
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number;
  requestedServiceTier?: string;
  requestedSpeedLabel?: string;
  configuredServiceTier?: string;
  configuredSpeedLabel?: string;
  modelSupportsServiceTier?: boolean;
  responseServiceTier?: string;
  resolvedModel?: string;
  status: number;
  durationMs: number;
  errorCode?: string;
  terminalStatus?: ResponsesTerminalStatus;
  closeReason?:
    | "terminal"
    | "client_cancel"
    | "non_stream"
    | "body_stall"
    | "body_overflow";
  /** Secret-redacted upstream error reason, surfaced in /api/logs and the GUI detail modal. */
  upstreamError?: string;
  /** Pseudonymized account label when the provider display name carries a pool suffix. */
  account?: string;
  /** Stable store id for the account or key that served this request. */
  providerAccountId?: string;
  usageStatus: UsageStatus;
  usage?: OcxUsage;
  totalTokens?: number;
  attempts?: PersistedUsageAttempt[];
  /** Codex pool affinity decision for this request (diagnostics for #186). */
  affinity?: "reused" | "new_bind" | "rebound" | "cleared";
  /** Where the upstream terminal/failure was observed. */
  transportPhase?: "pre_headers" | "mid_stream" | "terminal_sse";
  /** Whether the terminal came from a real upstream SSE event or a proxy synthetic tail. */
  terminalSource?: "upstream" | "synthetic";
  /** Key into trace.sqlite when this request's bodies were stored. */
  traceId?: string;
  /** Payload-free trace summary (sizes, counts, hashes). */
  trace?: UsageTraceMeta;
}

/** Minimal structural view of Bun's `Server.requestIP`; keeps this module runtime-typed. */
interface ClientIpSampler {
  requestIP(req: Request): { address: string } | null;
}

/**
 * Capture inbound client identity for the request log: the peer socket address truncated
 * to its /24 (IPv4) or /48 (IPv6) prefix — Logs and usage.jsonl display the client, never
 * its exact host — and a restricted product/version User-Agent. Best-effort — synthetic or
 * rebuilt requests expose no socket and requestIP may throw on non-server Request objects;
 * both degrade to an absent field rather than failing the request.
 */
export function captureClientAttribution(
  req: Request | Headers,
  server?: Pick<ClientIpSampler, "requestIP"> | null,
): Pick<RequestLogContext, "clientAddress" | "clientUserAgent"> {
  let clientAddress: string | undefined;
  if (server && req instanceof Request) {
    try {
      clientAddress = maskClientAddress(server.requestIP(req)?.address);
    } catch {
      /* rebuilt requests expose no peer address */
    }
  }
  let clientUserAgent: string | undefined;
  try {
    const headers = req instanceof Request ? req.headers : req;
    clientUserAgent = sanitizeClientUserAgent(headers.get("user-agent"));
  } catch {
    /* unavailable or malformed headers never interrupt a request */
  }
  return {
    ...(clientAddress ? { clientAddress } : {}),
    ...(clientUserAgent ? { clientUserAgent } : {}),
  };
}

const requestLog: RequestLogEntry[] = [];
const MAX_LOG_SIZE = 200;
let requestLogSeq = 0;
/** True after hydrateRequestLogsFromDisk ran once in this process. */
let requestLogsHydratedFromDisk = false;

const UNKNOWN_LOG_LABEL = "unknown";

function resolveUsageProviderAccountId(
  logCtx: Pick<RequestLogContext, "providerAccountId" | "attempts">,
  provider: string,
): string | undefined {
  if (
    typeof logCtx.providerAccountId === "string" &&
    logCtx.providerAccountId.trim()
  ) {
    return logCtx.providerAccountId.trim();
  }
  const attemptId = [...(logCtx.attempts ?? [])]
    .reverse()
    .find((attempt) => attempt.providerAccountId)?.providerAccountId;
  if (typeof attemptId === "string" && attemptId.trim())
    return attemptId.trim();
  const base = baseProviderLabel(provider);
  if (
    base === "anthropic" ||
    base === "cursor" ||
    base === "google-antigravity"
  ) {
    return getAccountSet(base)?.activeAccountId;
  }
  return undefined;
}

export function bindLogProviderAccount(
  logCtx: RequestLogContext,
  kind: NonNullable<RequestAccountBinding["providerAccountKind"]>,
  provider: string,
  accountId: string,
): void {
  bindRequestProviderAccount(logCtx, kind, provider, accountId);
  if (logCtx.activeAttempt && accountId)
    logCtx.activeAttempt.providerAccountId = accountId;
}

/** Bind usage attribution from the pre-request candidate pick. OAuth wins over key-pool. */
export function bindLogFromSelectCandidate(
  logCtx: RequestLogContext,
  pick: {
    oauthPool?: { pool: string; accountId: string };
    keyPool?: { provider: string; accountId: string };
    authCtx?: { accountId: string | null };
  },
  options?: { config?: OcxConfig },
): void {
  if (pick.oauthPool?.accountId) {
    bindLogProviderAccount(
      logCtx,
      "oauth",
      pick.oauthPool.pool,
      pick.oauthPool.accountId,
    );
    return;
  }
  if (pick.authCtx?.accountId) {
    const accountId = options?.config
      ? codexProviderAccountIdForUsage(pick.authCtx.accountId, options.config)
      : fallbackCodexAccountLogLabel(pick.authCtx.accountId);
    bindLogProviderAccount(logCtx, "oauth", "codex", accountId);
    return;
  }
  if (pick.keyPool?.accountId) {
    bindLogProviderAccount(
      logCtx,
      "key-pool",
      pick.keyPool.provider,
      pick.keyPool.accountId,
    );
  }
}

/**
 * Resolves the model label recorded for a request log entry.
 *
 * @param logCtx - Request metadata containing requested, resolved, and recorded model labels
 * @returns The recorded model, requested model, resolved model, or existing fallback label
 */
export function resolveRequestLogModel(logCtx: RequestLogContext): string {
  if (logCtx.model && logCtx.model !== UNKNOWN_LOG_LABEL) return logCtx.model;
  if (typeof logCtx.requestedModel === "string" && logCtx.requestedModel.trim())
    return logCtx.requestedModel.trim();
  if (typeof logCtx.resolvedModel === "string" && logCtx.resolvedModel.trim())
    return logCtx.resolvedModel.trim();
  return logCtx.model;
}

/** Prefer the routed config key or attempt provider over the pre-route placeholder. */
export function resolveRequestLogProvider(logCtx: RequestLogContext): string {
  if (logCtx.provider && logCtx.provider !== UNKNOWN_LOG_LABEL)
    return logCtx.provider;
  if (
    typeof logCtx.providerConfigKey === "string" &&
    logCtx.providerConfigKey.trim()
  ) {
    return logCtx.providerConfigKey.trim();
  }
  const attemptProvider = logCtx.attempts?.at(-1)?.provider;
  if (typeof attemptProvider === "string" && attemptProvider.trim())
    return attemptProvider.trim();
  return logCtx.provider;
}

/**
 * Converts a terminal status label to a recognized Responses terminal status.
 *
 * @param value - The terminal status label to validate
 * @returns The recognized terminal status, or `undefined` for unsupported values
 */
function asTerminalStatus(
  value: string | undefined,
): ResponsesTerminalStatus | undefined {
  if (value === "completed" || value === "failed" || value === "incomplete")
    return value;
  return undefined;
}

function asCloseReason(
  value: string | undefined,
): RequestLogEntry["closeReason"] | undefined {
  switch (value) {
    case "terminal":
    case "client_cancel":
    case "non_stream":
    case "body_stall":
    case "body_overflow":
      return value;
    default:
      return undefined;
  }
}

/**
 * Converts a persisted usage record into an in-memory request log entry.
 *
 * @param entry - The persisted usage record to convert
 * @returns The request log entry reconstructed from `entry`
 */
export function requestLogEntryFromPersistedUsage(
  entry: PersistedUsageEntry,
): RequestLogEntry {
  const terminalStatus = asTerminalStatus(entry.terminalStatus);
  const closeReason = asCloseReason(entry.closeReason);
  const maskedClientAddress = maskClientAddress(entry.clientAddress);
  return {
    requestId: entry.requestId,
    timestamp: entry.timestamp,
    model: entry.model,
    provider: entry.provider,
    ...(entry.adapter ? { adapter: entry.adapter } : {}),
    ...(entry.promptCache ? { promptCache: { ...entry.promptCache } } : {}),
    ...(entry.firstOutputMs !== undefined
      ? { firstOutputMs: entry.firstOutputMs }
      : {}),
    ...(isKnownUsageSurface(entry.surface) ? { surface: entry.surface } : {}),
    ...(maskedClientAddress ? { clientAddress: maskedClientAddress } : {}),
    ...(sanitizeClientUserAgent(entry.clientUserAgent)
      ? { clientUserAgent: sanitizeClientUserAgent(entry.clientUserAgent) }
      : {}),
    ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
    ...(entry.account ? { account: entry.account } : {}),
    ...(entry.providerAccountId
      ? { providerAccountId: entry.providerAccountId }
      : {}),
    ...(entry.requestedModel ? { requestedModel: entry.requestedModel } : {}),
    ...(entry.requestedEffort
      ? { requestedEffort: entry.requestedEffort }
      : {}),
    ...(entry.effectiveEffort
      ? { effectiveEffort: entry.effectiveEffort }
      : {}),
    ...(entry.reasoningWireField
      ? { reasoningWireField: entry.reasoningWireField }
      : {}),
    ...(entry.reasoningWireValue !== undefined
      ? { reasoningWireValue: entry.reasoningWireValue }
      : {}),
    ...(entry.requestedServiceTier
      ? { requestedServiceTier: entry.requestedServiceTier }
      : {}),
    ...(entry.requestedSpeedLabel
      ? { requestedSpeedLabel: entry.requestedSpeedLabel }
      : {}),
    ...(entry.configuredServiceTier
      ? { configuredServiceTier: entry.configuredServiceTier }
      : {}),
    ...(entry.configuredSpeedLabel
      ? { configuredSpeedLabel: entry.configuredSpeedLabel }
      : {}),
    ...(entry.modelSupportsServiceTier !== undefined
      ? { modelSupportsServiceTier: entry.modelSupportsServiceTier }
      : {}),
    ...(entry.responseServiceTier
      ? { responseServiceTier: entry.responseServiceTier }
      : {}),
    ...(entry.resolvedModel ? { resolvedModel: entry.resolvedModel } : {}),
    ...(entry.stream !== undefined ? { stream: entry.stream } : {}),
    status: entry.status,
    durationMs: entry.durationMs,
    ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
    ...(terminalStatus ? { terminalStatus } : {}),
    ...(closeReason ? { closeReason } : {}),
    ...(entry.upstreamError ? { upstreamError: entry.upstreamError } : {}),
    usageStatus: entry.usageStatus,
    ...(entry.usage ? { usage: entry.usage } : {}),
    ...(entry.totalTokens !== undefined
      ? { totalTokens: entry.totalTokens }
      : {}),
    ...(entry.attempts?.length ? { attempts: entry.attempts } : {}),
    ...(entry.traceId ? { traceId: entry.traceId } : {}),
    ...(entry.trace ? { trace: entry.trace } : {}),
  };
}

/**
 * Seed the in-memory Logs ring buffer from usage.jsonl so GUI /api/logs survives
 * `ocx stop` / `ocx start` (process restart). Idempotent per process; no-ops when
 * the buffer already has live entries. Read failures are non-fatal (same as /api/usage).
 */
export function hydrateRequestLogsFromDisk(
  reader: () => PersistedUsageEntry[] = () =>
    readRecentUsageEntries(MAX_LOG_SIZE),
): number {
  if (requestLogsHydratedFromDisk) return 0;
  if (requestLog.length > 0) {
    requestLogsHydratedFromDisk = true;
    return 0;
  }
  try {
    const persisted = reader();
    requestLogsHydratedFromDisk = true;
    if (persisted.length === 0) return 0;
    const slice =
      persisted.length > MAX_LOG_SIZE
        ? persisted.slice(persisted.length - MAX_LOG_SIZE)
        : persisted;
    for (const entry of slice)
      requestLog.push(requestLogEntryFromPersistedUsage(entry));
    return slice.length;
  } catch (err) {
    requestLogsHydratedFromDisk = true;
    console.warn(
      `[request-log] failed to hydrate from usage.jsonl: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 0;
  }
}

/**
 * Records a request log entry in memory and persists its usage data.
 *
 * Persistence failures are ignored so request logging does not interrupt the request.
 *
 * @param entry - The request log entry to record
 */
export function addRequestLog(entry: RequestLogEntry) {
  // Protect ring-buffer/API callers even when an entry bypasses the fetch boundary.
  const safeUserAgent = sanitizeClientUserAgent(entry.clientUserAgent);
  entry = { ...entry, clientUserAgent: safeUserAgent };
  if (!safeUserAgent) delete entry.clientUserAgent;
  requestLog.push(entry);
  if (requestLog.length > MAX_LOG_SIZE) requestLog.shift();
  captureRequestTelemetry({
    requestId: entry.requestId,
    provider: baseProviderLabel(entry.provider),
    model: entry.model,
    ...(entry.resolvedModel ? { resolvedModel: entry.resolvedModel } : {}),
    ...(entry.surface ? { surface: entry.surface } : {}),
    ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
    status: entry.status,
    durationMs: entry.durationMs,
    ...(entry.stream !== undefined ? { stream: entry.stream } : {}),
    ...(entry.firstOutputMs !== undefined
      ? { firstOutputMs: entry.firstOutputMs }
      : {}),
    ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
    usageStatus: entry.usageStatus,
    ...(entry.usage ? { usage: entry.usage } : {}),
    ...(entry.attempts?.length
      ? {
          attempts: entry.attempts.map((attempt) => ({
            ordinal: attempt.ordinal,
            provider: baseProviderLabel(attempt.provider),
            model: attempt.model,
            usageStatus: attempt.usageStatus,
            ...(attempt.usage ? { usage: attempt.usage } : {}),
          })),
        }
      : {}),
    ...(entry.requestedServiceTier
      ? { requestedServiceTier: entry.requestedServiceTier }
      : {}),
    ...(entry.configuredServiceTier
      ? { configuredServiceTier: entry.configuredServiceTier }
      : {}),
    ...(entry.responseServiceTier
      ? { responseServiceTier: entry.responseServiceTier }
      : {}),
  });
  try {
    // Failure diagnostics survive the 200-entry ring buffer by riding the persisted
    // usage entry (devlog/_plan/260716_claudecode_hardening/030). Success rows stay
    // in their existing shape; the >=400 gate deliberately includes 499 client-cancels.
    const failureDiagnostics =
      entry.status >= 400 ||
      (entry.terminalStatus && entry.terminalStatus !== "completed")
        ? {
            ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
            ...(entry.terminalStatus
              ? { terminalStatus: entry.terminalStatus }
              : {}),
            ...(entry.closeReason ? { closeReason: entry.closeReason } : {}),
            ...(entry.upstreamError
              ? { upstreamError: entry.upstreamError }
              : {}),
          }
        : {};
    const account = providerAccountLabel(entry.provider);
    const maskedClientAddress = maskClientAddress(entry.clientAddress);
    appendUsageEntry({
      requestId: entry.requestId,
      timestamp: entry.timestamp,
      provider: entry.provider,
      model: entry.model,
      ...(entry.adapter ? { adapter: entry.adapter } : {}),
      ...(entry.promptCache ? { promptCache: { ...entry.promptCache } } : {}),
      ...(isKnownUsageSurface(entry.surface) ? { surface: entry.surface } : {}),
      ...(maskedClientAddress ? { clientAddress: maskedClientAddress } : {}),
      ...(sanitizeClientUserAgent(entry.clientUserAgent)
        ? { clientUserAgent: sanitizeClientUserAgent(entry.clientUserAgent) }
        : {}),
      ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
      ...(account ? { account } : {}),
      ...(entry.providerAccountId
        ? { providerAccountId: entry.providerAccountId }
        : {}),
      ...(entry.resolvedModel ? { resolvedModel: entry.resolvedModel } : {}),
      ...(entry.requestedModel ? { requestedModel: entry.requestedModel } : {}),
      ...(entry.requestedEffort
        ? { requestedEffort: entry.requestedEffort }
        : {}),
      ...(entry.effectiveEffort
        ? { effectiveEffort: entry.effectiveEffort }
        : {}),
      ...(entry.reasoningWireField
        ? { reasoningWireField: entry.reasoningWireField }
        : {}),
      ...(entry.reasoningWireValue !== undefined
        ? { reasoningWireValue: entry.reasoningWireValue }
        : {}),
      ...(entry.requestedServiceTier
        ? { requestedServiceTier: entry.requestedServiceTier }
        : {}),
      ...(entry.requestedSpeedLabel
        ? { requestedSpeedLabel: entry.requestedSpeedLabel }
        : {}),
      ...(entry.configuredServiceTier
        ? { configuredServiceTier: entry.configuredServiceTier }
        : {}),
      ...(entry.configuredSpeedLabel
        ? { configuredSpeedLabel: entry.configuredSpeedLabel }
        : {}),
      ...(entry.modelSupportsServiceTier !== undefined
        ? { modelSupportsServiceTier: entry.modelSupportsServiceTier }
        : {}),
      ...(entry.responseServiceTier
        ? { responseServiceTier: entry.responseServiceTier }
        : {}),
      ...(entry.stream !== undefined ? { stream: entry.stream } : {}),
      status: entry.status,
      durationMs: entry.durationMs,
      ...(entry.firstOutputMs !== undefined
        ? { firstOutputMs: entry.firstOutputMs }
        : {}),
      usageStatus: entry.usageStatus,
      ...(entry.usage ? { usage: entry.usage } : {}),
      ...(entry.totalTokens !== undefined
        ? { totalTokens: entry.totalTokens }
        : {}),
      ...(entry.attempts?.length ? { attempts: entry.attempts } : {}),
      ...failureDiagnostics,
      ...(entry.traceId ? { traceId: entry.traceId } : {}),
      ...(entry.trace ? { trace: entry.trace } : {}),
    });
    if (entry.usage) {
      const budgets = readCachedBudgetConfig();
      if (budgets !== undefined || hasBudgetTracker()) {
        getBudgetTracker(budgets).recordUsage(
          entry.provider,
          entry.model,
          entry.usage,
        );
      }
    }
  } catch {
    /* request logging must never fail a user request */
  }
}

export function nextRequestLogId(timestamp = Date.now()): string {
  requestLogSeq = (requestLogSeq % 1_000_000) + 1;
  return `ocx-${timestamp.toString(36)}-${requestLogSeq.toString(36)}`;
}

/**
 * One-shot TTFT recorder (WP4). Records the first non-empty model output moment
 * relative to the request start, and — when a combo attempt is in flight —
 * relative to that attempt's start as well. Later calls are no-ops, so both the
 * bridge callback and the deferred SSE tap may fire without double-recording.
 */
export function recordFirstOutput(
  logCtx: RequestLogContext,
  requestStartedAt: number,
  now = Date.now(),
): void {
  if (!Number.isFinite(requestStartedAt) || !Number.isFinite(now)) return;
  const requestElapsed = Math.max(0, now - requestStartedAt);
  if (logCtx.firstOutputMs === undefined) logCtx.firstOutputMs = requestElapsed;
  if (
    logCtx.activeAttempt &&
    logCtx.activeAttempt.firstOutputMs === undefined
  ) {
    const attemptStartedAt = logCtx.activeAttemptStartedAt ?? requestStartedAt;
    logCtx.activeAttempt.firstOutputMs = Math.max(0, now - attemptStartedAt);
  }
}

/** Snapshot target-specific requested effort even for runTurn adapters with no AdapterRequest. */
export function recordAttemptRequestedEffort(logCtx: RequestLogContext): void {
  const attempt = logCtx.activeAttempt;
  if (!attempt) return;
  delete attempt.requestedEffort;
  try {
    if (typeof logCtx.requestedEffort === "string" && logCtx.requestedEffort) {
      attempt.requestedEffort = redactSecretString(
        logCtx.requestedEffort,
      ).slice(0, 64);
    }
  } catch {
    // Request logging is best-effort and must not affect request delivery.
  }
}

/** Copy the adapter's exact outbound reasoning parameter into the durable request log. */
function recordAdapterReasoning(
  logCtx: RequestLogContext,
  request: AdapterRequest,
): void {
  delete logCtx.effectiveEffort;
  delete logCtx.reasoningWireField;
  delete logCtx.reasoningWireValue;
  const attempt = logCtx.activeAttempt;
  if (attempt) {
    delete attempt.effectiveEffort;
    delete attempt.reasoningWireField;
    delete attempt.reasoningWireValue;
  }
  recordAttemptRequestedEffort(logCtx);

  // Diagnostics must never make an otherwise valid upstream request fail. Config files
  // written by older versions (or edited by hand) can contain values that violate the
  // current TypeScript shape, so validate the runtime object before redacting strings.
  try {
    const raw: unknown = request.reasoningLog;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const reasoning = raw as Record<string, unknown>;
    if (
      typeof reasoning.effectiveEffort !== "string" ||
      !reasoning.effectiveEffort ||
      (reasoning.wireField !== "reasoning_effort" &&
        reasoning.wireField !== "thinking_budget" &&
        reasoning.wireField !== "thinking.type") ||
      (!(typeof reasoning.wireValue === "string" && reasoning.wireValue) &&
        !(
          typeof reasoning.wireValue === "number" &&
          Number.isFinite(reasoning.wireValue) &&
          reasoning.wireValue >= 0
        ))
    ) {
      return;
    }

    const effectiveEffort = redactSecretString(reasoning.effectiveEffort).slice(
      0,
      64,
    );
    const wireValue =
      typeof reasoning.wireValue === "string"
        ? redactSecretString(reasoning.wireValue).slice(0, 64)
        : reasoning.wireValue;
    logCtx.effectiveEffort = effectiveEffort;
    logCtx.reasoningWireField = reasoning.wireField;
    logCtx.reasoningWireValue = wireValue;
    if (attempt) {
      attempt.effectiveEffort = effectiveEffort;
      attempt.reasoningWireField = reasoning.wireField;
      attempt.reasoningWireValue = wireValue;
    }
  } catch {
    // Request logging is best-effort and must not affect request delivery.
  }
}

/** Record all adapter-derived request diagnostics at one lifecycle seam. */
export function recordAdapterRequestMetadata(
  logCtx: RequestLogContext,
  request: AdapterRequest,
): void {
  recordAdapterReasoning(logCtx, request);
  delete logCtx.promptCache;
  if (request.promptCacheLog) {
    logCtx.promptCache = { ...request.promptCacheLog };
  }
}

export function requestLogErrorCode(
  status: number,
  upstreamError?: string,
): string | undefined {
  if (status >= 200 && status < 400) return undefined;
  // Defense in depth: mid-stream web-search aborts used to land as 502 with this message.
  if (
    status === 499 ||
    (upstreamError?.trim() &&
      classifyError(status, "upstream_error", upstreamError).code ===
        "client_closed_request")
  ) {
    return "client_closed_request";
  }
  if (status === 400 || status === 409) return "invalid_request_error";
  if (status === 401) return "invalid_api_key";
  if (status === 403) {
    // Prefer message-aware codes (e.g. Ollama Cloud subscription gates) over a blunt
    // invalid_api_key — 403 usually means authenticated but not allowed.
    if (upstreamError?.trim()) {
      const code = classifyError(403, "upstream_error", upstreamError).code;
      if (code) return code;
    }
    return "permission_denied";
  }
  if (status === 429) return "rate_limit_exceeded";
  if (status === 503) return "server_is_overloaded";
  if (status >= 500) return "upstream_server_error";
  return `http_${status}`;
}

export function requestLogSpeedLabel(
  serviceTier: string | undefined,
): string | undefined {
  const normalized = serviceTier?.trim().toLowerCase();
  if (normalized === "priority" || normalized === "fast") return "fast";
  return undefined;
}

const SERVICE_TIER_CACHE_TTL_MS = 1_000;

interface ServiceTierFileCache<T> {
  path: string;
  checkedAt: number;
  revision?: string;
  value?: T;
}

let configuredServiceTierCache: ServiceTierFileCache<string> | undefined;
let catalogServiceTierCache:
  ServiceTierFileCache<Map<string, Set<string>>> | undefined;
let catalogServiceTierHome: string | undefined;
let budgetConfigCache:
  | { path: string; revision: string; budgets: BudgetConfig | undefined }
  | undefined;

function readCachedBudgetConfig(): BudgetConfig | undefined {
  const configPath = getConfigPath();
  let revision: string;
  try {
    const { mtimeMs, size, ctimeMs, dev, ino } = statSync(configPath);
    revision = `${mtimeMs}:${size}:${ctimeMs}:${dev}:${ino}`;
  } catch {
    budgetConfigCache = undefined;
    return undefined;
  }
  if (
    budgetConfigCache &&
    budgetConfigCache.path === configPath &&
    budgetConfigCache.revision === revision
  ) {
    return budgetConfigCache.budgets;
  }
  const previousHadBudgets =
    budgetConfigCache?.path === configPath &&
    budgetConfigCache.budgets !== undefined;
  const budgets = loadConfig().budgets;
  budgetConfigCache = { path: configPath, revision, budgets };
  return budgets ?? (previousHadBudgets ? {} : undefined);
}

function serviceTierCacheIsFresh(
  cache: ServiceTierFileCache<unknown> | undefined,
  now: number,
): boolean {
  return (
    !!cache &&
    now >= cache.checkedAt &&
    now - cache.checkedAt < SERVICE_TIER_CACHE_TTL_MS
  );
}

function readServiceTierFile<T>(
  cache: ServiceTierFileCache<T> | undefined,
  path: string,
  now: number,
  parse: (raw: string) => T | undefined,
): ServiceTierFileCache<T> {
  if (cache?.path === path && serviceTierCacheIsFresh(cache, now)) return cache;
  const next: ServiceTierFileCache<T> = { path, checkedAt: now };
  try {
    const { mtimeMs, size, ctimeMs, dev, ino } = statSync(path);
    next.revision = `${mtimeMs}:${size}:${ctimeMs}:${dev}:${ino}`;
    next.value =
      cache?.path === path && cache.revision === next.revision
        ? cache.value
        : parse(readFileSync(path, "utf-8"));
  } catch {
    // Retry failures after the TTL, including files repaired without changing their metadata.
    delete next.revision;
  }
  return next;
}

export function readConfiguredCodexServiceTier(): string | undefined {
  configuredServiceTierCache = readServiceTierFile(
    configuredServiceTierCache,
    CODEX_CONFIG_PATH,
    Date.now(),
    (raw) => readRootTomlString(raw, "service_tier") ?? undefined,
  );
  return configuredServiceTierCache.value;
}

function indexCatalogServiceTiers(raw: string): Map<string, Set<string>> {
  const catalog = JSON.parse(raw) as { models?: unknown };
  const models = Array.isArray(catalog.models) ? catalog.models : [];
  const index = new Map<string, Set<string>>();
  for (const model of models) {
    if (!model || typeof model !== "object") continue;
    const { slug, id, service_tiers } = model as {
      slug?: unknown;
      id?: unknown;
      service_tiers?: unknown;
    };
    const tiers = new Set<string>();
    if (Array.isArray(service_tiers)) {
      for (const tier of service_tiers) {
        if (tier && typeof tier === "object" && typeof tier.id === "string")
          tiers.add(tier.id);
      }
    }
    // Preserve Array.find's first-match behavior across both slug and id collisions.
    for (const key of [slug, id]) {
      if (typeof key === "string" && !index.has(key)) index.set(key, tiers);
    }
  }
  return index;
}

export function catalogModelSupportsServiceTier(
  modelId: string,
  serviceTier: string | undefined,
): boolean | undefined {
  if (!serviceTier) return undefined;
  const requestTier =
    serviceTier.trim().toLowerCase() === "fast"
      ? "priority"
      : serviceTier.trim();
  try {
    const now = Date.now();
    const home = process.env.CODEX_HOME;
    // Catalog sync has no in-process write notification. Bound path resolution and stat calls too.
    if (
      home !== catalogServiceTierHome ||
      !serviceTierCacheIsFresh(catalogServiceTierCache, now)
    ) {
      catalogServiceTierCache = readServiceTierFile(
        home === catalogServiceTierHome ? catalogServiceTierCache : undefined,
        readCodexCatalogPath(),
        now,
        indexCatalogServiceTiers,
      );
      catalogServiceTierHome = home;
    }
    return catalogServiceTierCache?.value?.get(modelId)?.has(requestTier);
  } catch {
    catalogServiceTierCache = undefined;
    return undefined;
  }
}

export function applyResponseLogMetadata(
  logCtx: RequestLogContext,
  payload: unknown,
): void {
  if (!payload || typeof payload !== "object") return;
  const source =
    "response" in payload &&
    typeof (payload as { response?: unknown }).response === "object"
      ? (payload as { response?: unknown }).response
      : payload;
  if (!source || typeof source !== "object") return;
  const model = (source as { model?: unknown }).model;
  if (typeof model === "string" && model.trim()) logCtx.resolvedModel = model;
  const serviceTier = (source as { service_tier?: unknown }).service_tier;
  if (typeof serviceTier === "string" && serviceTier.trim())
    logCtx.responseServiceTier = serviceTier;
  const usage = usageFromResponsesPayload(
    (source as { usage?: unknown }).usage,
  );
  if (usage && !logCtx.usageFromBridge) {
    logCtx.usage = usage;
    if (logCtx.activeAttempt) logCtx.activeAttempt.usage = usage;
  }
}

export function usageFromResponsesPayload(
  usage: unknown,
): OcxUsage | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const raw = usage as {
    input_tokens?: unknown;
    output_tokens?: unknown;
    input_tokens_details?: {
      cached_tokens?: unknown;
      cache_write_tokens?: unknown;
    };
    output_tokens_details?: { reasoning_tokens?: unknown };
    total_tokens?: unknown;
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: {
      cached_tokens?: unknown;
      cache_write_tokens?: unknown;
    };
    completion_tokens_details?: { reasoning_tokens?: unknown };
  };
  if (
    typeof raw.input_tokens === "number" &&
    typeof raw.output_tokens === "number"
  ) {
    return {
      inputTokens: raw.input_tokens,
      outputTokens: raw.output_tokens,
      ...(typeof raw.total_tokens === "number"
        ? { totalTokens: raw.total_tokens }
        : {}),
      ...(typeof raw.input_tokens_details?.cached_tokens === "number"
        ? {
            cachedInputTokens: raw.input_tokens_details.cached_tokens,
            cacheReadInputTokens: raw.input_tokens_details.cached_tokens,
          }
        : {}),
      ...(typeof raw.input_tokens_details?.cache_write_tokens === "number"
        ? {
            cacheCreationInputTokens:
              raw.input_tokens_details.cache_write_tokens,
          }
        : {}),
      ...(typeof raw.output_tokens_details?.reasoning_tokens === "number"
        ? { reasoningOutputTokens: raw.output_tokens_details.reasoning_tokens }
        : {}),
    };
  }
  if (
    typeof raw.prompt_tokens === "number" &&
    typeof raw.completion_tokens === "number"
  ) {
    return {
      inputTokens: raw.prompt_tokens,
      outputTokens: raw.completion_tokens,
      ...(typeof raw.total_tokens === "number"
        ? { totalTokens: raw.total_tokens }
        : {}),
      ...(typeof raw.prompt_tokens_details?.cached_tokens === "number"
        ? {
            cachedInputTokens: raw.prompt_tokens_details.cached_tokens,
            cacheReadInputTokens: raw.prompt_tokens_details.cached_tokens,
          }
        : {}),
      ...(typeof raw.prompt_tokens_details?.cache_write_tokens === "number"
        ? {
            cacheCreationInputTokens:
              raw.prompt_tokens_details.cache_write_tokens,
          }
        : {}),
      ...(typeof raw.completion_tokens_details?.reasoning_tokens === "number"
        ? {
            reasoningOutputTokens:
              raw.completion_tokens_details.reasoning_tokens,
          }
        : {}),
    };
  }
  return undefined;
}

export function inspectResponseLogJson(
  logCtx: RequestLogContext,
  text: string,
): void {
  try {
    applyResponseLogMetadata(logCtx, JSON.parse(text));
  } catch {
    /* body may not be JSON; request log metadata is best-effort only */
  }
  captureUpstreamError(logCtx, text);
  appendTraceResponse(logCtx.trace, text);
  if (isUsageDebugEnabled() && logCtx.usageDebugBodyKind === undefined) {
    logCtx.usageDebugBodyKind = "json";
    logCtx.usageDebugBodySample = truncateForDebug(text);
  }
}

export function inspectResponseLogSsePayload(
  logCtx: RequestLogContext,
  payload: string | null,
): void {
  if (!payload || payload.trim() === "[DONE]") return;
  const debugEnabled = isUsageDebugEnabled();
  const sseAlreadyMarked = logCtx.usageDebugBodyKind === "sse";
  try {
    applyResponseLogMetadata(logCtx, JSON.parse(payload));
  } catch {
    /* SSE block payload may not be JSON; metadata inspection is best-effort */
  }
  captureUpstreamError(logCtx, payload);
  appendTraceResponse(logCtx.trace, payload);
  if (debugEnabled) {
    if (!sseAlreadyMarked) {
      logCtx.usageDebugBodyKind = "sse";
      logCtx.usageDebugBodySample = truncateForDebug(payload);
    } else if (
      typeof logCtx.usageDebugBodySample === "string" &&
      logCtx.usageDebugBodySample.length < USAGE_DEBUG_BODY_SAMPLE_BYTES
    ) {
      const combined = `${logCtx.usageDebugBodySample}\n${payload}`;
      logCtx.usageDebugBodySample = truncateForDebug(combined);
    }
  }
}

/**
 * Capture the upstream error reason into the request log context. Codex/consumer surfaces only
 * see an HTTP-mapped error code (502 → upstream_server_error); the granular reason lives inside
 * a `response.failed` SSE payload's `error.message` (the adapter's redacted upstream message) or
 * a non-streaming JSON error body. We keep the FIRST non-empty reason (the original failure) and
 * run it through redactSecretString so secrets never reach /api/logs. Pure; safe on any text.
 */
function captureUpstreamError(
  logCtx: RequestLogContext,
  text: string | null,
): void {
  if (!text) return;
  try {
    const json = JSON.parse(text) as {
      type?: unknown;
      error?: { message?: unknown };
      last_error?: { message?: unknown };
      response?: {
        error?: { type?: unknown; code?: unknown; message?: unknown };
        incomplete_details?: { reason?: unknown };
      };
    };
    captureTerminalHttpStatus(logCtx, json);
    const reason = json?.response?.incomplete_details?.reason;
    if (
      json.type === "response.incomplete" &&
      logCtx.terminalIncompleteReason === undefined &&
      typeof reason === "string" &&
      reason.trim()
    ) {
      logCtx.terminalIncompleteReason = reason.trim();
    }
    if (logCtx.upstreamError) return;
    const message =
      json?.error?.message ??
      json?.last_error?.message ??
      json?.response?.error?.message;
    if (typeof message === "string" && message.trim()) {
      logCtx.upstreamError = redactSecretString(message).slice(0, 500);
      return;
    }
    // No human-readable error message: fall back to the structured incomplete reason emitted by
    // the bridge on a stall-timeout or adapter EOF (response.incomplete). Maps the raw reason to a
    // reader-facing label so a generic 502 in /api/logs explains WHY the turn ended, not just the
    // mapped HTTP code.
    if (typeof reason === "string" && reason.trim()) {
      logCtx.upstreamError = redactSecretString(
        incompleteReasonLabel(reason.trim()),
      ).slice(0, 500);
    }
  } catch {
    if (logCtx.upstreamError) return;
    const trimmed = text.trim();
    if (trimmed) {
      logCtx.upstreamError = redactSecretString(trimmed).slice(0, 500);
    }
  }
}

/** Map a raw `incomplete_details.reason` (emitted by the bridge) to a reader-facing label. */
function incompleteReasonLabel(reason: string): string {
  switch (reason) {
    case "max_output_tokens":
      return `Output reached the requested token limit (${reason})`;
    case "upstream_stall_timeout":
      return `Upstream stalled: no data for the stall-timeout window (${reason})`;
    case "adapter_eof":
      return `Upstream stream ended unexpectedly without a terminal event (${reason})`;
    default:
      return `Upstream incomplete: ${reason}`;
  }
}

function captureTerminalHttpStatus(
  logCtx: RequestLogContext,
  json: {
    type?: unknown;
    response?: {
      error?: { type?: unknown; code?: unknown; message?: unknown };
    };
  },
): void {
  if (logCtx.terminalHttpStatus !== undefined) return;
  if (json.type !== "response.failed") return;
  const error = json.response?.error;
  if (!error || typeof error !== "object") return;
  logCtx.terminalHttpStatus = httpStatusFromTerminalError({
    type: typeof error.type === "string" ? error.type : undefined,
    code:
      error.code === null || typeof error.code === "string"
        ? error.code
        : undefined,
    message: typeof error.message === "string" ? error.message : undefined,
  });
}

/** Map a terminal Responses error object to the HTTP status we record in /api/logs. */
export function httpStatusFromTerminalError(
  error:
    | {
        type?: string;
        code?: string | null;
        message?: string;
      }
    | undefined,
): number {
  return httpStatusFromClassifiedTerminalError(error);
}

export function httpStatusForTerminalStatus(
  status: ResponsesTerminalStatus,
): number {
  return status === "completed" ? 200 : 502;
}

export function httpStatusForRequestLogTerminal(
  status: ResponsesTerminalStatus,
  logCtx?: RequestLogContext,
): number {
  /**
   * [Decision Log]
   * - 목적과 의도: Keep request logs aligned with the successful HTTP/SSE contract.
   * - 기존 구현 및 제약 조건: All incomplete terminals were recorded as 502 even when the
   *   client-requested output limit was reached normally.
   * - 검토한 주요 대안: Treat every incomplete as success, or infer the reason from display text.
   * - 선택한 방식: Only structured max_output_tokens incompletes map to 200.
   * - 다른 대안 대신 이 방식을 선택한 이유: Stall, EOF, and unknown incompletes must remain
   *   visible failures, and display text is not a stable classification contract.
   * - 장점, 단점 및 영향: Logs stop reporting false upstream errors while retaining the
   *   incomplete terminal detail; native callers without a structured reason keep old behavior.
   */
  if (
    status === "incomplete" &&
    logCtx?.terminalIncompleteReason === "max_output_tokens"
  ) {
    return 200;
  }
  if (status === "failed" && logCtx?.terminalHttpStatus !== undefined) {
    return logCtx.terminalHttpStatus;
  }
  return httpStatusForTerminalStatus(status);
}

/**
 * Finalizes and records a request log entry with status, diagnostics, usage, routing, and retry-attempt data.
 *
 * @param requestId - The request identifier
 * @param start - The request start timestamp in milliseconds
 * @param logCtx - Mutable metadata collected during the request
 * @param status - The upstream response status
 * @param meta - Optional terminal status and close reason
 * @param addLog - Function used to store the finalized log entry
 */
export function addFinalRequestLog(
  requestId: string,
  start: number,
  logCtx: RequestLogContext,
  status: number,
  meta?: Pick<RequestLogEntry, "terminalStatus" | "closeReason">,
  addLog: (entry: RequestLogEntry) => void = addRequestLog,
): void {
  try {
    // Mid-stream web-search aborts used to emit response.failed and land as 502/upstream_server_error.
    // Prefer the client-close classification whenever the captured reason says so.
    const effectiveStatus =
      status >= 500 &&
      logCtx.upstreamError &&
      isClientClosedMessage(logCtx.upstreamError)
        ? 499
        : status;
    const errorCode = requestLogErrorCode(
      effectiveStatus,
      logCtx.upstreamError,
    );
    // A response.failed whose classified status is 499 is still a client cancel, not an upstream
    // terminal failure — keep /api/logs closeReason aligned with that.
    const closeReason =
      effectiveStatus === 499 ? "client_cancel" : meta?.closeReason;
    if (logCtx.activeAttempt) {
      finishRequestAttempt(
        logCtx.activeAttempt,
        effectiveStatus,
        elapsedUsageDurationMs(logCtx.activeAttemptStartedAt ?? start),
        logCtx.usage,
      );
    }
    const existing = finalizedUsage(
      logCtx.providerAdapter ?? logCtx.provider,
      logCtx.usage,
      logCtx.usageLogInputTokens,
    );
    const isCombo =
      logCtx.comboId !== undefined && (logCtx.attempts?.length ?? 0) > 0;
    const provider = isCombo ? "combo" : resolveRequestLogProvider(logCtx);
    const model = isCombo
      ? (logCtx.requestedModel ?? resolveRequestLogModel(logCtx))
      : resolveRequestLogModel(logCtx);
    const account = providerAccountLabel(provider);
    const winningProvider = isCombo ? (logCtx.provider ?? provider) : provider;
    const providerAccountId = resolveUsageProviderAccountId(
      logCtx,
      winningProvider,
    );
    if (providerAccountId) {
      for (const attempt of logCtx.attempts ?? []) {
        if (attempt.providerAccountId) continue;
        // Combo hops can be different providers; never inherit the winner's account id cross-provider.
        if (isCombo && attempt.provider !== winningProvider) continue;
        attempt.providerAccountId = providerAccountId;
      }
      if (
        logCtx.activeAttempt &&
        !logCtx.activeAttempt.providerAccountId &&
        (!isCombo || logCtx.activeAttempt.provider === winningProvider)
      ) {
        logCtx.activeAttempt.providerAccountId = providerAccountId;
      }
    }
    const attempts = logCtx.attempts?.map((attempt) => ({
      ...attempt,
      recoveryKinds: [...attempt.recoveryKinds],
      ...(attempt.usage ? { usage: { ...attempt.usage } } : {}),
    }));
    const adapter = isCombo
      ? (attempts?.at(-1)?.adapter ?? logCtx.providerAdapter)
      : logCtx.providerAdapter;
    const aggregate = isCombo ? aggregateAttemptUsage(attempts ?? []) : null;
    const loggedUsage = aggregate?.usage ?? existing.usage;
    const usageStatus = aggregate?.status ?? existing.status;
    const totalTokens = aggregate?.totalTokens ?? existing.totalTokens;
    const traced = finalizeTrace(requestId, logCtx, {
      ...(logCtx.conversationId
        ? { conversationId: logCtx.conversationId }
        : {}),
      provider,
      model,
      status: effectiveStatus,
      timestamp: start,
    });
    const maskedClientAddress = maskClientAddress(logCtx.clientAddress);
    addLog({
      requestId,
      timestamp: start,
      model,
      provider,
      ...(adapter ? { adapter } : {}),
      ...(logCtx.promptCache ? { promptCache: { ...logCtx.promptCache } } : {}),
      ...(account ? { account } : {}),
      ...(providerAccountId ? { providerAccountId } : {}),
      ...(logCtx.surface ? { surface: logCtx.surface } : {}),
      ...(maskedClientAddress ? { clientAddress: maskedClientAddress } : {}),
      ...(sanitizeClientUserAgent(logCtx.clientUserAgent)
        ? { clientUserAgent: sanitizeClientUserAgent(logCtx.clientUserAgent) }
        : {}),
      ...(logCtx.conversationId
        ? { conversationId: logCtx.conversationId }
        : {}),
      ...(logCtx.requestedModel
        ? { requestedModel: logCtx.requestedModel }
        : {}),
      ...(logCtx.requestedEffort
        ? { requestedEffort: logCtx.requestedEffort }
        : {}),
      ...(logCtx.effectiveEffort
        ? { effectiveEffort: logCtx.effectiveEffort }
        : {}),
      ...(logCtx.reasoningWireField
        ? { reasoningWireField: logCtx.reasoningWireField }
        : {}),
      ...(logCtx.reasoningWireValue !== undefined
        ? { reasoningWireValue: logCtx.reasoningWireValue }
        : {}),
      ...(logCtx.requestedServiceTier
        ? { requestedServiceTier: logCtx.requestedServiceTier }
        : {}),
      ...(logCtx.requestedSpeedLabel
        ? { requestedSpeedLabel: logCtx.requestedSpeedLabel }
        : {}),
      ...(logCtx.configuredServiceTier
        ? { configuredServiceTier: logCtx.configuredServiceTier }
        : {}),
      ...(logCtx.configuredSpeedLabel
        ? { configuredSpeedLabel: logCtx.configuredSpeedLabel }
        : {}),
      ...(logCtx.modelSupportsServiceTier !== undefined
        ? { modelSupportsServiceTier: logCtx.modelSupportsServiceTier }
        : {}),
      ...(logCtx.responseServiceTier
        ? { responseServiceTier: logCtx.responseServiceTier }
        : {}),
      ...(logCtx.resolvedModel ? { resolvedModel: logCtx.resolvedModel } : {}),
      status: effectiveStatus,
      durationMs: elapsedUsageDurationMs(start),
      ...(logCtx.stream !== undefined ? { stream: logCtx.stream } : {}),
      ...(logCtx.firstOutputMs !== undefined
        ? { firstOutputMs: logCtx.firstOutputMs }
        : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(meta?.terminalStatus ? { terminalStatus: meta.terminalStatus } : {}),
      ...(closeReason ? { closeReason } : {}),
      ...(logCtx.upstreamError ? { upstreamError: logCtx.upstreamError } : {}),
      usageStatus,
      ...(loggedUsage ? { usage: loggedUsage } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(attempts?.length ? { attempts } : {}),
      ...(logCtx.affinity ? { affinity: logCtx.affinity } : {}),
      ...(logCtx.transportPhase
        ? { transportPhase: logCtx.transportPhase }
        : {}),
      ...(logCtx.terminalSource
        ? { terminalSource: logCtx.terminalSource }
        : {}),
      ...(traced.traceId ? { traceId: traced.traceId } : {}),
      ...(traced.trace ? { trace: traced.trace } : {}),
    });
    if (isUsageDebugEnabled()) {
      appendUsageDebug({
        ts: Date.now(),
        requestId,
        provider: logCtx.provider,
        model: logCtx.model,
        upstreamContentType: logCtx.usageDebugContentType ?? null,
        upstreamStatus: effectiveStatus,
        bodyKind: logCtx.usageDebugBodyKind ?? "none",
        bodySample: logCtx.usageDebugBodySample ?? "",
        extractedUsage: loggedUsage ?? null,
      });
    }
  } finally {
    releaseRequestProviderAccount(logCtx);
  }
}

export function filterRequestLogs(
  logs: RequestLogEntry[],
  params: URLSearchParams,
): RequestLogEntry[] {
  let filtered = logs;
  const provider = params.get("provider")?.trim();
  if (provider) {
    filtered = filtered.filter(
      (entry) =>
        entry.provider === provider ||
        entry.attempts?.some((attempt) => attempt.provider === provider),
    );
  }
  const conversationId =
    params.get("conversationId")?.trim() || params.get("conversation")?.trim();
  if (conversationId) {
    filtered = filtered.filter((entry) =>
      matchesLogConversationId(entry.conversationId, conversationId),
    );
  }
  const status = params.get("status")?.trim().toLowerCase();
  if (status) {
    filtered = /^[1-5]xx$/.test(status)
      ? filtered.filter(
          (entry) => Math.floor(entry.status / 100) === Number(status[0]),
        )
      : filtered.filter((entry) => String(entry.status) === status);
  }
  const tailRaw = params.get("tail")?.trim();
  if (tailRaw) {
    const tail = Number.parseInt(tailRaw, 10);
    if (Number.isFinite(tail) && tail > 0)
      filtered = filtered.slice(-Math.min(tail, MAX_LOG_SIZE));
  }
  return filtered;
}

interface FinalizedUsageResult {
  usage?: OcxUsage;
  status: UsageStatus;
  totalTokens?: number;
}

function finalizedUsage(
  adapter: string,
  usage: OcxUsage | undefined,
  inputTokenEstimate: number | undefined,
): FinalizedUsageResult {
  const estimate =
    typeof inputTokenEstimate === "number" &&
    Number.isFinite(inputTokenEstimate) &&
    inputTokenEstimate >= 0
      ? inputTokenEstimate
      : undefined;
  const finalUsage = usageForFinalLog(adapter, usage);
  const usageFallback =
    !finalUsage && estimate !== undefined
      ? { inputTokens: estimate, outputTokens: 0, estimated: true }
      : undefined;
  const loggedUsage =
    finalUsage && estimate !== undefined
      ? {
          ...finalUsage,
          inputTokens: Math.max(finalUsage.inputTokens, estimate),
          estimated: true,
        }
      : (finalUsage ?? usageFallback);
  const totalTokens = usageTotalTokens(loggedUsage);
  return {
    status: usageStatusForFinalLog(loggedUsage),
    ...(loggedUsage ? { usage: loggedUsage } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

export function beginRequestAttempt(
  ordinal: number,
  provider: string,
  model: string,
  adapter: string,
): PersistedUsageAttempt {
  return {
    ordinal,
    provider,
    model,
    adapter,
    status: 0,
    durationMs: 0,
    sendCount: 0,
    recoveryKinds: [],
    usageStatus: "unreported",
  };
}

export function sealRequestAttemptIdentity(
  attempt: PersistedUsageAttempt | undefined,
  provider: string,
  adapter: string,
  providerAccountId?: string,
): void {
  if (!attempt) return;
  attempt.provider = provider;
  attempt.adapter = adapter;
  if (typeof providerAccountId === "string" && providerAccountId.trim()) {
    attempt.providerAccountId = providerAccountId.trim();
  }
}

export function noteAttemptSend(
  attempt: PersistedUsageAttempt | undefined,
  inputTokenEstimate: number | undefined,
  recovery?: AttemptRecoveryKind,
): void {
  if (!attempt) return;
  attempt.sendCount += 1;
  if (
    typeof inputTokenEstimate === "number" &&
    Number.isFinite(inputTokenEstimate) &&
    inputTokenEstimate >= 0
  ) {
    attempt.inputTokenEstimate = inputTokenEstimate;
  }
  if (recovery && !attempt.recoveryKinds.includes(recovery)) {
    attempt.recoveryKinds.push(recovery);
  }
}

export function finishRequestAttempt(
  attempt: PersistedUsageAttempt,
  status: number,
  durationMs: number,
  usage?: OcxUsage,
): PersistedUsageAttempt {
  const finalized = finalizedUsage(
    attempt.adapter,
    usage ?? attempt.usage,
    attempt.inputTokenEstimate,
  );
  attempt.status = status;
  attempt.durationMs = sanitizeUsageDurationMs(durationMs);
  attempt.usageStatus = finalized.status;
  if (finalized.usage) attempt.usage = finalized.usage;
  else delete attempt.usage;
  if (finalized.totalTokens !== undefined)
    attempt.totalTokens = finalized.totalTokens;
  else delete attempt.totalTokens;
  const errorCode = requestLogErrorCode(status);
  if (errorCode) attempt.errorCode = errorCode;
  else delete attempt.errorCode;
  return attempt;
}

export function aggregateAttemptUsage(
  attempts: readonly PersistedUsageAttempt[],
): FinalizedUsageResult {
  const status: UsageStatus =
    attempts.length > 0 &&
    attempts.every((attempt) => attempt.usageStatus === "unsupported")
      ? "unsupported"
      : attempts.some(
            (attempt) =>
              attempt.usageStatus === "unreported" ||
              attempt.usageStatus === "unsupported",
          )
        ? "unreported"
        : attempts.some((attempt) => attempt.usageStatus === "estimated")
          ? "estimated"
          : attempts.length > 0
            ? "reported"
            : "unreported";

  const usages = attempts.flatMap((attempt) =>
    attempt.usage ? [attempt.usage] : [],
  );
  if (usages.length === 0) return { status };

  const sumOptional = (
    key:
      | "cachedInputTokens"
      | "cacheReadInputTokens"
      | "cacheCreationInputTokens"
      | "reasoningOutputTokens",
  ): number | undefined => {
    const present = usages.flatMap((usage) =>
      typeof usage[key] === "number" ? [usage[key] as number] : [],
    );
    return present.length > 0
      ? present.reduce((sum, value) => sum + value, 0)
      : undefined;
  };
  const cachedInputTokens = sumOptional("cachedInputTokens");
  const cacheReadInputTokens = sumOptional("cacheReadInputTokens");
  const cacheCreationInputTokens = sumOptional("cacheCreationInputTokens");
  const reasoningOutputTokens = sumOptional("reasoningOutputTokens");
  const totalTokens = usages.reduce(
    (sum, usage) => sum + (usageTotalTokens(usage) ?? 0),
    0,
  );
  const aggregate: OcxUsage = {
    inputTokens: usages.reduce((sum, usage) => sum + usage.inputTokens, 0),
    outputTokens: usages.reduce((sum, usage) => sum + usage.outputTokens, 0),
    totalTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined
      ? { cacheCreationInputTokens }
      : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    ...(status === "estimated" ? { estimated: true } : {}),
  };
  return { usage: aggregate, status, totalTokens };
}

export function getRequestLogEntries(): RequestLogEntry[] {
  return requestLog;
}

/** Test-only process-state reset for isolated integration harnesses. */
export function clearRequestLogsForTests(): void {
  requestLog.length = 0;
  requestLogSeq = 0;
  requestLogsHydratedFromDisk = false;
}
