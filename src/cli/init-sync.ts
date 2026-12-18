import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { injectCodexConfig } from "../codex/inject";
import {
  classifyOpenAiTierBackup,
  getConfigPath,
  getDefaultConfig,
  loadConfig,
  saveConfig,
} from "../config";
import {
  findLiveProxy,
  probeHostname,
  type LiveProxy,
} from "../server/proxy-liveness";
import type { OcxConfig, OcxProviderConfig } from "../types";
import { runtimeRequest, type RuntimeApiDeps } from "./runtime-api";

export interface InitSyncDeps {
  findLiveProxy?: () => Promise<LiveProxy | null>;
  runtimeRequest?: (
    path: string,
    init?: RequestInit,
    deps?: RuntimeApiDeps,
  ) => Promise<unknown>;
}

/** Create a collision-safe `.bak` copy of an existing config before `--reset` overwrites it. */
export function createConfigBackup(configPath = getConfigPath()): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const backupPath = `${configPath}.${Date.now()}${attempt ? `-${attempt}` : ""}.bak`;
    try {
      copyFileSync(configPath, backupPath, fsConstants.COPYFILE_EXCL);
      return backupPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error(`Unable to allocate a backup file for ${configPath}`);
}

/** Post-init cleanup of `.pre-openai-tiers-v2.bak` with rollback preservation (issue #257). */
export function cleanupOpenAiTierBackupAfterInit(
  configPath = getConfigPath(),
  deps?: {
    copyFile?: typeof copyFileSync;
    unlink?: typeof unlinkSync;
  },
): void {
  const copyFile = deps?.copyFile ?? copyFileSync;
  const unlink = deps?.unlink ?? unlinkSync;
  const backup = `${configPath}.pre-openai-tiers-v2.bak`;
  try {
    if (!existsSync(backup)) return;
    if (classifyOpenAiTierBackup(readFileSync(backup)) === "stale") {
      unlink(backup);
      return;
    }
    for (let attempt = 0; attempt < 16; attempt++) {
      const preserved = `${configPath}.pre-openai-tiers-v1-rollback.${Date.now()}${attempt ? `-${attempt}` : ""}.bak`;
      try {
        copyFile(backup, preserved, fsConstants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      try {
        unlink(backup);
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") {
          process.stderr.write(
            `⚠️  Kept your pre-migration config rollback snapshot at ${preserved}; the original backup at ${backup} could not be removed (${unlinkError instanceof Error ? unlinkError.message : String(unlinkError)})\n`,
          );
          return;
        }
      }
      process.stderr.write(
        `⚠️  Kept your pre-migration config rollback snapshot at ${preserved}\n`,
      );
      return;
    }
  } catch {
    /* cleanup is best-effort; never block init on backup housekeeping */
  }
}

/**
 * Resolve the default provider after the final pre-save reload. When the user
 * only chose to keep whatever default was current, a concurrent init run's newer
 * default wins instead of being reverted by this run's startup snapshot.
 */
export function resolveInitDefaultProvider(
  selectedDefault: string,
  latestConfig: OcxConfig | null,
  keptExistingDefault: boolean,
): string {
  return keptExistingDefault && latestConfig
    ? latestConfig.defaultProvider
    : selectedDefault;
}

export interface BuildInitConfigForSaveParams {
  existingConfig: OcxConfig | null;
  providerName: string;
  providerConfig: OcxProviderConfig;
  defaultProvider: string;
  keptExistingDefault: boolean;
  port: number;
  portStr: string;
  reset: boolean;
  configPath: string;
}

export interface InitConfigForSave {
  config: OcxConfig;
  latestConfig: OcxConfig | null;
  defaultProvider: string;
}

/** Build the exact config object to persist after the final pre-save reload. */
export function buildInitConfigForSave(
  params: BuildInitConfigForSaveParams,
): InitConfigForSave {
  const latestConfig = params.reset
    ? null
    : existsSync(params.configPath)
      ? loadConfig()
      : params.existingConfig;
  const defaultProvider = resolveInitDefaultProvider(
    params.defaultProvider,
    latestConfig,
    params.keptExistingDefault,
  );
  const mergedPort =
    latestConfig && !params.portStr.trim() ? latestConfig.port : params.port;
  const config: OcxConfig = latestConfig
    ? {
        ...latestConfig,
        port: mergedPort,
        providers: {
          ...latestConfig.providers,
          [params.providerName]: params.providerConfig,
        },
        defaultProvider,
      }
    : {
        ...getDefaultConfig(),
        port: params.port,
        providers: { [params.providerName]: params.providerConfig },
        defaultProvider,
      };
  return { config, latestConfig, defaultProvider };
}

export interface PersistInitConfigParams {
  config: OcxConfig;
  configPath: string;
  latestConfig: OcxConfig | null;
  providerName: string;
  providerConfig: OcxProviderConfig;
  defaultProvider: string;
  reset: boolean;
  deps: InitSyncDeps;
  createBackup: (configPath: string) => string;
  cleanupTierBackup: () => void;
  writeLine: (message: string) => void;
  writeErrorLine: (message: string) => void;
}

export interface PersistInitConfigResult {
  liveProxy: LiveProxy | null;
  syncedLive: boolean;
}

export async function persistInitConfig(
  params: PersistInitConfigParams,
): Promise<PersistInitConfigResult> {
  const {
    config,
    configPath,
    latestConfig,
    providerName,
    providerConfig,
    defaultProvider,
    reset,
    deps,
    createBackup,
    cleanupTierBackup,
    writeLine,
    writeErrorLine,
  } = params;

  const probeLiveProxy = deps.findLiveProxy ?? findLiveProxy;
  const requestRuntime = deps.runtimeRequest ?? runtimeRequest;
  const liveProxy = await probeLiveProxy().catch(() => null);
  const previousPort = latestConfig?.port ?? liveProxy?.port;
  const portChanged =
    previousPort !== undefined && config.port !== previousPort;

  let syncedLive = false;
  let liveSyncError: string | null = null;
  if (liveProxy && liveProxy.pid !== null && !reset && !portChanged) {
    try {
      await requestRuntime(
        "/api/providers",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: providerName,
            provider: providerConfig,
            setDefault: defaultProvider === providerName,
          }),
        },
        {
          baseUrl: `http://${probeHostname(liveProxy.hostname)}:${liveProxy.port}`,
        },
      );
      syncedLive = true;
    } catch (err) {
      liveSyncError = err instanceof Error ? err.message : String(err);
    }
  }

  if (!syncedLive) {
    if (reset && existsSync(configPath)) {
      const backupPath = createBackup(configPath);
      writeLine(`📦 Backed up previous config to ${backupPath}`);
    }
    saveConfig(config);
  }

  cleanupTierBackup();

  if (syncedLive && liveProxy) {
    writeLine(
      `\n✅ Provider "${providerName}" synced live to running proxy on port ${liveProxy.port} and saved to ${configPath}`,
    );
  } else {
    writeLine(`\n✅ Config saved to ${configPath}`);
    if (liveProxy) {
      if (liveSyncError) {
        writeErrorLine(
          `⚠️  Could not sync "${providerName}" to running proxy on port ${liveProxy.port}: ${liveSyncError}`,
        );
      }
      writeErrorLine(
        `⚠️  Proxy is still running on port ${liveProxy.port}. Restart it ('ocx restart') to apply the updated config.`,
      );
    }
  }

  return { liveProxy, syncedLive };
}

