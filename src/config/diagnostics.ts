import { chmodSync, copyFileSync, existsSync, readFileSync } from "node:fs";
import * as z from "zod/v4";
import { isCodexReasoningEffort } from "../reasoning-effort";
import type { OcxClaudeCodeConfig, OcxConfig } from "../types";
import {
  applySchemaVersionDefault,
  getConfigPath,
  getDefaultConfig,
} from "./paths";
import { configSchema } from "./schemas";

const warnedConfigFallbacks = new Set<string>();

/**
 * The schema's `.catch(undefined)` silently degrades an invalid persisted
 * `streamMode` to "auto"; surface that once so a hand-edited typo (e.g.
 * "legacy_tee") is discoverable instead of silently changing stream shape.
 */
export function warnDegradedStreamMode(
  rawParsed: unknown,
  validated: OcxConfig,
): void {
  if (!rawParsed || typeof rawParsed !== "object") return;
  const raw = (rawParsed as Record<string, unknown>).streamMode;
  if (raw !== undefined && validated.streamMode === undefined) {
    process.stderr.write(
      `⚠️  config.json streamMode ${JSON.stringify(raw)} is invalid (expected "auto", "legacy-tee", or "eager-relay") — falling back to "auto"\n`,
    );
  }
}

/**
 * Companion to {@link warnDegradedStreamMode} for an unusable persisted `gatewayMode`.
 *
 * The schema degrades a typo to "local", which is the harmful direction here: a
 * client-only host would then bind the very port its upstream tunnel owns. Say so
 * once, at load and in `readConfigDiagnostics().warnings`.
 */
function degradedGatewayModeWarning(
  rawParsed: unknown,
  normalized: OcxConfig,
): string | null {
  if (!rawParsed || typeof rawParsed !== "object") return null;
  const raw = (rawParsed as Record<string, unknown>).gatewayMode;
  if (raw === undefined || normalized.gatewayMode !== undefined) return null;
  return `gatewayMode ${JSON.stringify(raw)} is invalid (expected "local" or "external") — this host keeps running its own gateway`;
}

export function warnDegradedGatewayMode(
  rawParsed: unknown,
  validated: OcxConfig,
): void {
  const warning = degradedGatewayModeWarning(rawParsed, validated);
  if (warning) process.stderr.write(`⚠️  config.json ${warning}\n`);
}

/**
 * Companion to {@link warnDegradedStreamMode} for a blank persisted `hostname`. The bind
 * falls back to loopback, which is the safe direction but not what the file asked for —
 * say so once instead of silently ignoring the field.
 */
export function warnDegradedHostname(
  rawParsed: unknown,
  validated: OcxConfig,
): void {
  if (!rawParsed || typeof rawParsed !== "object") return;
  const raw = (rawParsed as Record<string, unknown>).hostname;
  if (raw !== undefined && validated.hostname === undefined) {
    process.stderr.write(
      `⚠️  config.json hostname ${JSON.stringify(raw)} is not a usable bind address — falling back to 127.0.0.1\n`,
    );
  }
}

const CLAUDE_SUBAGENT_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

function isClaudeSubagentEffort(
  value: unknown,
): value is NonNullable<OcxClaudeCodeConfig["subagentEffort"]> {
  return (
    typeof value === "string" &&
    CLAUDE_SUBAGENT_EFFORTS.includes(
      value as (typeof CLAUDE_SUBAGENT_EFFORTS)[number],
    )
  );
}

function rawConfigRecord(rawParsed: unknown): Record<string, unknown> | null {
  return rawParsed !== null &&
    typeof rawParsed === "object" &&
    !Array.isArray(rawParsed)
    ? (rawParsed as Record<string, unknown>)
    : null;
}

function rawClaudeSubagentEffort(rawParsed: unknown): unknown {
  const raw = rawConfigRecord(rawParsed);
  const claudeCode = raw?.claudeCode;
  if (
    !claudeCode ||
    typeof claudeCode !== "object" ||
    Array.isArray(claudeCode)
  )
    return undefined;
  return (claudeCode as Record<string, unknown>).subagentEffort;
}

