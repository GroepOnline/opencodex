import { codexAccountNamespaceProviderCollisionError } from "../../codex/account-namespace-match";
import { clearModelCache } from "../../codex/model-cache";
import {
  hasOwnProvider,
  isValidProviderName,
  saveConfigPreservingClaudeCode,
} from "../../config";
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { releaseProviderCooldownDisableOwnership } from "../../providers/cap-cooldown";
import { providerFallbackError } from "../../providers/fallback";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import {
  getProviderRegistryEntry,
  providerMatchesRegistryTransport,
} from "../../providers/registry";
import type {
  CodexAccountMode,
  OcxConfig,
  OcxProviderConfig,
  OpenRouterProviderRouting,
} from "../../types";
import {
  jsonResponse,
  providerManagementConfigError,
  safeConfigDTO,
} from "../auth-cors";
import { invalidateStartupHealthCache } from "../startup-health-cache";
import type { ManagementContext } from "./context";
import { isPlainRecord } from "./shared";

const TOP_LEVEL_SECRET_KEYS = new Set([
  "claudeCode",
  "apiKey",
  "apiKeyPool",
  "headers",
]);

const TOP_LEVEL_READONLY_KEYS = new Set([
  "port",
  "hostname",
  "websockets",
  "budgets",
  "inlineProviderSecrets",
  "providerCooldowns",
]);

const TOP_LEVEL_MUTABLE_KEYS = new Set([
  "defaultProvider",
  "codexAutoStart",
  "providers",
]);

const PROVIDER_SECRET_KEYS = new Set([
  "apiKey",
  "apiKeyPool",
  "headers",
  "claudeCode",
  "awsAccessKeyId",
  "awsSecretAccessKey",
  "awsSessionToken",
]);

const PROVIDER_READONLY_KEYS = new Set([
  "hasApiKey",
  "hasHeaders",
  "credentialSource",
  "keyPoolCount",
]);

const PROVIDER_BOOLEAN_KEYS = [
  "disabled",
  "allowPrivateNetwork",
  "keyOptional",
  "freeTier",
  "liveModels",
  "escapeBuiltinToolNames",
] as const;

const PROVIDER_STRING_ARRAY_KEYS = [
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

const PROVIDER_ALLOWED_KEYS = new Set<string>([
  "adapter",
  "baseUrl",
  "defaultModel",
  "authMode",
  "apiKeyTransport",
  "credentialRef",
  "note",
  "codexAccountMode",
  "fallback",
  "contextWindow",
  "modelContextWindows",
  "defaultMaxOutputTokens",
  "modelMaxOutputTokens",
  "openRouterRouting",
  "modelOpenRouterRouting",
  "modelReasoningEfforts",
  ...PROVIDER_BOOLEAN_KEYS,
  ...PROVIDER_STRING_ARRAY_KEYS,
]);

type PatchFailure = { status: 400 | 409; error: string };

interface MergedProviderResult {
  next: OcxProviderConfig;
  changed: boolean;
  disabledChanged: boolean;
  disabledOnlyChange: boolean;
  fallbackRaw?: unknown;
  hasFallbackPatch: boolean;
}

function fail(error: string, status: 400 | 409 = 400): PatchFailure {
  return { status, error };
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function parseNonEmptyStringArray(
  value: unknown,
  field: string,
): string[] | PatchFailure {
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || !item.trim())
  ) {
    return fail(`${field} must be an array of non-empty strings`);
  }
  return [...new Set(value.map((item) => item.trim()))];
}

function parsePositiveIntRecord(
  value: unknown,
  field: string,
): Record<string, number> | PatchFailure {
  if (!isPlainRecord(value)) {
    return fail(`${field} must be a plain object`);
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value)) {
    if (!isPositiveInteger(v)) {
      return fail(`${field}.${k} must be a positive integer`);
    }
    out[k] = v;
  }
  return out;
}

function parseModelReasoningEfforts(
  value: unknown,
): Record<string, string[]> | PatchFailure {
  if (!isPlainRecord(value)) {
    return fail("modelReasoningEfforts must be a plain object");
  }
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(value)) {
    if (
      !Array.isArray(v) ||
      v.some((item) => typeof item !== "string" || !item.trim())
    ) {
      return fail(
        `modelReasoningEfforts.${k} must be an array of non-empty strings`,
      );
    }
    out[k] = [...new Set(v.map((item) => item.trim()))];
  }
  return out;
}

