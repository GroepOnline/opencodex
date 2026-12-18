import { formatUptime } from "../formatUptime";
import type { Locale } from "../i18n/shared";

export interface MemorySample {
  at: number;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external?: number;
  arrayBuffers?: number;
  observedBytes?: number;
  observedMetric?: MemoryMetric;
}

export type MemoryMetric = "rss" | "external" | "arrayBuffers";

export interface ResponseState {
  count: number;
  totalBytes: number;
  largestBytes: number;
  oldestAgeMs: number;
}

export interface SystemMemory {
  pid?: number;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external?: number;
  arrayBuffers?: number;
  observedBytes?: number;
  observedMetric?: MemoryMetric;
  jscHeap: {
    heapSize: number;
    heapCapacity: number;
    objectCount: number;
  } | null;
  /** Absent on older proxies whose /api/system/memory predates the continuation-store metrics. */
  responseState?: ResponseState;
  /** Absent on older proxies predating the drain-and-restart action (#563). */
  activeTurnCount?: number;
  isDraining?: boolean;
  watchdog: {
    warnThresholdBytes: number;
    lastWarnAt: number | null;
    observedBytes?: number;
    observedMetric?: MemoryMetric;
    samples: MemorySample[];
  } | null;
}

export type RestartPhase = "idle" | "draining" | "reconnecting" | "error";

const byteNumberFormats = new Map<string, Intl.NumberFormat>();
function byteNumberFormat(
  locale: Locale,
  fractionDigits: number,
): Intl.NumberFormat {
  const key = `${locale}:${fractionDigits}`;
  let fmt = byteNumberFormats.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, {
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    });
    byteNumberFormats.set(key, fmt);
  }
  return fmt;
}

const plainNumberFormats = new Map<string, Intl.NumberFormat>();
export function plainNumberFormat(locale: Locale): Intl.NumberFormat {
  let fmt = plainNumberFormats.get(locale);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale);
    plainNumberFormats.set(locale, fmt);
  }
  return fmt;
}

export function formatBytes(bytes: number, locale: Locale): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const exp = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  const value = bytes / 1024 ** exp;
  const formatted = byteNumberFormat(locale, exp === 0 ? 0 : 1).format(value);
  return `${formatted} ${units[exp]}`;
}

export function formatAge(ms: number, locale: Locale): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  return formatUptime(ms / 1000, locale);
}

export function observedMemory(
  sample: Pick<
    MemorySample,
    "rss" | "external" | "arrayBuffers" | "observedBytes"
  >,
): number {
  if (typeof sample.observedBytes === "number") return sample.observedBytes;
  return Math.max(sample.rss, sample.external ?? 0, sample.arrayBuffers ?? 0);
}

export function observedMetric(data: SystemMemory): MemoryMetric {
  if (data.observedMetric) return data.observedMetric;
  if (data.watchdog?.observedMetric) return data.watchdog.observedMetric;
  const values: { metric: MemoryMetric; bytes: number }[] = [
    { metric: "rss", bytes: data.rss },
    { metric: "external", bytes: data.external ?? 0 },
    { metric: "arrayBuffers", bytes: data.arrayBuffers ?? 0 },
  ];
  return values.reduce(
    (best, next) => (next.bytes > best.bytes ? next : best),
    values[0],
  ).metric;
}

export function observedGrowthPerHour(samples: MemorySample[]): number | null {
  if (samples.length < 2) return null;
  const first = samples[0];
  const last = samples[samples.length - 1];
  const spanMs = last.at - first.at;
  if (spanMs <= 0) return null;
  return ((observedMemory(last) - observedMemory(first)) / spanMs) * 3_600_000;
}
