import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { classifyOpenAiTierBackup, getConfigPath, saveConfig } from "../config";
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
): void {
  const backup = `${configPath}.pre-openai-tiers-v2.bak`;
  try {
    if (!existsSync(backup)) return;
    if (classifyOpenAiTierBackup(readFileSync(backup)) === "stale") {
      unlinkSync(backup);
      return;
    }
    for (let attempt = 0; attempt < 16; attempt++) {
      const preserved = `${configPath}.pre-openai-tiers-v1-rollback.${Date.now()}${attempt ? `-${attempt}` : ""}.bak`;
      try {
        copyFileSync(backup, preserved, fsConstants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      unlinkSync(backup);
      process.stderr.write(
        `⚠️  Kept your pre-migration config rollback snapshot at ${preserved}\n`,
      );
      return;
    }
  } catch {
    /* cleanup is best-effort; never block init on backup housekeeping */
  }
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
  if (liveProxy && !reset && !portChanged) {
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
