import { optionalApiKeyIdField } from "../api-key-types";
import type { OcxUsage } from "../types";
import type { PersistedUsageEntry } from "./log";

export interface UsageAppendObservation {
  surface?: NonNullable<PersistedUsageEntry["surface"]>;
  provider?: string;
  model?: string;
  apiKeyId?: string;
  status: number;
  durationMs: number;
  firstOutputMs?: number;
  terminalStatus?: "completed" | "incomplete" | "failed";
  usage?: OcxUsage;
}

export type UsageAppendObserver = (observation: UsageAppendObservation) => void;

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function buildUsageAppendObservation(
  entry: PersistedUsageEntry,
  isKnownSurface: (
    value: unknown,
  ) => value is NonNullable<PersistedUsageEntry["surface"]>,
): UsageAppendObservation {
  return {
    ...(isKnownSurface(entry.surface) ? { surface: entry.surface } : {}),
    ...(typeof entry.provider === "string" && entry.provider.trim()
      ? { provider: entry.provider }
      : {}),
    ...(typeof entry.model === "string" && entry.model.trim()
      ? { model: entry.model }
      : {}),
    ...optionalApiKeyIdField(entry.apiKeyId),
    status: entry.status,
    durationMs: entry.durationMs,
    ...(isNonNegativeFinite(entry.firstOutputMs)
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
