import type { ProviderFallbackTarget, WorkspaceItem } from "./types";

export const PROVIDER_SETTING_ADAPTERS = [
  "openai-responses",
  "openai-chat",
  "anthropic",
  "google",
  "azure-openai",
  "cursor",
] as const;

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

export function providerSettingsItemVersionKey(item: WorkspaceItem): string {
  return JSON.stringify([
    item.name,
    item.adapter,
    item.baseUrl,
    item.defaultModel ?? "",
    item.authMode ?? null,
    item.apiKeyTransport ?? "",
    item.keyOptional ?? false,
    item.note ?? "",
    item.allowPrivateNetwork ?? false,
    item.liveModels !== false,
    fallbackFingerprint(item.fallback),
  ]);
}
