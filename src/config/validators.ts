import { isCanonicalOpenAiForwardProvider } from "../providers/openai-tiers";
import { modelRecordValue } from "../reasoning-effort";
import {
  isWirePinnedModel,
  MODEL_ADAPTER_OVERRIDE_ALLOWED,
  REASONING_SUMMARY_DELIVERY_VALUES,
  type OcxProviderConfig,
} from "../types";

const RESERVED_PROVIDER_NAMES = new Set([
  "__proto__",
  "prototype",
  "constructor",
]);
const PROVIDER_NAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const SENSITIVE_PROVIDER_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "proxy-authorization",
  "x-api-key",
  "x-goog-api-key",
  "x-amz-security-token",
]);

export function isValidProviderName(name: string): boolean {
  const trimmed = name.trim();
  return (
    trimmed === name &&
    PROVIDER_NAME_PATTERN.test(name) &&
    !RESERVED_PROVIDER_NAMES.has(name.toLowerCase())
  );
}

export function hasOwnProvider(
  providers: Record<string, unknown>,
  name: string,
): boolean {
  return Object.prototype.hasOwnProperty.call(providers, name);
}

export function providerBaseUrlConfigError(baseUrl: string): string | null {
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return "baseUrl must be an http(s) URL";
    if (parsed.username || parsed.password)
      return "baseUrl must not include embedded credentials";
    if (parsed.search || parsed.hash)
      return "baseUrl must not include query strings or fragments";
  } catch {
    return "baseUrl must be a valid URL";
  }
  return null;
}

export function providerResponsesPathConfigError(
  responsesPath: string | undefined,
): string | null {
  if (responsesPath === undefined) return null;
  if (
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(responsesPath) ||
    responsesPath.includes("://")
  ) {
    return "responsesPath must be a relative path without a URL scheme";
  }
  if (!responsesPath.startsWith("/")) return "responsesPath must start with /";
  if (responsesPath.includes("?") || responsesPath.includes("#")) {
    return "responsesPath must not include query strings or fragments";
  }
  return null;
}

export function providerHeadersConfigError(headers: unknown): string | null {
  if (headers === undefined) return null;
  if (!headers || typeof headers !== "object" || Array.isArray(headers))
    return "headers must be an object";
  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.trim().toLowerCase();
    if (!normalized || !HEADER_NAME_PATTERN.test(name))
      return "headers must use valid HTTP header names";
    if (SENSITIVE_PROVIDER_HEADERS.has(normalized))
      return `headers must not include sensitive header "${name}"; use apiKey/authMode instead`;
    if (typeof value !== "string")
      return `header "${name}" value must be a string`;
    if (/[\r\n]/.test(value))
      return `header "${name}" value must not include line breaks`;
  }
  return null;
}

/** Keep the configured API-key header style scoped to Anthropic-compatible key auth. */
export function apiKeyTransportConfigError(
  provider: Pick<OcxProviderConfig, "adapter" | "authMode" | "apiKeyTransport">,
): string | null {
  if (provider.apiKeyTransport === undefined) return null;
  if (
    provider.apiKeyTransport !== "x-api-key" &&
    provider.apiKeyTransport !== "bearer"
  ) {
    return 'apiKeyTransport must be "x-api-key" or "bearer"';
  }
  if (provider.adapter !== "anthropic") {
    return "apiKeyTransport is supported only by the anthropic adapter";
  }
  if (
    provider.authMode === "oauth" ||
    provider.authMode === "forward" ||
    provider.authMode === "local"
  ) {
    return "apiKeyTransport requires Anthropic API-key authentication";
  }
  return null;
}

export function positiveIntegerRecordConfigError(
  value: unknown,
  field: string,
): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value))
    return `${field} must be a plain object`;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    return `${field} must be a plain object with own properties`;
  for (const [key, entry] of Object.entries(value)) {
    if (!key.trim()) return `${field} keys must be nonblank model ids`;
    if (
      typeof entry !== "number" ||
      !Number.isFinite(entry) ||
      !Number.isInteger(entry) ||
      entry <= 0
    ) {
      return `${field}.${key} must be a positive finite integer`;
    }
  }
  return null;
}

export function positiveIntegerConfigError(
  value: unknown,
  field: string,
): string | null {
  if (value === undefined) return null;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0
  ) {
    return `${field} must be a positive finite integer`;
  }
  return null;
}

export function booleanRecordConfigError(
  value: unknown,
  field: string,
): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value))
    return `${field} must be a plain object`;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    return `${field} must be a plain object with own properties`;
  for (const [key, entry] of Object.entries(value)) {
    if (!key.trim()) return `${field} keys must be nonblank model ids`;
    if (typeof entry !== "boolean") return `${field}.${key} must be a boolean`;
  }
  return null;
}

const REASONING_SUMMARY_DELIVERY_SET = new Set<string>(
  REASONING_SUMMARY_DELIVERY_VALUES,
);

export function reasoningSummaryDeliveryRecordConfigError(
  value: unknown,
  supportsReasoningSummaries: unknown,
  field = "modelReasoningSummaryDelivery",
): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value))
    return `${field} must be a plain object`;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    return `${field} must be a plain object with own properties`;

  const supports =
    booleanRecordConfigError(
      supportsReasoningSummaries,
      "modelSupportsReasoningSummaries",
    ) === null &&
    supportsReasoningSummaries &&
    typeof supportsReasoningSummaries === "object"
      ? (supportsReasoningSummaries as Record<string, boolean>)
      : undefined;
  for (const [key, entry] of Object.entries(value)) {
    if (!key.trim()) return `${field} keys must be nonblank model ids`;
    if (
      typeof entry !== "string" ||
      !REASONING_SUMMARY_DELIVERY_SET.has(entry)
    ) {
      return `${field}.${key} must be one of: ${REASONING_SUMMARY_DELIVERY_VALUES.join(", ")}`;
    }
    if (modelRecordValue(supports, key) === false) {
      return `${field}.${key} conflicts with modelSupportsReasoningSummaries=false`;
    }
  }
  return null;
}

/**
 * Validate a provider's per-model wire override map (#404).
 *
 * Rejects, rather than silently ignoring, configurations the resolver would refuse:
 * a value outside the allowed wires, a model the upstream pins to one wire, and any
 * override on a canonical forward provider (where switching wires would drop the
 * caller's forwarded credential). Silently dropping them would leave the user
 * believing an override is in effect.
 */
export function modelAdapterRecordConfigError(
  value: unknown,
  field: string,
  providerName: string,
  provider: { adapter?: unknown; authMode?: unknown; baseUrl?: unknown },
): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value))
    return `${field} must be a plain object`;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    return `${field} must be a plain object with own properties`;
  const entries = Object.entries(value);
  if (
    entries.length > 0 &&
    isCanonicalOpenAiForwardProvider(provider as OcxProviderConfig)
  ) {
    return `${field} is not supported on the canonical ChatGPT forward provider`;
  }
  for (const [key, entry] of entries) {
    if (!key.trim()) return `${field} keys must be nonblank model ids`;
    if (
      typeof entry !== "string" ||
      !MODEL_ADAPTER_OVERRIDE_ALLOWED.has(entry)
    ) {
      return `${field}.${key} must be one of: ${[...MODEL_ADAPTER_OVERRIDE_ALLOWED].join(", ")}`;
    }
    if (isWirePinnedModel(providerName, key.trim())) {
      return `${field}.${key} cannot be overridden: the upstream only speaks one wire for this model`;
    }
  }
  return null;
}
