import { join } from "node:path";
import type { Server } from "bun";
import {
  ACCOUNT_RUNTIME_HEALTH_FILENAME,
  installRuntimeHealthPersistence,
} from "../../accounts/runtime-health";
import { installAutoRouterLatencyHistory } from "../../availability/chain";
import { installResponseCache } from "../../cache/response-cache-middleware";
import { invalidateCodexModelsCache } from "../../codex/catalog";
import {
  installPoolRotationPersistence,
  POOL_ROTATION_STATE_FILENAME,
} from "../../codex/pool-rotation";
import {
  applyProxyEnv,
  codexAccountPoolsEnabled,
  getConfigDir,
  loadConfig,
  saveConfig,
} from "../../config";
import { reconcileOAuthProviders } from "../../oauth";
import { runtimeMetrics } from "../../observability/metrics";
import { ensureUsageLogMetricsObserver } from "../../observability/usage-log-metrics";
import { runAlibabaRegionStartupMigration } from "../../providers/alibaba-region-startup";
import { startProviderCooldownSweep } from "../../providers/cap-cooldown";
import { hydrateKeyPoolCooldowns } from "../../providers/key-failover";
import { runOpenAiTierStartupMigration } from "../../providers/openai-tier-startup";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import {
  providerCodexAccountMode,
  setCodexAccountPoolsEnabled,
} from "../../providers/registry";
import { setStorageCleanupPolicyLiveSink } from "../../storage/policy";
import { setStorageCleanupPolicyJobLiveApply } from "../../storage/policy-job";
import {
  scheduleStorageCleanupStartupRun,
  startStorageCleanupScheduler,
} from "../../storage/policy-scheduler";
import { initServerSentry } from "../../telemetry/sentry-server";
import type { OcxConfig, StorageCleanupPolicy } from "../../types";
import { ensureBudgetUsageObserver } from "../../usage/budgets";
import { p50DurationForModel } from "../../usage/latency-history";
import { assertServerAuthConfig, setCorsOrigin } from "../auth-cors";
import { setServerRef } from "../lifecycle";
import {
  initializeManagementAuthState,
  type ManagementAuthState,
} from "../management-auth";
import { startMemoryWatchdog } from "../memory-watchdog";
import { oidcConfigured } from "../oidc-auth";
import { oidcGroupPolicyConfigured } from "../management-rbac";
import {
  createServerAdmissionControl,
  type ServerAdmissionControl,
} from "../rate-limit";
import { hydrateRequestLogsFromDisk } from "../request-log";
import type { WsData } from "../ws-bridge";

export interface InitializedServerRuntime {
  listenPort: number;
  managementAuth: ManagementAuthState;
  admission: ServerAdmissionControl;
}

export function runSidecarModelMigration(config: OcxConfig): void {
  // Sidecar model migration (KST 2026-07-10 06:00 = UTC 2026-07-09 21:00): auto-migrate the old
  // gpt-5.4-mini default to gpt-5.6-luna for both search and vision sidecars. Only touches configs
  // still on the old default — explicit user choices are preserved.
  const SIDECAR_MIGRATION_CUTOFF = Date.UTC(2026, 6, 9, 21, 0);
  if (Date.now() < SIDECAR_MIGRATION_CUTOFF) return;
  let migrated = false;
  if (config.webSearchSidecar?.model === "gpt-5.4-mini") {
    config.webSearchSidecar = {
      ...config.webSearchSidecar,
      model: "gpt-5.6-luna",
    };
    migrated = true;
  }
  if (config.visionSidecar?.model === "gpt-5.4-mini") {
    config.visionSidecar = {
      ...config.visionSidecar,
      model: "gpt-5.6-luna",
    };
    migrated = true;
  }
  if (migrated) saveConfig(config);
}

export function loadStartupConfig(): OcxConfig {
  initServerSentry();
  return runAlibabaRegionStartupMigration(
    runOpenAiTierStartupMigration(loadConfig()),
  );
}