export function normalizePersistedClaudeCode(
  claudeCode: unknown,
): OcxConfig["claudeCode"] {
  if (
    !claudeCode ||
    typeof claudeCode !== "object" ||
    Array.isArray(claudeCode)
  ) {
    return claudeCode as OcxConfig["claudeCode"];
  }
  const normalized = { ...claudeCode } as Record<string, unknown>;
  if (
    Object.hasOwn(normalized, "subagentEffort") &&
    !isClaudeSubagentEffort(normalized.subagentEffort)
  ) {
    delete normalized.subagentEffort;
  }
  return normalized as OcxConfig["claudeCode"];
}

export function normalizeClaudeSubagentEffort(
  config: OcxConfig,
  rawParsed: unknown,
): OcxConfig {
  const rawEffort = rawClaudeSubagentEffort(rawParsed);
  if (rawEffort === undefined || isClaudeSubagentEffort(rawEffort))
    return config;
  return {
    ...config,
    claudeCode: normalizePersistedClaudeCode(config.claudeCode),
  };
}

export function warnDegradedClaudeSubagentEffort(rawParsed: unknown): void {
  const rawEffort = rawClaudeSubagentEffort(rawParsed);
  if (rawEffort !== undefined && !isClaudeSubagentEffort(rawEffort)) {
    process.stderr.write(
      `⚠️  config.json claudeCode.subagentEffort is invalid (expected ${CLAUDE_SUBAGENT_EFFORTS.join(", ")}) — ignoring it. Other settings were preserved.\n`,
    );
  }
}

type NativeSubagentPersistedField =
  "injectionModel" | "injectionEffort" | "syncCodexSubagentDefaults";

function malformedNativeSubagentFields(
  rawParsed: unknown,
): NativeSubagentPersistedField[] {
  const raw = rawConfigRecord(rawParsed);
  if (!raw) return [];
  const malformed: NativeSubagentPersistedField[] = [];
  if (
    Object.hasOwn(raw, "injectionModel") &&
    typeof raw.injectionModel !== "string"
  ) {
    malformed.push("injectionModel");
  }
  if (
    Object.hasOwn(raw, "injectionEffort") &&
    typeof raw.injectionEffort !== "string"
  ) {
    malformed.push("injectionEffort");
  }
  if (
    Object.hasOwn(raw, "syncCodexSubagentDefaults") &&
    typeof raw.syncCodexSubagentDefaults !== "boolean"
  ) {
    malformed.push("syncCodexSubagentDefaults");
  }
  return malformed;
}

function malformedNativeSubagentFieldWarning(
  field: NativeSubagentPersistedField,
): string {
  const expected =
    field === "syncCodexSubagentDefaults" ? "a boolean" : "a string";
  return `${field} ignored: expected ${expected}`;
}

function nativeSubagentSyncDisabledReason(
  config: OcxConfig,
  rawParsed?: unknown,
): string | null {
  if (config.syncCodexSubagentDefaults !== true) return null;
  const malformed = malformedNativeSubagentFields(rawParsed);
  if (malformed.includes("injectionModel"))
    return "injectionModel must be a string";
  if (!config.injectionModel?.trim())
    return "a nonblank injectionModel is required";
  if (malformed.includes("injectionEffort"))
    return "injectionEffort must be a string or omitted";
  if (
    config.injectionEffort !== undefined &&
    !isCodexReasoningEffort(config.injectionEffort)
  ) {
    return "injectionEffort must be a supported Codex reasoning effort";
  }
  return null;
}

export function normalizeNativeSubagentSync(
  config: OcxConfig,
  rawParsed?: unknown,
): OcxConfig {
  if (!nativeSubagentSyncDisabledReason(config, rawParsed)) return config;
  const normalized = { ...config };
  delete normalized.syncCodexSubagentDefaults;
  return normalized;
}

