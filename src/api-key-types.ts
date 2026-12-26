export interface OcxApiKeyEntry {
  id: string;
  name: string;
  key: string;
  createdAt: string;
  /** Optional allowlist of model IDs this key may call. Omitted = unrestricted. */
  allowedModels?: string[];
  /** Optional ISO-8601 expiration timestamp. Omitted = never expires. */
  expiresAt?: string;
  /** Optional cumulative spend cap in USD. Omitted = unlimited. */
  budgetUsd?: number;
  /** Optional per-key requests-per-minute limit override. Omitted = surface default. */
  rpmLimit?: number;
}

/** Returns `{ apiKeyId }` when `value` is a non-empty string, else `{}`. */
export function optionalApiKeyIdField(
  value: unknown,
  cap?: (s: string) => string,
): { apiKeyId?: string } {
  if (typeof value !== "string") return {};
  const trimmed = value.trim();
  if (!trimmed) return {};
  return { apiKeyId: cap ? cap(trimmed) : trimmed };
}

/** Builds optional identity attribution fields for persisted usage rows. */
export function usageIdentity(
  account: string | undefined,
  src: { apiKeyId?: string; providerAccountId?: string },
  providerAccountId = src.providerAccountId,
): { account?: string; apiKeyId?: string; providerAccountId?: string } {
  return {
    ...(account ? { account } : {}),
    ...(src.apiKeyId ? { apiKeyId: src.apiKeyId } : {}),
    ...(providerAccountId ? { providerAccountId } : {}),
  };
}
