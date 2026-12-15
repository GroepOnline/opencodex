import {
  codexAutoStartEnabled,
  hasOwnProvider,
  isValidProviderName,
  saveConfigPreservingClaudeCode,
} from "../../config";
import { codexAccountNamespaceProviderCollisionError } from "../../codex/account-namespace-match";
import { clearModelCache } from "../../codex/model-cache";
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { enrichProviderFromCatalog } from "../../oauth/key-providers";
import { clearProviderCapCooldown } from "../../providers/cap-cooldown";
import { providerFallbackError } from "../../providers/fallback";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import {
  getProviderRegistryEntry,
  providerCodexAccountMode,
} from "../../providers/registry";
import type {
  OcxComboTarget,
  OcxConfig,
  OcxProviderConfig,
  OpenRouterProviderRouting,
} from "../../types";
import {
  providerManagementConfigError,
  publicProviderBaseUrl,
  safeConfigDTO,
} from "../auth-cors";
import { invalidateStartupHealthCache } from "../startup-health-cache";
import { isPlainRecord, stripRegistryOnlyStaticHeaders } from "./shared";

export type NonSecretPatchErrorCode =
  | "invalid_json"
  | "invalid_payload"
  | "secret_field_forbidden"
  | "unknown_field"
  | "read_only_field"
  | "invalid_field_type"
  | "invalid_default_provider"
  | "invalid_provider_name"
  | "namespace_collision"
  | "invalid_provider_config"
  | "invalid_provider_destination"
  | "concurrent_provider_conflict";

export type NonSecretPatchResult =
  | { ok: true; config: unknown; changedProviders: string[] }
  | {
      ok: false;
      status: 400;
      code: NonSecretPatchErrorCode;
      error: string;
      field?: string;
      key?: string;
    };

const TOP_LEVEL_SECRET_KEYS = new Set([
  "apiAuthToken",
  "apiAuthTokens",
  "managementAuthToken",
  "vault",
  "secrets",
]);

const TOP_LEVEL_EDITABLE_KEYS = new Set([
  "defaultProvider",
  "codexAutoStart",
  "websockets",
  "providers",
]);

const TOP_LEVEL_READONLY_DTO_KEYS = new Set([
  "port",
  "hostname",
  "inlineProviderSecrets",
  "providerCooldowns",
  "budgets",
]);

const PROVIDER_SECRET_KEYS = new Set([
  "apiKey",
  "apiKeyPool",
  "headers",
  "awsAccessKeyId",
  "awsSecretAccessKey",
  "awsSessionToken",
]);

const PROVIDER_READONLY_DTO_KEYS = new Set([
  "hasApiKey",
  "hasHeaders",
  "credentialSource",
  "keyPoolCount",
]);

const PROVIDER_EDITABLE_KEYS = new Set([
  "adapter",
  "baseUrl",
  "defaultModel",
  "disabled",
  "allowPrivateNetwork",
  "authMode",
  "apiKeyTransport",
  "keyOptional",
  "freeTier",
  "liveModels",
  "models",
  "fallback",
  "note",
  "codexAccountMode",
  "contextWindow",
  "modelContextWindows",
  "defaultMaxOutputTokens",
  "modelMaxOutputTokens",
  "openRouterRouting",
  "modelOpenRouterRouting",
  "reasoningEfforts",
  "modelReasoningEfforts",
  "noVisionModels",
  "noReasoningModels",
  "noTemperatureModels",
  "noTopPModels",
  "noPenaltyModels",
  "autoToolChoiceOnlyModels",
  "preserveReasoningContentModels",
  "escapeBuiltinToolNames",
]);

const STRING_ARRAY_PROVIDER_FIELDS = [
  "models",
  "reasoningEfforts",
  "noVisionModels",
  "noReasoningModels",
  "noTemperatureModels",
  "noTopPModels",
  "noPenaltyModels",
  "autoToolChoiceOnlyModels",
  "preserveReasoningContentModels",
] as const;

const BOOLEAN_PROVIDER_FIELDS = [
  "disabled",
  "allowPrivateNetwork",
  "keyOptional",
  "freeTier",
  "liveModels",
  "escapeBuiltinToolNames",
] as const;