function isPatchFailure(value: unknown): value is PatchFailure {
  return (
    isPlainRecord(value) &&
    (value.status === 400 || value.status === 409) &&
    typeof value.error === "string"
  );
}

function validateTopLevelKeys(
  raw: Record<string, unknown>,
): PatchFailure | null {
  for (const key of Object.keys(raw)) {
    if (TOP_LEVEL_SECRET_KEYS.has(key)) {
      return fail(`secret field "${key}" cannot be patched via /api/config`);
    }
    if (TOP_LEVEL_READONLY_KEYS.has(key)) continue;
    if (!TOP_LEVEL_MUTABLE_KEYS.has(key)) {
      return fail(`unrecognized config field "${key}"`);
    }
  }
  if (
    Object.hasOwn(raw, "codexAutoStart") &&
    typeof raw.codexAutoStart !== "boolean"
  ) {
    return fail("codexAutoStart must be a boolean");
  }
  if (Object.hasOwn(raw, "defaultProvider")) {
    if (
      typeof raw.defaultProvider !== "string" ||
      !raw.defaultProvider.trim()
    ) {
      return fail("defaultProvider must be a non-empty string");
    }
  }
  if (Object.hasOwn(raw, "providers") && !isPlainRecord(raw.providers)) {
    return fail("providers must be a plain object");
  }
  return null;
}

function applyProviderScalarFields(
  name: string,
  rawPatch: Record<string, unknown>,
  existing: OcxProviderConfig | undefined,
  next: OcxProviderConfig,
): PatchFailure | null {
  if (Object.hasOwn(rawPatch, "adapter")) {
    if (typeof rawPatch.adapter !== "string" || !rawPatch.adapter.trim()) {
      return fail(`provider ${name} adapter must be a non-empty string`);
    }
    next.adapter = rawPatch.adapter.trim();
  }
  if (Object.hasOwn(rawPatch, "baseUrl")) {
    if (typeof rawPatch.baseUrl !== "string" || !rawPatch.baseUrl.trim()) {
      return fail(`provider ${name} baseUrl must be a non-empty string`);
    }
    next.baseUrl = rawPatch.baseUrl.trim();
  }
  if (Object.hasOwn(rawPatch, "defaultModel")) {
    if (typeof rawPatch.defaultModel !== "string") {
      return fail(`provider ${name} defaultModel must be a string`);
    }
    const dm = rawPatch.defaultModel.trim();
    if (dm) next.defaultModel = dm;
    else delete next.defaultModel;
  }
  if (Object.hasOwn(rawPatch, "credentialRef")) {
    if (typeof rawPatch.credentialRef !== "string") {
      return fail(`provider ${name} credentialRef must be a string`);
    }
    const ref = rawPatch.credentialRef.trim();
    if (ref) next.credentialRef = ref;
    else delete next.credentialRef;
  }
  if (Object.hasOwn(rawPatch, "note")) {
    if (typeof rawPatch.note !== "string") {
      return fail(`provider ${name} note must be a string`);
    }
    const trimmed = rawPatch.note.trim();
    const registryNote =
      existing && providerMatchesRegistryTransport(name, existing)
        ? getProviderRegistryEntry(name)?.note?.trim()
        : undefined;
    const isEchoedRegistryNote =
      existing?.note === undefined &&
      registryNote !== undefined &&
      trimmed === registryNote;
    if (!isEchoedRegistryNote) {
      if (trimmed) next.note = trimmed;
      else delete next.note;
    }
  }
  return null;
}

