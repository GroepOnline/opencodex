import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hardenSecretDir } from "./lib/windows-secret-acl";
import { isProviderFallbackComboId } from "./providers/fallback";
import { CONFIG_SCHEMA_VERSION, type OcxConfig } from "./types";
import { atomicWriteFile } from "./config/atomic-write";
import {
  normalizeClaudeSubagentEffort,
  normalizeNativeSubagentSync,
  warnAndBackupInvalidConfig,
  warnConfigRepaired,
  warnDegradedClaudeSubagentEffort,
  warnDegradedGatewayMode,
  warnDegradedHostname,
  warnDegradedNativeSubagentConfig,
  warnDegradedStreamMode,
} from "./config/diagnostics";
import {
  applySchemaVersionDefault,
  getConfigDir,
  getConfigPath,
  getDefaultConfig,
  hardenConfigDir,
  hardenExistingSecret,
} from "./config/paths";
import { saveConfigWithLiveGuards } from "./config/reconcile";
import { configSchema } from "./config/schemas";

export { CONFIG_SCHEMA_VERSION };

export {
  AtomicWriteResidualTempError,
  AtomicWriteSecretResidualError,
  atomicWriteFile,
  atomicWriteFileAsync,
  executableAtomicWriteIO,
  renameAtomicFile,
  type AtomicWriteAsyncIO,
  type AtomicWriteIO,
} from "./config/atomic-write";

export {
  OpenAiTierBackupCleanupError,
  OpenAiTierBackupCollisionError,
  OpenAiTierBackupRollbackError,
  OpenAiTierBackupSecretResidualError,
  backupConfigBeforeOpenAiTierMigration,
  classifyOpenAiTierBackup,
  type OpenAiTierBackupIO,
} from "./config/openai-tier-backup";

export {
  apiKeyTransportConfigError,
  booleanRecordConfigError,
  hasOwnProvider,
  isValidProviderName,
  modelAdapterRecordConfigError,
  positiveIntegerConfigError,
  positiveIntegerRecordConfigError,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  reasoningSummaryDeliveryRecordConfigError,
} from "./config/validators";

export { budgetConfigSchema } from "./config/schemas";

export {
  CODEX_SHIM_AUTO_RESTORE_ENV,
  DEFAULT_SUBAGENT_MODELS,
  applyProxyEnv,
  applySchemaVersionDefault,
  codexAccountPoolsEnabled,
  codexAutoStartEnabled,
  codexShimAutoRestoreEnabled,
  expandUserPath,
  getConfigDir,
  getConfigPath,
  getDefaultConfig,
  getPidPath,
  getRuntimePortPath,
  hardenConfigDir,
  hardenExistingSecret,
  isEnvValueRef,
  multiAgentGuidanceEnabled,
  resolveEnvValue,
  subagentDefaultSyncEffective,
  websocketsEnabled,
} from "./config/paths";

export {
  backupInvalidConfig,
  readConfigDiagnostics,
  validateConfigCandidate,
  type ConfigDiagnostics,
} from "./config/diagnostics";

export {
  armClaudeCodeBaseline,
  claudeCodeBaselineArmed,
  reconcileLiveConfigFromDisk,
} from "./config/reconcile";

export {
  isOcxStartCommandLine,
  parsePidFile,
  readAlivePid,
  readPid,
  readPidFileValue,
  readRuntimePort,
  removePid,
  removePidIfValueIs,
  removeRuntimePort,
  removeRuntimePortIfPidIs,
  sameRuntimePortState,
  verifyPidIdentity,
  writePid,
  writeRuntimePort,
  type RuntimePortState,
} from "./config/pid";

export function loadConfig(): OcxConfig {
  const dir = getConfigDir();
  const configPath = getConfigPath();
  hardenConfigDir();
  hardenExistingSecret(configPath);
  hardenExistingSecret(join(dir, "auth.json"));
  if (!existsSync(configPath)) {
    return getDefaultConfig();
  }
  try {
    const raw = readFileSync(configPath, "utf-8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    const result = configSchema.safeParse(parsed);
    if (result.success) {
      const config = result.data as OcxConfig;
      warnDegradedStreamMode(parsed, config);
      warnDegradedHostname(parsed, config);
      warnDegradedGatewayMode(parsed, config);
      warnDegradedClaudeSubagentEffort(parsed);
      warnDegradedNativeSubagentConfig(parsed, config);
      return applySchemaVersionDefault(
        normalizeClaudeSubagentEffort(
          normalizeNativeSubagentSync(config, parsed),
          parsed,
        ),
      );
    }
    // Schema validation failed — merge defaults into the raw object instead of
    // discarding it entirely, so pool accounts and providers survive a missing
    // field like defaultProvider.
    const defaults = getDefaultConfig();
    const merged = { ...defaults, ...parsed };
    // Ensure providers from both sides survive
    if (parsed.providers && defaults.providers) {
      merged.providers = { ...defaults.providers, ...parsed.providers };
    }
    const retryResult = configSchema.safeParse(merged);
    if (retryResult.success) {
      warnConfigRepaired(configPath, result.error);
      const config = retryResult.data as OcxConfig;
      warnDegradedHostname(parsed, config);
      warnDegradedGatewayMode(parsed, config);
      warnDegradedStreamMode(parsed, config);
      warnDegradedClaudeSubagentEffort(parsed);
      warnDegradedNativeSubagentConfig(parsed, config);
      return applySchemaVersionDefault(
        normalizeClaudeSubagentEffort(
          normalizeNativeSubagentSync(config, parsed),
          parsed,
        ),
      );
    }
    // Merge couldn't fix it — truly broken config
    warnAndBackupInvalidConfig(configPath, result.error);
    return getDefaultConfig();
  } catch (error) {
    warnAndBackupInvalidConfig(configPath, error);
    return getDefaultConfig();
  }
}

/** Drop runtime-only synthetic fallback combos and empty cooldown bags before disk. */
function persistableConfig(config: OcxConfig): OcxConfig {
  let next: OcxConfig = config;
  const combos = next.combos;
  if (combos) {
    const synthetic = Object.keys(combos).filter(isProviderFallbackComboId);
    if (synthetic.length > 0) {
      const kept = { ...combos };
      for (const id of synthetic) delete kept[id];
      next = { ...next, combos: kept };
      if (Object.keys(kept).length === 0) delete next.combos;
    }
  }
  if (
    next.providerCooldowns &&
    Object.keys(next.providerCooldowns).length === 0
  ) {
    if (next === config) next = { ...config };
    delete next.providerCooldowns;
  }
  if (
    next.keyPoolCooldowns &&
    Object.keys(next.keyPoolCooldowns).length === 0
  ) {
    if (next === config) next = { ...next };
    delete next.keyPoolCooldowns;
  }
  return next;
}

export function saveConfig(config: OcxConfig): void {
  applySchemaVersionDefault(config);
  const dir = getConfigDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else {
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best-effort on existing dir */
    }
  }
  if (process.platform === "win32") {
    hardenSecretDir(dir, { required: true });
  }
  const configPath = getConfigPath();
  atomicWriteFile(
    configPath,
    JSON.stringify(persistableConfig(config), null, 2) + "\n",
  );
}

/**
 * The save entry point for every writer holding a LIVE server config.
 */
export function saveConfigPreservingClaudeCode(config: OcxConfig): void {
  saveConfigWithLiveGuards(config, saveConfig);
}