const POSITIVE_INT_PROVIDER_FIELDS = [
  "contextWindow",
  "defaultMaxOutputTokens",
] as const;

const POSITIVE_INT_RECORD_PROVIDER_FIELDS = [
  "modelContextWindows",
  "modelMaxOutputTokens",
] as const;

function fail(
  code: NonSecretPatchErrorCode,
  error: string,
  extra?: { field?: string; key?: string },
): NonSecretPatchResult {
  return {
    ok: false,
    status: 400,
    code,
    error,
    ...(extra?.field ? { field: extra.field } : {}),
    ...(extra?.key ? { key: extra.key } : {}),
  };
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.trim().length > 0)
  );
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isPositiveIntRecord(value: unknown): value is Record<string, number> {
  if (!isPlainRecord(value)) return false;
  return Object.entries(value).every(
    ([k, v]) => k.trim().length > 0 && isPositiveInt(v),
  );
}

function isStringArrayRecord(
  value: unknown,
): value is Record<string, string[]> {
  if (!isPlainRecord(value)) return false;
  return Object.entries(value).every(
    ([k, v]) =>
      k.trim().length > 0 &&
      Array.isArray(v) &&
      v.every((item) => typeof item === "string" && item.trim().length > 0),
  );
}

function normalizeStringArray(values: string[]): string[] {
  return [...new Set(values.map((item) => item.trim()))];
}

function normalizeStringKeyRecord<T>(
  values: Record<string, T>,
): Record<string, T> | null {
  const normalized: Record<string, T> = {};
  for (const [rawKey, value] of Object.entries(values)) {
    const key = rawKey.trim();
    if (key === "__proto__" || Object.hasOwn(normalized, key)) return null;
    normalized[key] = value;
  }
  return normalized;
}