interface InitWiringPrompt {
  ask(question: string): Promise<string>;
}

export interface InitWiringDeps {
  runClaude?: () => Promise<number>;
  injectCodex?: (
    port: number,
    config: OcxConfig,
  ) => Promise<{ success: boolean; message: string }>;
  installShim?: () => { installed: boolean; message: string };
}

function confirmsDefaultYes(answer: string): boolean {
  const normalized = answer.trim().toLowerCase();
  return normalized === "" || normalized === "y" || normalized === "yes";
}

/** Run the optional interactive client wiring after the config is durable. */
export async function runPostInitWiring(options: {
  prompt: InitWiringPrompt;
  config: OcxConfig;
  deps: InitWiringDeps;
  writeLine: (message: string) => void;
}): Promise<void> {
  const { prompt, config, deps, writeLine } = options;
  const claudeAnswer = await prompt.ask(
    "Launch Claude Code wired to this proxy? [Y/n]: ",
  );
  if (confirmsDefaultYes(claudeAnswer)) {
    try {
      const runClaude =
        deps.runClaude ??
        (async () => {
          const { cmdClaude } = await import("./claude");
          return await cmdClaude([]);
        });
      const code = await runClaude();
      writeLine(
        code === 0
          ? `✅ Claude Code launched wired to the proxy.`
          : `⚠️  Claude Code launch returned status ${code}.`,
      );
    } catch (err) {
      writeLine(
        `⚠️  Claude Code wiring skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const injectAnswer = await prompt.ask(
    "Inject into Codex config.toml? [Y/n]: ",
  );
  if (confirmsDefaultYes(injectAnswer)) {
    writeLine("Fetching available models from provider...");
    const inject = deps.injectCodex ?? injectCodexConfig;
    try {
      const result = await inject(config.port, config);
      writeLine(
        result.success ? `✅ ${result.message}` : `⚠️  ${result.message}`,
      );
    } catch (err) {
      writeLine(
        `⚠️  Codex config injection skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const shimAnswer = await prompt.ask("Install Codex autostart shim? [Y/n]: ");
  if (confirmsDefaultYes(shimAnswer)) {
    try {
      const installShim =
        deps.installShim ??
        (async () => {
          const { installCodexShim } = await import("../codex/shim");
          return installCodexShim();
        });
      const result = await installShim();
      writeLine(
        result.installed ? `✅ ${result.message}` : `⚠️  ${result.message}`,
      );
    } catch (err) {
      writeLine(
        `⚠️  Codex autostart shim skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

export function formatInitCancellationMessage(
  completionMessage: string | null,
): string {
  return completionMessage
    ? `${completionMessage}\n\nOptional post-setup wiring cancelled.`
    : "\nSetup cancelled.";
}

export function formatInitCompletionMessage(
  providerName: string,
  result: PersistInitConfigResult,
): string {
  if (result.syncedLive && result.liveProxy) {
    return `\n🚀 Setup complete! Running proxy on port ${result.liveProxy.port} loaded "${providerName}" live.`;
  }
  if (result.liveProxy) {
    return `\n🚀 Setup complete! Restart the running proxy on port ${result.liveProxy.port} ('ocx restart') to apply the changes.`;
  }
  return `\n🚀 Setup complete! Run 'ocx start' (or 'ocx claude') to start the proxy.`;
}