export function initializeServerRuntime(
  config: OcxConfig,
  port?: number,
): InitializedServerRuntime {
  // Bind the Codex-account-pool master switch so every resolver sees one source of truth.
  // When false, opencodex runs standalone (no ChatGPT account pool / quota windows / history remap).
  setCodexAccountPoolsEnabled(codexAccountPoolsEnabled(config));
  // Fase D: install the per-provider/model KV response cache (no-op unless config.responseCache.enabled).
  void installResponseCache(config, getConfigDir());
  // Pool rotation survives process restarts. The in-memory ring stays authoritative for the
  // process; this loads the snapshot once at startup and the rotation helpers flush later.
  installPoolRotationPersistence(
    join(getConfigDir(), POOL_ROTATION_STATE_FILENAME),
  );
  // OAuth account cooldowns also survive process restarts. The in-memory routing maps stay
  // authoritative; this only hydrates still-active restrictions and enables write-through snapshots.
  installRuntimeHealthPersistence(
    join(getConfigDir(), ACCOUNT_RUNTIME_HEALTH_FILENAME),
  );
  // Fase E: wire the auto-router's latency input to the usage log (p50 per provider/model).
  installAutoRouterLatencyHistory({
    p50DurationMs: (provider, model, sinceMs) =>
      p50DurationForModel(provider, model, sinceMs),
  });
  // Availability mutates THIS live object when it records a cap-cooldown.
  hydrateKeyPoolCooldowns(config);
  void import("../../oauth/store").then(({ applyExpiredAccountDisables }) => {
    void applyExpiredAccountDisables();
  });
  // Auto-pausing a capped provider is only safe if it auto-recovers without the dashboard.
  startProviderCooldownSweep(config);
  applyProxyEnv(config);
  assertServerAuthConfig(config);
  const managementAuth = initializeManagementAuthState(config);
  const admission = createServerAdmissionControl(config, managementAuth);
  runtimeMetrics.setRateLimitCollector(
    admission.enabled ? () => admission.snapshot() : null,
  );
  // Refresh OAuth provider presets (models/noReasoningModels) from the registry so a proxy update
  // adding/dropping models reaches existing configs on start — not just fresh installs.
  reconcileOAuthProviders(config);
  runSidecarModelMigration(config);
  invalidateCodexModelsCache();
  return {
    listenPort: port ?? config.port ?? 10100,
    managementAuth,
    admission,
  };
}

export function startServerBackgroundServices(
  config: OcxConfig,
  listenPort: number,
): void {
  // usage.jsonl already persists every request; rehydrate the in-memory Logs ring so
  // /api/logs (and the GUI) survive `ocx stop` / `ocx start` process restarts.
  hydrateRequestLogsFromDisk();
  startMemoryWatchdog();
  ensureUsageLogMetricsObserver();
  ensureBudgetUsageObserver(config.budgets);
  const applyPolicy = (policy: StorageCleanupPolicy) => {
    config.storageCleanupPolicy = policy;
  };
  setStorageCleanupPolicyLiveSink(applyPolicy);
  setStorageCleanupPolicyJobLiveApply(applyPolicy);
  startStorageCleanupScheduler();
  setCorsOrigin(listenPort);
}

export function runPostListenTasks(
  server: Server<WsData>,
  config: OcxConfig,
  listenPort: number,
): void {
  setServerRef(server);
  const actualPort = server.port ?? listenPort;
  setCorsOrigin(actualPort);

  const bannerLines = [
    `🚀 opencodex proxy running on http://localhost:${actualPort}`,
    `   POST /v1/responses → provider translation`,
    `   POST /v1/chat/completions → OpenAI-compatible clients`,
    `   GET  /healthz      → health check`,
    `   GET  /api/*        → management API`,
    `   GET  /             → GUI dashboard`,
    ...(oidcConfigured()
      ? [`   GET  /oauth/login  → Authentik OIDC authorize`]
      : []),
  ];
  process.stdout.write(`${bannerLines.join("\n")}\n`);
  if (oidcConfigured() && !oidcGroupPolicyConfigured()) {
    process.stderr.write(
      "WARNING: OIDC is configured without a group or role policy (set OIDC_OWNER_GROUPS, OIDC_OPERATOR_GROUPS, OIDC_VIEWER_GROUPS, or OIDC_REQUIRED_GROUPS). OIDC logins and management requests will fail closed until at least one allowed group is configured.\n",
    );
  }

  const openAiProvider = config.providers.openai;
  if (
    openAiProvider &&
    openAiProvider.disabled !== true &&
    isCanonicalOpenAiForwardProvider(openAiProvider) &&
    providerCodexAccountMode("openai", openAiProvider) === "pool"
  ) {
    import("../../codex/auth-api")
      .then(({ primeCodexPoolQuotas }) =>
        primeCodexPoolQuotas(config, "startup"),
      )
      .catch(() => undefined);
  }

  scheduleStorageCleanupStartupRun();
}
