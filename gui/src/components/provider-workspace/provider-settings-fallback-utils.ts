import type { ProviderFallbackTarget } from "./types";

/** A fallback row plus a stable identity, so React keys survive reorder/removal. */
export type FallbackRow = ProviderFallbackTarget & { id: string };

let fallbackRowSeq = 0;
export function withRowIds(rows: ProviderFallbackTarget[]): FallbackRow[] {
  return rows.map((row) => ({ ...row, id: `fb-${++fallbackRowSeq}` }));
}

export function normalizeFallback(
  raw: ProviderFallbackTarget[] | undefined,
): ProviderFallbackTarget[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((row) => ({
      provider: typeof row.provider === "string" ? row.provider.trim() : "",
      model: typeof row.model === "string" ? row.model.trim() : "",
    }))
    .filter((row) => row.provider && row.model);
}

export function fallbackFingerprint(
  rows: ProviderFallbackTarget[] | undefined,
): string {
  return JSON.stringify(normalizeFallback(rows));
}