export function warnDegradedNativeSubagentConfig(
  rawParsed: unknown,
  config: OcxConfig,
): void {
  for (const field of malformedNativeSubagentFields(rawParsed)) {
    process.stderr.write(
      `⚠️  config.json ${malformedNativeSubagentFieldWarning(field)}. Other settings were preserved.\n`,
    );
  }
  const reason = nativeSubagentSyncDisabledReason(config, rawParsed);
  if (reason) {
    process.stderr.write(
      `⚠️  config.json syncCodexSubagentDefaults was disabled: ${reason}. Other settings were preserved.\n`,
    );
  }
}

export type ConfigDiagnostics = {
  config: OcxConfig;
  source: "default" | "file" | "fallback";
  error: string | null;
  /** Non-fatal config concerns; absent when there are no warnings. */
  warnings?: string[];
};

function configPlaceholderWarnings(config: OcxConfig): string[] {
  const warnings: string[] = [];
  for (const [name, provider] of Object.entries(config.providers)) {
    const placeholder = provider.baseUrl.match(/\{[^}]*\}/)?.[0];
    if (placeholder) {
      warnings.push(
        `providers.${name}.baseUrl contains unresolved ${placeholder}; set the real provider URL`,
      );
    }
  }
  return warnings;
}

function validFileConfigDiagnostics(
  config: OcxConfig,
  rawParsed: unknown,
): ConfigDiagnostics {
  // Unsafe hand-edited optional values are disabled in memory instead of rejecting
  // the entire config, which would hide unrelated providers/accounts. The next
  // ordinary save persists the normalized absence.
  const syncDisabledReason = nativeSubagentSyncDisabledReason(
    config,
    rawParsed,
  );
  const rawEffort = rawClaudeSubagentEffort(rawParsed);
  const normalized = applySchemaVersionDefault(
    normalizeClaudeSubagentEffort(
      normalizeNativeSubagentSync(config, rawParsed),
      rawParsed,
    ),
  );
  const warnings = configPlaceholderWarnings(normalized);
  if (rawEffort !== undefined && !isClaudeSubagentEffort(rawEffort)) {
    warnings.push(
      `claudeCode.subagentEffort ignored: expected one of ${CLAUDE_SUBAGENT_EFFORTS.join(", ")}`,
    );
  }
  warnings.push(
    ...malformedNativeSubagentFields(rawParsed).map(
      malformedNativeSubagentFieldWarning,
    ),
  );
  if (syncDisabledReason) {
    warnings.push(`syncCodexSubagentDefaults ignored: ${syncDisabledReason}`);
  }
  const gatewayModeWarning = degradedGatewayModeWarning(rawParsed, normalized);
  if (gatewayModeWarning) warnings.push(gatewayModeWarning);
  return {
    config: normalized,
    source: "file",
    error: null,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function mergeConfigDefaults(parsed: unknown): unknown {
  if (!parsed || typeof parsed !== "object") return parsed;
  const defaults = getDefaultConfig();
  const raw = parsed as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...defaults, ...raw };
  if (
    raw.providers &&
    typeof raw.providers === "object" &&
    defaults.providers
  ) {
    merged.providers = {
      ...defaults.providers,
      ...(raw.providers as Record<string, unknown>),
    };
  }
  return merged;
}

function schemaDiagnosticsError(error: z.ZodError): string {
  const details = error.issues.map((issue) => {
    const path = issue.path.join(".") || "config";
    return `${path}: ${issue.message}`;
  });
  return details.length > 0
    ? `schema_invalid: ${details.join("; ")}`
    : "schema_invalid";
}

/**
 * Reject a hostname the schema deliberately degrades on read. Load-time has to keep a
 * blank value non-fatal (see the `hostname` field comment), but an incoming write is a
 * live caller who can be told the value is wrong — silently rewriting it to loopback
 * would look like the bind succeeded on the address they asked for.
 */
function blankHostnameError(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const hostname = (value as Record<string, unknown>).hostname;
  if (hostname === undefined) return null;
  if (typeof hostname !== "string" || !hostname.trim()) {
    return "schema_invalid: hostname: must be a nonblank bind address";
  }
  return null;
}

function claudeSubagentEffortError(value: unknown): string | null {
  const effort = rawClaudeSubagentEffort(value);
  if (effort === undefined || isClaudeSubagentEffort(effort)) return null;
  return `schema_invalid: claudeCode.subagentEffort: must be one of ${CLAUDE_SUBAGENT_EFFORTS.join(", ")}`;
}

function nativeSubagentCandidateError(
  config: OcxConfig,
  rawValue: unknown,
): string | null {
  const malformed = malformedNativeSubagentFields(rawValue);
  if (malformed.length > 0) {
    const first = malformed[0]!;
    const expected =
      first === "syncCodexSubagentDefaults" ? "a boolean" : "a string";
    return `schema_invalid: ${first}: expected ${expected}`;
  }
  const reason = nativeSubagentSyncDisabledReason(config, rawValue);
  if (reason) {
    return `schema_invalid: syncCodexSubagentDefaults: ${reason}`;
  }
  return null;
}

/** Validate an in-memory config candidate without touching disk. Used by headless CLI import/set. */
export function validateConfigCandidate(
  value: unknown,
): { ok: true; config: OcxConfig } | { ok: false; error: string } {
  const boundaryError =
    blankHostnameError(value) ?? claudeSubagentEffortError(value);
  if (boundaryError) return { ok: false, error: boundaryError };
  const result = configSchema.safeParse(value);
  if (result.success) {
    const config = applySchemaVersionDefault(result.data as OcxConfig);
    const subagentError = nativeSubagentCandidateError(config, value);
    if (subagentError) return { ok: false, error: subagentError };
    return {
      ok: true,
      config,
    };
  }
  return { ok: false, error: schemaDiagnosticsError(result.error) };
}

export function readConfigDiagnostics(): ConfigDiagnostics {
  const configPath = getConfigPath();
  if (!existsSync(configPath)) {
    return { config: getDefaultConfig(), source: "default", error: null };
  }
  try {
    const raw = readFileSync(configPath, "utf-8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    const result = configSchema.safeParse(parsed);
    if (result.success) {
      return validFileConfigDiagnostics(result.data as OcxConfig, parsed);
    }

    const retryResult = configSchema.safeParse(mergeConfigDefaults(parsed));
    if (retryResult.success) {
      return validFileConfigDiagnostics(retryResult.data as OcxConfig, parsed);
    }

    return {
      config: getDefaultConfig(),
      source: "fallback",
      error: schemaDiagnosticsError(retryResult.error),
    };
  } catch {
    return {
      config: getDefaultConfig(),
      source: "fallback",
      error: "invalid_json",
    };
  }
}

export function warnConfigRepaired(
  configPath: string,
  error: z.ZodError,
): void {
  const dedupKey = `repaired:${configPath}`;
  if (warnedConfigFallbacks.has(dedupKey)) return;
  warnedConfigFallbacks.add(dedupKey);
  const fields = error.issues
    .map((i) => i.path.join(".") || "config")
    .join(", ");
  process.stderr.write(
    `opencodex config at ${configPath}: repaired missing field(s) [${fields}] with defaults. Your providers and accounts are preserved.\n`,
  );
}

export function warnAndBackupInvalidConfig(
  configPath: string,
  error: unknown,
): void {
  const dedupKey = `invalid:${configPath}`;
  if (warnedConfigFallbacks.has(dedupKey)) return;
  warnedConfigFallbacks.add(dedupKey);

  const backupPath = backupInvalidConfig(configPath);
  const reason =
    error instanceof z.ZodError
      ? error.issues
          .map(
            (issue) => `${issue.path.join(".") || "config"}: ${issue.message}`,
          )
          .join("; ")
      : error instanceof Error
        ? error.message
        : String(error);
  const backupNote = backupPath
    ? ` A backup was written to ${backupPath}.`
    : "";
  process.stderr.write(
    `Could not load opencodex config at ${configPath}: ${reason}. Using default config.${backupNote}\n`,
  );
}

export function backupInvalidConfig(configPath: string): string | null {
  if (!existsSync(configPath)) return null;
  const backupPath = `${configPath}.invalid-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    copyFileSync(configPath, backupPath);
    try {
      chmodSync(backupPath, 0o600);
    } catch {
      /* best-effort */
    }
    return backupPath;
  } catch {
    return null;
  }
}
