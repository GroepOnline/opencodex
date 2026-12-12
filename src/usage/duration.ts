/** Keep the existing allowance for previously measured rows when buffering usage. */
const PERSISTED_DURATION_FLOOR_MS = 60 * 60 * 1000;

export type UsageDurationRejectReason =
  "invalid" | "invalid_clock" | "exceeds_cap";

export interface UsageDurationWarning {
  event: "usage_duration_rejected";
  reason: UsageDurationRejectReason;
  durationMs: number | null;
  capMs: number;
  uptimeMs: number;
}

export interface SanitizeUsageDurationOptions {
  /** Override process uptime (ms) for deterministic measurements. */
  uptimeMs?: number;
  maxMs?: number;
  persisted?: boolean;
  warn?: (payload: UsageDurationWarning) => void;
}

function defaultWarn(payload: UsageDurationWarning): void {
  console.warn(JSON.stringify(payload));
}

function processUptimeMs(): number {
  const uptime = process.uptime();
  return Number.isFinite(uptime) && uptime > 0 ? uptime * 1000 : 0;
}

/**
 * Reject a duration that is not a plausible elapsed time.
 *
 * Live requests cannot outlive the process (plus 1s of clock slack).
 * Values the size of `Date.now()` exceed that bound. Invalid values become `0`; the warning
 * carries only scalars — never request ids, paths, providers, or secrets.
 */
export function sanitizeUsageDurationMs(
  durationMs: number,
  options: SanitizeUsageDurationOptions = {},
): number {
  const warn = options.warn ?? defaultWarn;
  const uptimeMs = options.uptimeMs ?? processUptimeMs();
  const capMs = Math.min(
    options.maxMs ?? Infinity,
    Math.max(
      Math.max(0, uptimeMs) + 1_000,
      options.persisted ? PERSISTED_DURATION_FLOOR_MS : 0,
    ),
  );
  const roundedUptime = Math.round(uptimeMs);

  if (!Number.isFinite(durationMs) || durationMs < 0) {
    warn({
      event: "usage_duration_rejected",
      reason: "invalid",
      durationMs: Number.isFinite(durationMs) ? durationMs : null,
      capMs,
      uptimeMs: roundedUptime,
    });
    return 0;
  }
  if (durationMs > capMs) {
    warn({
      event: "usage_duration_rejected",
      reason: "exceeds_cap",
      durationMs,
      capMs,
      uptimeMs: roundedUptime,
    });
    return 0;
  }
  return durationMs;
}

/**
 * Elapsed milliseconds from `startedAt` to `now`. Never returns a wall-clock timestamp.
 */
export function elapsedUsageDurationMs(
  startedAt: number,
  now = Date.now(),
): number {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now)) {
    defaultWarn({
      event: "usage_duration_rejected",
      reason: "invalid_clock",
      durationMs: null,
      capMs: processUptimeMs() + 1_000,
      uptimeMs: Math.round(processUptimeMs()),
    });
    return 0;
  }
  return sanitizeUsageDurationMs(now - startedAt);
}