function applyProviderEnumFields(
  name: string,
  rawPatch: Record<string, unknown>,
  next: OcxProviderConfig,
): PatchFailure | null {
  if (Object.hasOwn(rawPatch, "authMode")) {
    if (typeof rawPatch.authMode !== "string") {
      return fail(`provider ${name} authMode must be a string`);
    }
    const mode = rawPatch.authMode.trim();
    if (
      mode === "key" ||
      mode === "forward" ||
      mode === "oauth" ||
      mode === "local"
    ) {
      next.authMode = mode;
    } else if (mode === "") {
      delete next.authMode;
    } else {
      return fail(
        `provider ${name} authMode must be key, forward, oauth, or local`,
      );
    }
  }
  if (Object.hasOwn(rawPatch, "apiKeyTransport")) {
    const transport = rawPatch.apiKeyTransport;
    if (transport === "x-api-key" || transport === "bearer") {
      next.apiKeyTransport = transport;
    } else if (transport === "") {
      delete next.apiKeyTransport;
    } else {
      return fail(
        `provider ${name} apiKeyTransport must be x-api-key, bearer, or empty to clear`,
      );
    }
  }
  if (Object.hasOwn(rawPatch, "codexAccountMode")) {
    const mode = rawPatch.codexAccountMode;
    if (mode !== "pool" && mode !== "direct") {
      return fail(`provider ${name} codexAccountMode must be pool or direct`);
    }
    next.codexAccountMode = mode as CodexAccountMode;
  }
  return null;
}

function applyProviderBooleanAndArrayFields(
  name: string,
  rawPatch: Record<string, unknown>,
  next: OcxProviderConfig,
): PatchFailure | null {
  for (const key of PROVIDER_BOOLEAN_KEYS) {
    if (!Object.hasOwn(rawPatch, key)) continue;
    const value = rawPatch[key];
    if (typeof value !== "boolean") {
      return fail(`provider ${name} ${key} must be a boolean`);
    }
    next[key] = value;
  }
  for (const key of PROVIDER_STRING_ARRAY_KEYS) {
    if (!Object.hasOwn(rawPatch, key)) continue;
    const parsed = parseNonEmptyStringArray(
      rawPatch[key],
      `provider ${name} ${key}`,
    );
    if (isPatchFailure(parsed)) return parsed;
    next[key] = parsed;
  }
  return null;
}

function applyProviderStructuredFields(
  name: string,
  rawPatch: Record<string, unknown>,
  next: OcxProviderConfig,
): PatchFailure | null {
  if (Object.hasOwn(rawPatch, "contextWindow")) {
    if (!isPositiveInteger(rawPatch.contextWindow)) {
      return fail(`provider ${name} contextWindow must be a positive integer`);
    }
    next.contextWindow = rawPatch.contextWindow;
  }
  if (Object.hasOwn(rawPatch, "defaultMaxOutputTokens")) {
    if (!isPositiveInteger(rawPatch.defaultMaxOutputTokens)) {
      return fail(
        `provider ${name} defaultMaxOutputTokens must be a positive integer`,
      );
    }
    next.defaultMaxOutputTokens = rawPatch.defaultMaxOutputTokens;
  }
  if (Object.hasOwn(rawPatch, "modelContextWindows")) {
    const parsed = parsePositiveIntRecord(
      rawPatch.modelContextWindows,
      `provider ${name} modelContextWindows`,
    );
    if (isPatchFailure(parsed)) return parsed;
    next.modelContextWindows = parsed;
  }
  if (Object.hasOwn(rawPatch, "modelMaxOutputTokens")) {
    const parsed = parsePositiveIntRecord(
      rawPatch.modelMaxOutputTokens,
      `provider ${name} modelMaxOutputTokens`,
    );
    if (isPatchFailure(parsed)) return parsed;
    next.modelMaxOutputTokens = parsed;
  }
  if (Object.hasOwn(rawPatch, "modelReasoningEfforts")) {
    const parsed = parseModelReasoningEfforts(rawPatch.modelReasoningEfforts);
    if (isPatchFailure(parsed)) return parsed;
    next.modelReasoningEfforts = parsed;
  }
  if (Object.hasOwn(rawPatch, "openRouterRouting")) {
    if (!isPlainRecord(rawPatch.openRouterRouting)) {
      return fail(`provider ${name} openRouterRouting must be a plain object`);
    }
    next.openRouterRouting =
      rawPatch.openRouterRouting as OpenRouterProviderRouting;
  }
  if (Object.hasOwn(rawPatch, "modelOpenRouterRouting")) {
    if (!isPlainRecord(rawPatch.modelOpenRouterRouting)) {
      return fail(
        `provider ${name} modelOpenRouterRouting must be a plain object`,
      );
    }
    next.modelOpenRouterRouting = rawPatch.modelOpenRouterRouting as Record<
      string,
      OpenRouterProviderRouting
    >;
  }
  return null;
}

