import type { ProviderFallbackTarget } from "./types";

export type ProviderPeerOption = {
  name: string;
  disabled?: boolean;
  models?: string[];
  defaultModel?: string;
};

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

export function modelsForPeer(
  peer: ProviderPeerOption | undefined,
  currentModel: string,
): string[] {
  const set = new Set<string>();
  for (const id of peer?.models ?? []) {
    if (id.trim()) set.add(id.trim());
  }
  if (peer?.defaultModel?.trim()) set.add(peer.defaultModel.trim());
  if (currentModel.trim()) set.add(currentModel.trim());
  return [...set].sort((a, b) => a.localeCompare(b));
}