function normalizeStringArrayRecord(
  values: Record<string, string[]>,
): Record<string, string[]> | null {
  const keyed = normalizeStringKeyRecord(values);
  if (!keyed) return null;
  return Object.fromEntries(
    Object.entries(keyed).map(([key, items]) => [
      key,
      normalizeStringArray(items),
    ]),
  );
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (isPlainRecord(value)) {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function nonSecretProviderFingerprint(provider: OcxProviderConfig): string {
  const copy: Record<string, unknown> = { ...provider };
  for (const key of PROVIDER_SECRET_KEYS) delete copy[key];
  delete copy.credentialRef;
  return stableJson(copy);
}

function preserveLatestProviderSecrets(
  target: OcxProviderConfig,
  latest: OcxProviderConfig,
): OcxProviderConfig {
  const result = { ...target };
  if (latest.apiKey === undefined) delete result.apiKey;
  else result.apiKey = latest.apiKey;
  if (latest.apiKeyPool === undefined) delete result.apiKeyPool;
  else result.apiKeyPool = latest.apiKeyPool;
  if (latest.headers === undefined) delete result.headers;
  else result.headers = latest.headers;
  if (latest.awsAccessKeyId === undefined) delete result.awsAccessKeyId;
  else result.awsAccessKeyId = latest.awsAccessKeyId;
  if (latest.awsSecretAccessKey === undefined) delete result.awsSecretAccessKey;
  else result.awsSecretAccessKey = latest.awsSecretAccessKey;
  if (latest.awsSessionToken === undefined) delete result.awsSessionToken;
  else result.awsSessionToken = latest.awsSessionToken;
  if (latest.credentialRef === undefined) delete result.credentialRef;
  else result.credentialRef = latest.credentialRef;
  return result;
}

let nonSecretPatchQueue: Promise<void> = Promise.resolve();

export async function applyNonSecretConfigPatch(
  rawBody: unknown,
  config: OcxConfig,
): Promise<NonSecretPatchResult> {
  const result = nonSecretPatchQueue.then(() =>
    applyNonSecretConfigPatchInner(rawBody, config),
  );
  nonSecretPatchQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function applyNonSecretConfigPatchInner(
  rawBody: unknown,
  config: OcxConfig,
): Promise<NonSecretPatchResult> {
  if (!isPlainRecord(rawBody)) {
    return fail("invalid_payload", "body must be a JSON object");
  }

  for (const key of Object.keys(rawBody)) {
    if (TOP_LEVEL_SECRET_KEYS.has(key)) {
      return fail(
        "secret_field_forbidden",
        `secret field "${key}" cannot be edited via JSON patch`,
        { field: key, key },
      );
    }
    if (
      !TOP_LEVEL_EDITABLE_KEYS.has(key) &&
      !TOP_LEVEL_READONLY_DTO_KEYS.has(key)
    ) {
      return fail("unknown_field", `unknown top-level config field "${key}"`, {
        field: key,
        key,
      });
    }
  }

  // Allow read-only top-level DTO fields echoed verbatim from GET /api/config,
  // but reject attempts to mutate runtime listener settings.
  if (Object.hasOwn(rawBody, "port")) {
    if (typeof rawBody.port !== "number" || rawBody.port !== config.port) {
      return fail(
        "read_only_field",
        'field "port" is read-only and cannot be changed via JSON patch',
        { field: "port", key: "port" },
      );
    }
  }
  if (Object.hasOwn(rawBody, "hostname")) {
    const currentHost = config.hostname ?? "127.0.0.1";
    if (
      typeof rawBody.hostname !== "string" ||
      rawBody.hostname.trim() !== currentHost
    ) {
      return fail(
        "read_only_field",
        'field "hostname" is read-only and cannot be changed via JSON patch',
        { field: "hostname", key: "hostname" },
      );
    }
  }

  let defaultProviderValidationRequired = false;
  let nextDefaultProvider = config.defaultProvider;
  if (Object.hasOwn(rawBody, "defaultProvider")) {
    if (
      typeof rawBody.defaultProvider !== "string" ||
      !rawBody.defaultProvider.trim()
    ) {
      return fail(
        "invalid_field_type",
        "defaultProvider must be a non-empty string",
        { field: "defaultProvider" },
      );
    }
    nextDefaultProvider = rawBody.defaultProvider.trim();
    defaultProviderValidationRequired =
      nextDefaultProvider !== config.defaultProvider;
  }

  let nextCodexAutoStart = config.codexAutoStart;
  let codexAutoStartChanged = false;
  if (Object.hasOwn(rawBody, "codexAutoStart")) {
    if (typeof rawBody.codexAutoStart !== "boolean") {
      return fail("invalid_field_type", "codexAutoStart must be a boolean", {
        field: "codexAutoStart",
      });
    }
    if (rawBody.codexAutoStart !== codexAutoStartEnabled(config)) {
      nextCodexAutoStart = rawBody.codexAutoStart;
      codexAutoStartChanged = true;
    }
  }

  let nextWebsockets = config.websockets;
  if (Object.hasOwn(rawBody, "websockets")) {
    if (rawBody.websockets === null) {
      nextWebsockets = undefined;
    } else if (typeof rawBody.websockets === "boolean") {
      nextWebsockets = rawBody.websockets;
    } else {
      return fail(
        "invalid_field_type",
        "websockets must be a boolean or null",
        { field: "websockets" },
      );
    }
  }

  // Clone current providers map so all validation runs before any mutation.
  const nextProviders: Record<string, OcxProviderConfig> = {};
  for (const [name, provider] of Object.entries(config.providers)) {
    nextProviders[name] = { ...provider };
  }

  const changedProviders = new Set<string>();
  const addedProviders = new Set<string>();
  const providerPresenceAtStart = new Map<string, boolean>();
  const providerNonSecretAtStart = new Map<string, string | null>();
  const providersNeedingFullValidation = new Set<string>();
  const providersNeedingFallbackCheck = new Map<string, unknown>();
  const fallbackProviderDependencies = new Set<string>();

  if (Object.hasOwn(rawBody, "providers")) {
    if (!isPlainRecord(rawBody.providers)) {
      return fail(
        "invalid_field_type",
        "providers must be a plain JSON object",
        { field: "providers" },
      );
    }

    for (const [rawName, rawPatch] of Object.entries(rawBody.providers)) {
      const name = rawName.trim();
      if (!name || name !== rawName || !isValidProviderName(name)) {
        return fail(
          "invalid_provider_name",
          `provider name "${rawName}" must use letters, numbers, dot, underscore, or hyphen and cannot be a reserved object key`,
          { field: `providers.${rawName}` },
        );
      }
      if (!isPlainRecord(rawPatch)) {
        return fail(
          "invalid_field_type",
          `providers.${name} must be a plain JSON object`,
          { field: `providers.${name}` },
        );
      }

      const existing = hasOwnProvider(config.providers, name)
        ? config.providers[name]!
        : undefined;
      const isNew = !existing;
      providerPresenceAtStart.set(name, !isNew);
      providerNonSecretAtStart.set(
        name,
        existing ? nonSecretProviderFingerprint(existing) : null,
      );

      // Reject secret and unknown keys first so the error is always specific.
      for (const key of Object.keys(rawPatch)) {
        if (PROVIDER_SECRET_KEYS.has(key)) {
          return fail(
            "secret_field_forbidden",
            `secret field "${key}" on provider "${name}" cannot be edited in JSON`,
            { field: `providers.${name}.${key}`, key },
          );
        }
        if (key === "credentialRef") {
          const incomingRef = rawPatch.credentialRef;
          if (!existing || incomingRef !== existing.credentialRef) {
            return fail(
              "secret_field_forbidden",
              `credential field "credentialRef" on provider "${name}" cannot be edited in JSON`,
              {
                field: `providers.${name}.credentialRef`,
                key: "credentialRef",
              },
            );
          }
          continue;
        }
        if (
          !PROVIDER_EDITABLE_KEYS.has(key) &&
          !PROVIDER_READONLY_DTO_KEYS.has(key)
        ) {
          return fail(
            "unknown_field",
            `unknown field "${key}" on provider "${name}"`,
            { field: `providers.${name}.${key}`, key },
          );
        }
      }

      if (isNew) {
        const namespaceCollision = codexAccountNamespaceProviderCollisionError(
          config.codexAccountNamespaces,
          name,
        );
        if (namespaceCollision) {
          return fail("namespace_collision", namespaceCollision, {
            field: `providers.${name}`,
          });
        }
      }

      // Start from a shallow copy of existing so apiKey, apiKeyPool, headers,
      // credentialRef, aws* and internal fields are always preserved verbatim.
      const next: OcxProviderConfig = existing
        ? { ...existing }
        : ({ adapter: "", baseUrl: "" } as OcxProviderConfig);
      const changedFields = new Set<string>();
      if (Object.hasOwn(rawPatch, "adapter")) {
        if (typeof rawPatch.adapter !== "string" || !rawPatch.adapter.trim()) {
          return fail(
            "invalid_field_type",
            `providers.${name}.adapter must be a non-empty string`,
            { field: `providers.${name}.adapter` },
          );
        }
        const trimmed = rawPatch.adapter.trim();
        if (trimmed !== next.adapter) {
          next.adapter = trimmed;
          changedFields.add("adapter");
        }
      }

      if (Object.hasOwn(rawPatch, "baseUrl")) {
        if (typeof rawPatch.baseUrl !== "string" || !rawPatch.baseUrl.trim()) {
          return fail(
            "invalid_field_type",
            `providers.${name}.baseUrl must be a non-empty string`,
            { field: `providers.${name}.baseUrl` },
          );
        }
        const trimmed = rawPatch.baseUrl.trim();
        const matchesExisting =
          existing &&
          (trimmed === existing.baseUrl ||
            trimmed === publicProviderBaseUrl(existing.baseUrl));
        if (!matchesExisting) {
          next.baseUrl = trimmed;
          changedFields.add("baseUrl");
        }
      }

      if (Object.hasOwn(rawPatch, "defaultModel")) {
        if (
          rawPatch.defaultModel !== null &&
          typeof rawPatch.defaultModel !== "string"
        ) {
          return fail(
            "invalid_field_type",
            `providers.${name}.defaultModel must be a string or null`,
            { field: `providers.${name}.defaultModel` },
          );
        }
        const normalized =
          typeof rawPatch.defaultModel === "string"
            ? rawPatch.defaultModel.trim() || undefined
            : undefined;
        if (normalized !== next.defaultModel) {
          if (normalized === undefined) delete next.defaultModel;
          else next.defaultModel = normalized;
          changedFields.add("defaultModel");
        }
      }

      for (const field of BOOLEAN_PROVIDER_FIELDS) {
        if (!Object.hasOwn(rawPatch, field)) continue;
        const val = rawPatch[field];
        if (val === null) {
          if (next[field] !== undefined) {
            delete next[field];
            changedFields.add(field);
          }
          continue;
        }
        if (typeof val !== "boolean") {
          return fail(
            "invalid_field_type",
            `providers.${name}.${field} must be a boolean`,
            { field: `providers.${name}.${field}` },
          );
        }
        if (val !== next[field]) {
          next[field] = val;
          changedFields.add(field);
        }
      }

      if (changedFields.has("disabled")) {
        defaultProviderValidationRequired = true;
      }

      if (Object.hasOwn(rawPatch, "authMode")) {
        const val = rawPatch.authMode;
        if (val === null || val === "") {
          if (next.authMode !== undefined) {
            delete next.authMode;
            changedFields.add("authMode");
          }
        } else if (
          val === "key" ||
          val === "forward" ||
          val === "oauth" ||
          val === "local"
        ) {
          if (val !== next.authMode) {
            next.authMode = val;
            changedFields.add("authMode");
          }
        } else {
          return fail(
            "invalid_field_type",
            `providers.${name}.authMode must be key, forward, oauth, local, or empty`,
            { field: `providers.${name}.authMode` },
          );
        }
      }

      if (Object.hasOwn(rawPatch, "apiKeyTransport")) {
        const val = rawPatch.apiKeyTransport;
        if (val === null || val === "") {
          if (next.apiKeyTransport !== undefined) {
            delete next.apiKeyTransport;
            changedFields.add("apiKeyTransport");
          }
        } else if (val === "x-api-key" || val === "bearer") {
          if (val !== next.apiKeyTransport) {
            next.apiKeyTransport = val;
            changedFields.add("apiKeyTransport");
          }
        } else {
          return fail(
            "invalid_field_type",
            `providers.${name}.apiKeyTransport must be x-api-key, bearer, or empty`,
            { field: `providers.${name}.apiKeyTransport` },
          );
        }
      }

      if (Object.hasOwn(rawPatch, "note")) {
        const val = rawPatch.note;
        if (val !== null && typeof val !== "string") {
          return fail(
            "invalid_field_type",
            `providers.${name}.note must be a string or null`,
            { field: `providers.${name}.note` },
          );
        }
        const normalized =
          typeof val === "string" ? val.trim() || undefined : undefined;
        const registryNote = getProviderRegistryEntry(name)?.note?.trim();
        const echoesRegistryNote =
          existing &&
          existing.note === undefined &&
          normalized !== undefined &&
          normalized === registryNote;
        if (!echoesRegistryNote && normalized !== next.note) {
          if (normalized === undefined) delete next.note;
          else next.note = normalized;
          changedFields.add("note");
        }
      }

      if (Object.hasOwn(rawPatch, "codexAccountMode")) {
        const val = rawPatch.codexAccountMode;
        if (val !== "pool" && val !== "direct") {
          return fail(
            "invalid_field_type",
            `providers.${name}.codexAccountMode must be pool or direct`,
            { field: `providers.${name}.codexAccountMode` },
          );
        }
        const effectiveExisting = existing
          ? providerCodexAccountMode(name, existing)
          : undefined;
        if (val !== effectiveExisting) {
          next.codexAccountMode = val;
          changedFields.add("codexAccountMode");
        }
      }

      for (const field of STRING_ARRAY_PROVIDER_FIELDS) {
        if (!Object.hasOwn(rawPatch, field)) continue;
        const val = rawPatch[field];
        if (val === null) {
          if (next[field] !== undefined) {
            delete next[field];
            changedFields.add(field);
          }
          continue;
        }
        if (!isStringArray(val)) {
          return fail(
            "invalid_field_type",
            `providers.${name}.${field} must be an array of non-empty strings`,
            { field: `providers.${name}.${field}` },
          );
        }
        const normalized = normalizeStringArray(val);
        if (!jsonEqual(normalized, next[field])) {
          next[field] = normalized;
          changedFields.add(field);
        }
      }

      for (const field of POSITIVE_INT_PROVIDER_FIELDS) {
        if (!Object.hasOwn(rawPatch, field)) continue;
        const val = rawPatch[field];
        if (val === null) {
          if (next[field] !== undefined) {
            delete next[field];
            changedFields.add(field);
          }
          continue;
        }
        if (!isPositiveInt(val)) {
          return fail(
            "invalid_field_type",
            `providers.${name}.${field} must be a positive integer`,
            { field: `providers.${name}.${field}` },
          );
        }
        if (val !== next[field]) {
          next[field] = val;
          changedFields.add(field);
        }
      }

      for (const field of POSITIVE_INT_RECORD_PROVIDER_FIELDS) {
        if (!Object.hasOwn(rawPatch, field)) continue;
        const val = rawPatch[field];
        if (val === null) {
          if (next[field] !== undefined) {
            delete next[field];
            changedFields.add(field);
          }
          continue;
        }
        if (!isPositiveIntRecord(val)) {
          return fail(
            "invalid_field_type",
            `providers.${name}.${field} must be a map of model names to positive integers`,
            { field: `providers.${name}.${field}` },
          );
        }
        const normalized = normalizeStringKeyRecord(val);
        if (!normalized) {
          return fail(
            "invalid_field_type",
            `providers.${name}.${field} contains duplicate or reserved model names after trimming`,
            { field: `providers.${name}.${field}` },
          );
        }
        if (!jsonEqual(normalized, next[field])) {
          next[field] = normalized;
          changedFields.add(field);
        }
      }

      if (Object.hasOwn(rawPatch, "modelReasoningEfforts")) {
        const val = rawPatch.modelReasoningEfforts;
        if (val === null) {
          if (next.modelReasoningEfforts !== undefined) {
            delete next.modelReasoningEfforts;
            changedFields.add("modelReasoningEfforts");
          }
        } else if (!isStringArrayRecord(val)) {
          return fail(
            "invalid_field_type",
            `providers.${name}.modelReasoningEfforts must be a map of model names to string arrays`,
            { field: `providers.${name}.modelReasoningEfforts` },
          );
        } else {
          const normalized = normalizeStringArrayRecord(val);
          if (!normalized) {
            return fail(
              "invalid_field_type",
              `providers.${name}.modelReasoningEfforts contains duplicate or reserved model names after trimming`,
              { field: `providers.${name}.modelReasoningEfforts` },
            );
          }
          if (!jsonEqual(normalized, next.modelReasoningEfforts)) {
            next.modelReasoningEfforts = normalized;
            changedFields.add("modelReasoningEfforts");
          }
        }
      }

      if (Object.hasOwn(rawPatch, "openRouterRouting")) {
        const val = rawPatch.openRouterRouting;
        if (val === null) {
          if (next.openRouterRouting !== undefined) {
            delete next.openRouterRouting;
            changedFields.add("openRouterRouting");
          }
        } else if (!isPlainRecord(val)) {
          return fail(
            "invalid_field_type",
            `providers.${name}.openRouterRouting must be an object or null`,
            { field: `providers.${name}.openRouterRouting` },
          );
        } else if (!jsonEqual(val, next.openRouterRouting)) {
          next.openRouterRouting = val as OpenRouterProviderRouting;
          changedFields.add("openRouterRouting");
        }
      }

      if (Object.hasOwn(rawPatch, "modelOpenRouterRouting")) {
        const val = rawPatch.modelOpenRouterRouting;
        if (val === null) {
          if (next.modelOpenRouterRouting !== undefined) {
            delete next.modelOpenRouterRouting;
            changedFields.add("modelOpenRouterRouting");
          }
        } else if (
          !isPlainRecord(val) ||
          Object.values(val).some((entry) => !isPlainRecord(entry))
        ) {
          return fail(
            "invalid_field_type",
            `providers.${name}.modelOpenRouterRouting must be a map of model names to objects`,
            { field: `providers.${name}.modelOpenRouterRouting` },
          );
        } else {
          const normalized = normalizeStringKeyRecord(
            val as Record<string, OpenRouterProviderRouting>,
          );
          if (!normalized) {
            return fail(
              "invalid_field_type",
              `providers.${name}.modelOpenRouterRouting contains duplicate or reserved model names after trimming`,
              { field: `providers.${name}.modelOpenRouterRouting` },
            );
          }
          if (!jsonEqual(normalized, next.modelOpenRouterRouting)) {
            next.modelOpenRouterRouting = normalized;
            changedFields.add("modelOpenRouterRouting");
          }
        }
      }

      if (Object.hasOwn(rawPatch, "fallback")) {
        providersNeedingFallbackCheck.set(name, rawPatch.fallback);
      }

      if (isNew) {
        if (!next.adapter || !next.baseUrl) {
          return fail(
            "invalid_provider_config",
            `new provider "${name}" requires both adapter and baseUrl`,
            { field: `providers.${name}` },
          );
        }
        addedProviders.add(name);
        changedProviders.add(name);
        providersNeedingFullValidation.add(name);
      } else if (changedFields.size > 0) {
        changedProviders.add(name);
        const nonDisabledChanged = [...changedFields].some(
          (field) => field !== "disabled",
        );
        const reenablingProvider =
          changedFields.has("disabled") && next.disabled !== true;
        if (nonDisabledChanged || reenablingProvider) {
          providersNeedingFullValidation.add(name);
        }
      }

      nextProviders[name] = next;
    }
  }

  // Second pass: validate fallback targets against the merged providers map.
  for (const [name, rawFallback] of providersNeedingFallbackCheck.entries()) {
    const fallbackError = providerFallbackError(
      name,
      rawFallback,
      nextProviders,
    );
    if (fallbackError) {
      return fail("invalid_provider_config", fallbackError, {
        field: `providers.${name}.fallback`,
      });
    }
    const targets: OcxComboTarget[] = Array.isArray(rawFallback)
      ? (rawFallback as { provider: string; model: string }[]).map(
          (target) => ({
            provider: target.provider.trim(),
            model: target.model.trim(),
          }),
        )
      : [];
    for (const target of targets) {
      fallbackProviderDependencies.add(target.provider);
    }
    const targetProvider = nextProviders[name]!;
    if (targets.length > 0) {
      if (!jsonEqual(targets, targetProvider.fallback)) {
        targetProvider.fallback = targets;
        changedProviders.add(name);
      }
    } else if (targetProvider.fallback !== undefined) {
      delete targetProvider.fallback;
      changedProviders.add(name);
    }
  }

  // Validate defaultProvider against the merged providers map.
  if (
    defaultProviderValidationRequired &&
    (!hasOwnProvider(nextProviders, nextDefaultProvider) ||
      nextProviders[nextDefaultProvider]?.disabled === true)
  ) {
    return fail(
      "invalid_default_provider",
      `defaultProvider "${nextDefaultProvider}" must reference an enabled configured provider`,
      { field: "defaultProvider" },
    );
  }

  const defaultProviderAtStart = config.defaultProvider;

  // Run provider config validation + DNS-resolved SSRF checks for added/modified providers.
  for (const name of providersNeedingFullValidation) {
    const prov = nextProviders[name]!;
    const providerError = providerManagementConfigError(name, prov);
    if (providerError) {
      return fail("invalid_provider_config", providerError, {
        field: `providers.${name}`,
      });
    }
    const allowBenchmarkAddresses =
      name === "openai" && isCanonicalOpenAiForwardProvider(prov);
    const resolvedError = await providerDestinationResolvedError(name, prov, {
      allowBenchmarkAddresses,
    });
    if (resolvedError) {
      return fail("invalid_provider_destination", resolvedError, {
        field: `providers.${name}.baseUrl`,
      });
    }
    if (addedProviders.has(name)) {
      enrichProviderFromCatalog(name, prov);
      nextProviders[name] = stripRegistryOnlyStaticHeaders(name, prov);
    }
  }

  // Commit atomically to live in-memory config and persist. Validation can
  // await DNS/SSRF resolution, so copy credential-bearing fields back from the
  // latest live provider object immediately before committing the non-secret
  // patch; key rotation/removal during validation must not be undone.
  const originalDefaultProvider = config.defaultProvider;
  const originalCodexAutoStart = config.codexAutoStart;
  const hadCodexAutoStart = Object.hasOwn(config, "codexAutoStart");
  const originalWebsockets = config.websockets;
  const hadWebsockets = Object.hasOwn(config, "websockets");
  const originalProviders = new Map<
    string,
    { present: boolean; value?: OcxProviderConfig }
  >();
  for (const name of changedProviders) {
    originalProviders.set(
      name,
      hasOwnProvider(config.providers, name)
        ? { present: true, value: config.providers[name] }
        : { present: false },
    );
  }

  for (const name of changedProviders) {
    const currentlyPresent = hasOwnProvider(config.providers, name);
    if (currentlyPresent !== providerPresenceAtStart.get(name)) {
      return fail(
        "concurrent_provider_conflict",
        `provider "${name}" was ${currentlyPresent ? "created" : "deleted"} while the patch was being validated`,
        { field: `providers.${name}` },
      );
    }
    const initialNonSecret = providerNonSecretAtStart.get(name);
    if (
      currentlyPresent &&
      initialNonSecret !== null &&
      nonSecretProviderFingerprint(config.providers[name]!) !== initialNonSecret
    ) {
      return fail(
        "concurrent_provider_conflict",
        `provider "${name}" non-secret configuration changed while the patch was being validated`,
        { field: `providers.${name}` },
      );
    }
  }

  if (
    config.defaultProvider !== defaultProviderAtStart &&
    (Object.hasOwn(rawBody, "defaultProvider") ||
      changedProviders.has(config.defaultProvider))
  ) {
    return fail(
      "concurrent_provider_conflict",
      "defaultProvider changed while the patch was being validated",
      { field: "defaultProvider" },
    );
  }

  const providersAtCommit: Record<string, OcxProviderConfig> = {
    ...config.providers,
  };
  for (const name of changedProviders) {
    providersAtCommit[name] = nextProviders[name]!;
  }
  if (
    defaultProviderValidationRequired &&
    (!hasOwnProvider(providersAtCommit, nextDefaultProvider) ||
      providersAtCommit[nextDefaultProvider]?.disabled === true)
  ) {
    return fail(
      "concurrent_provider_conflict",
      `defaultProvider target "${nextDefaultProvider}" became unavailable while the patch was being validated`,
      { field: "defaultProvider" },
    );
  }
  for (const name of fallbackProviderDependencies) {
    if (!hasOwnProvider(providersAtCommit, name)) {
      return fail(
        "concurrent_provider_conflict",
        `fallback target provider "${name}" became unavailable while the patch was being validated`,
        { field: `providers.${name}` },
      );
    }
  }

  const defaultProviderChanged =
    Object.hasOwn(rawBody, "defaultProvider") &&
    nextDefaultProvider !== originalDefaultProvider;
  if (defaultProviderChanged) {
    config.defaultProvider = nextDefaultProvider;
  }
  if (codexAutoStartChanged) {
    config.codexAutoStart = nextCodexAutoStart;
  }
  const websocketsChanged =
    Object.hasOwn(rawBody, "websockets") &&
    !jsonEqual(nextWebsockets, originalWebsockets);
  if (websocketsChanged) {
    if (nextWebsockets === undefined) delete config.websockets;
    else config.websockets = nextWebsockets;
  }
  for (const name of changedProviders) {
    if (addedProviders.has(name)) {
      clearProviderCapCooldown(config, name);
    }
    const latest = hasOwnProvider(config.providers, name)
      ? config.providers[name]!
      : undefined;
    config.providers[name] = latest
      ? preserveLatestProviderSecrets(nextProviders[name]!, latest)
      : nextProviders[name]!;
  }

  try {
    saveConfigPreservingClaudeCode(config);
  } catch (error) {
    config.defaultProvider = originalDefaultProvider;
    if (hadCodexAutoStart) config.codexAutoStart = originalCodexAutoStart;
    else delete config.codexAutoStart;
    if (hadWebsockets) config.websockets = originalWebsockets;
    else delete config.websockets;
    for (const [name, previous] of originalProviders) {
      if (previous.present) config.providers[name] = previous.value!;
      else delete config.providers[name];
    }
    throw error;
  }

  for (const name of changedProviders) {
    clearModelCache(name);
  }
  if (codexAutoStartChanged) {
    invalidateStartupHealthCache();
  }

  return {
    ok: true,
    config: safeConfigDTO(config),
    changedProviders: [...changedProviders],
  };
}