function stableProviderSnapshot(provider: OcxProviderConfig): string {
  const entries = Object.entries(provider)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

function providerChangedIgnoringDisabled(
  existing: OcxProviderConfig | undefined,
  next: OcxProviderConfig,
): boolean {
  if (!existing) return true;
  const a: OcxProviderConfig = { ...existing };
  const b: OcxProviderConfig = { ...next };
  delete a.disabled;
  delete b.disabled;
  return stableProviderSnapshot(a) !== stableProviderSnapshot(b);
}

function mergeProviderPatch(
  name: string,
  rawPatch: unknown,
  existing: OcxProviderConfig | undefined,
): MergedProviderResult | PatchFailure {
  if (!isPlainRecord(rawPatch)) {
    return fail(`provider ${name} must be a plain object`);
  }
  for (const key of Object.keys(rawPatch)) {
    if (PROVIDER_SECRET_KEYS.has(key)) {
      return fail(
        `secret field "${key}" on provider ${name} cannot be patched via /api/config`,
      );
    }
    if (PROVIDER_READONLY_KEYS.has(key)) continue;
    if (!PROVIDER_ALLOWED_KEYS.has(key)) {
      return fail(`unrecognized field "${key}" on provider ${name}`);
    }
  }

  const next: OcxProviderConfig = existing
    ? { ...existing }
    : ({} as OcxProviderConfig);

  const scalarErr = applyProviderScalarFields(name, rawPatch, existing, next);
  if (scalarErr) return scalarErr;

  const enumErr = applyProviderEnumFields(name, rawPatch, next);
  if (enumErr) return enumErr;

  const boolArrayErr = applyProviderBooleanAndArrayFields(name, rawPatch, next);
  if (boolArrayErr) return boolArrayErr;

  const structuredErr = applyProviderStructuredFields(name, rawPatch, next);
  if (structuredErr) return structuredErr;

  const hasFallbackPatch = Object.hasOwn(rawPatch, "fallback");
  if (hasFallbackPatch) {
    if (
      rawPatch.fallback === null ||
      (Array.isArray(rawPatch.fallback) && rawPatch.fallback.length === 0)
    ) {
      delete next.fallback;
    } else if (Array.isArray(rawPatch.fallback)) {
      next.fallback = rawPatch.fallback as OcxProviderConfig["fallback"];
    }
  }

  if (name === "openai" && next.disabled === false) {
    delete next.disabled;
  }

  if (!existing && (!next.adapter || !next.baseUrl)) {
    return fail(`provider ${name} requires non-empty adapter and baseUrl`);
  }

  const disabledChanged =
    (existing?.disabled === true) !== (next.disabled === true);
  const nonDisabledChanged = providerChangedIgnoringDisabled(existing, next);
  const changed =
    !existing || hasFallbackPatch || disabledChanged || nonDisabledChanged;

  return {
    next,
    changed,
    disabledChanged,
    disabledOnlyChange:
      Boolean(existing) &&
      disabledChanged &&
      !nonDisabledChanged &&
      !hasFallbackPatch,
    fallbackRaw: hasFallbackPatch ? rawPatch.fallback : undefined,
    hasFallbackPatch,
  };
}

async function validateModifiedProviders(
  nextProviders: Record<string, OcxProviderConfig>,
  mergedEntries: Map<string, MergedProviderResult>,
): Promise<PatchFailure | null> {
  for (const [name, entry] of mergedEntries) {
    if (!entry.changed) continue;
    const next = nextProviders[name]!;

    if (entry.hasFallbackPatch) {
      const fallbackError = providerFallbackError(
        name,
        entry.fallbackRaw,
        nextProviders,
      );
      if (fallbackError) return fail(`provider ${name}: ${fallbackError}`);
      if (Array.isArray(entry.fallbackRaw) && entry.fallbackRaw.length > 0) {
        next.fallback = (
          entry.fallbackRaw as { provider: string; model: string }[]
        ).map((t) => ({
          provider: t.provider.trim(),
          model: t.model.trim(),
        }));
      } else {
        delete next.fallback;
      }
    }

    const skipShapeValidation =
      entry.disabledOnlyChange && next.disabled === true;
    if (!skipShapeValidation) {
      const providerError = providerManagementConfigError(name, next);
      if (providerError) return fail(providerError);
      const allowBenchmarkAddresses =
        name === "openai" && isCanonicalOpenAiForwardProvider(next);
      const resolvedError = await providerDestinationResolvedError(name, next, {
        allowBenchmarkAddresses,
      });
      if (resolvedError) return fail(resolvedError);
    }
  }
  return null;
}

export async function handleConfigPatch(
  ctx: ManagementContext,
  rawBody: unknown,
): Promise<Response> {
  if (!isPlainRecord(rawBody)) {
    return jsonResponse({ error: "body must be a JSON object" }, 400);
  }

  const topErr = validateTopLevelKeys(rawBody);
  if (topErr) return jsonResponse({ error: topErr.error }, topErr.status);

  const { config } = ctx;
  const nextProviders: Record<string, OcxProviderConfig> = {
    ...config.providers,
  };
  const mergedEntries = new Map<string, MergedProviderResult>();

  if (isPlainRecord(rawBody.providers)) {
    for (const [rawName, rawPatch] of Object.entries(rawBody.providers)) {
      const name = rawName.trim();
      if (!name || name !== rawName || !isValidProviderName(name)) {
        return jsonResponse(
          {
            error:
              "provider name must use letters, numbers, dot, underscore, or hyphen and cannot be a reserved object key",
          },
          400,
        );
      }
      const namespaceCollision = codexAccountNamespaceProviderCollisionError(
        config.codexAccountNamespaces,
        name,
      );
      if (namespaceCollision) {
        return jsonResponse({ error: namespaceCollision }, 409);
      }
      const existing = hasOwnProvider(config.providers, name)
        ? config.providers[name]
        : undefined;
      const merged = mergeProviderPatch(name, rawPatch, existing);
      if (isPatchFailure(merged)) {
        return jsonResponse({ error: merged.error }, merged.status);
      }
      nextProviders[name] = merged.next;
      mergedEntries.set(name, merged);
    }
  }

  const nextDefaultProvider = Object.hasOwn(rawBody, "defaultProvider")
    ? (rawBody.defaultProvider as string).trim()
    : config.defaultProvider;

  if (
    Object.hasOwn(rawBody, "defaultProvider") ||
    Object.hasOwn(rawBody, "providers")
  ) {
    if (!hasOwnProvider(nextProviders, nextDefaultProvider)) {
      return jsonResponse(
        {
          error: `defaultProvider "${nextDefaultProvider}" is not configured`,
        },
        400,
      );
    }
    if (nextProviders[nextDefaultProvider]?.disabled === true) {
      return jsonResponse(
        {
          error:
            "cannot disable the default provider; set another default first",
        },
        400,
      );
    }
  }

  const validationErr = await validateModifiedProviders(
    nextProviders,
    mergedEntries,
  );
  if (validationErr) {
    return jsonResponse({ error: validationErr.error }, validationErr.status);
  }

  const codexAutoStartChanged =
    typeof rawBody.codexAutoStart === "boolean" &&
    config.codexAutoStart !== rawBody.codexAutoStart;

  if (typeof rawBody.codexAutoStart === "boolean") {
    config.codexAutoStart = rawBody.codexAutoStart;
  }
  if (Object.hasOwn(rawBody, "defaultProvider")) {
    config.defaultProvider = nextDefaultProvider;
  }

  const modifiedNames: string[] = [];
  for (const [name, entry] of mergedEntries) {
    if (!entry.changed) continue;
    config.providers[name] = nextProviders[name]!;
    if (entry.disabledChanged) {
      releaseProviderCooldownDisableOwnership(config, name);
    }
    modifiedNames.push(name);
  }

  saveConfigPreservingClaudeCode(config);
  for (const name of modifiedNames) {
    clearModelCache(name);
  }
  if (codexAutoStartChanged) {
    invalidateStartupHealthCache();
  }
  await ctx.refreshCodexCatalogBestEffort();
  return jsonResponse(safeConfigDTO(config));
}
