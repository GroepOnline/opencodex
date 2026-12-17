#!/usr/bin/env bun
import "../lib/trusted-launch-env-bootstrap";
import { appendTrustedLaunchEnvMarker } from "../lib/trusted-launch-env.mjs";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { CODEX_CONFIG_PATH, getCodexHome } from "../codex/paths";
import {
  currentExternalCodexModelProvider,
  restoreNativeCodex,
  shouldInjectApiAuthHeader,
} from "../codex/inject";
import { stripGrokConfig } from "../grok/inject";
import { restoreLegacyOpenaiHistory } from "../codex/history-provider";
import { reconcileJournal } from "../codex/journal";
import {
  codexAutoStartEnabled,
  getConfigDir,
  loadConfig,
  readPid,
  readPidFileValue,
  readRuntimePort,
  removePid,
  removePidIfValueIs,
  removeRuntimePort,
  removeRuntimePortIfPidIs,
  saveConfig,
  writePid,
  writeRuntimePort,
} from "../config";
import {
  collectStatus,
  proxyRestartHintLines,
  proxyStatusIsUp,
} from "./status";
import {
  dispatchInternalCliCommand,
  type InternalCliCommand,
} from "./internal-dispatch";
import { runTrayProxyRestart, runTrayProxyStart } from "./tray-proxy";
import { installCrashGuards } from "../lib/crash-guard";
import {
  captureServerFailure,
  closeServerSentry,
  initServerSentry,
} from "../telemetry/sentry-server";
import {
  hasHelpFlag,
  printSubcommandUsage,
  printUsage,
  printVersion,
} from "./help";
import {
  findAvailablePort,
  isAddrInUse,
  portConflictGuidance,
  PortUnavailableError,
  shouldPersistSelectedPort,
  shouldWaitForPinnedPort,
  waitForPortAvailable,
} from "../server/ports";
import {
  findLiveProxy,
  probeHostname,
  type LiveProxy,
} from "../server/proxy-liveness";
import {
  externalGatewayDownNotice,
  externalGatewayReadyNotice,
  gatewayModeSummary,
  GATEWAY_MODE_ENV,
  probeExternalGateway,
  resolveGatewayMode,
  superviseExternalGateway,
} from "../server/gateway-mode";
import { isProcessAlive, stopProxy } from "../lib/process-control";
import { loadServiceTokenFromFile } from "../lib/service-secrets";
import { warnInlineProviderSecrets } from "../providers/credential-source";
import {
  diagnoseService,
  isServiceOwnershipError,
  serviceCommand,
  serviceEnvironmentOwnedHere,
  serviceStartableFromTray,
  stopServiceIfInstalled,
  uninstallServiceIfInstalled,
} from "../service";
import { startupHealthSummary } from "../codex/autostart-health";
import {
  drainAndShutdown,
  effectiveBindHostname,
  isRecyclingForExit,
  startServer,
} from "../server";
import { injectSystemEnv, revertSystemEnv } from "../server/system-env";
import { buildDesktop3pRegistry } from "../claude/desktop-3p";
import { installShellHook, uninstallShellHook } from "../server/system-env";
import { startTokenGuardian } from "../oauth/token-guardian";
import { startHistoryMigrationGuardian } from "../codex/history-migration-guardian";
import { maybeAutoRestoreCodexShim } from "./codex-shim-autorestore";
import { maybeShowStarPrompt } from "./star-prompt";
import { scheduleCatalogPrewarm } from "./catalog-prewarm";
import { maybeShowUpdatePrompt } from "../update/notify";
import { syncModelsToCodex } from "../codex/sync";
import { normalizeUpdateChannel, runGuiUpdateWorker } from "../update/job";
import { collectOrcaCodexHomeDiagnostic } from "../codex/home";
import { removeOwnedConfigState } from "../lib/config-ownership";

const args = process.argv.slice(2);
const command = args[0];

if (command === "--version" || command === "-v" || command === "version") {
  printVersion();
  process.exit(0);
}

if (
  command === undefined ||
  command === "help" ||
  command === "--help" ||
  command === "-h"
) {
  if (command === "help" && args[1]) printSubcommandUsage(args[1]);
  else printUsage();
  process.exit(0);
}

if (command !== undefined && command !== "help" && hasHelpFlag(args.slice(1))) {
  printSubcommandUsage(command);
  process.exit(0);
}

if (command === "start" && !args.includes("--proxy-only")) getCodexHome();
if (!["sync", "stop", "restart"].includes(command))
  maybeAutoRestoreCodexShim(command, args);

function parsePortOption(): number | undefined {
  const flags = args.slice(1).filter((arg) => arg !== "--proxy-only");
  if (
    args.filter((arg) => arg === "--proxy-only").length > 1 ||
    (flags.length !== 0 && (flags.length !== 2 || flags[0] !== "--port"))
  ) {
    console.error("Usage: ocx start [--port <port>] [--proxy-only]");
    process.exit(1);
  }
  if (flags.length === 0) return undefined;
  const value = flags[1];
  const port = value && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error("Invalid port number");
    process.exit(1);
  }
  return port;
}

async function waitForProxy(
  timeoutMs = 8_000,
  previousPid?: number | null,
): Promise<LiveProxy | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // Runtime-state-first with identity: finds the proxy even when it started on a
    // fallback port, and never mistakes a foreign 200 for our proxy. Restart callers
    // pass the stopped PID so a survivor cannot masquerade as the replacement.
    const live = await findLiveProxy();
    if (
      live &&
      (previousPid == null || (live.pid !== null && live.pid !== previousPid))
    )
      return live;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return null;
}

/**
 * A Grok fence sync that throws is best-effort by design — it must never block startup.
 * Reporting nothing, however, is what lets a STALE fence survive: `~/.grok/config.toml`
 * keeps naming whatever port the last successful sync wrote, and once that listener is
 * gone every grok turn retries against a refused connection while our own log stays
 * silent (2026-07-27 field report: 8 entries pinned to a dead 127.0.0.1:4179).
 * So say what failed and name the single command that repairs it.
 */
function grokSyncFailureMessage(err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err);
  return (
    `Grok Build config sync failed: ${detail}. ` +
    "~/.grok/config.toml may still point at a previous proxy port — " +
    "run 'ocx ensure' (or apply from the dashboard's Grok page) to repoint it."
  );
}

/** Argv for detached `start`, optionally hard-pinning the listen port. */
function startArgv(port?: number, proxyOnly = false): string[] {
  const args = [process.argv[1], "start"];
  if (proxyOnly) args.push("--proxy-only");
  if (
    typeof port === "number" &&
    Number.isFinite(port) &&
    port > 0 &&
    port <= 65535
  ) {
    args.push("--port", String(Math.trunc(port)));
  }
  return args;
}

async function chooseListenPort(requestedPort?: number): Promise<number> {
  const config = loadConfig();
  const hostname = effectiveBindHostname(config) ?? "127.0.0.1";
  const preferred = requestedPort ?? config.port ?? 10100;
  const hardPin = requestedPort !== undefined && requestedPort > 0;
  // Soft start: brief prefer-retry then ephemeral hop.
  // Explicit `--port` (service wrappers / update restart): wait for the pinned port
  // to free without killing any listener (healthy ocx / foreign). Never hop.
  if (hardPin && preferred > 0) {
    // A live gateway this host does not own (a tunnel or forwarded endpoint) never
    // frees the port, so the 30s wait would only rebuild the restart cadence. Name
    // the owner and stop; the unit's start limit then trips on the first attempt.
    const upstream = await probeExternalGateway({
      port: preferred,
      hostname: probeHostname(hostname),
      timeoutMs: 1200,
    });
    const ownPid = readPid();
    const isOwnPidAlive =
      ownPid !== null &&
      isProcessAlive(ownPid) &&
      readRuntimePort(ownPid)?.port === preferred;
    if (
      !shouldWaitForPinnedPort({
        hasUpstreamAnswer: upstream.ok,
        isOwnPidAlive,
      })
    ) {
      console.error(
        `❌ ${portConflictGuidance({
          port: preferred,
          hostname,
          hasUpstreamAnswer: true,
          isOwnPidAlive,
          detail: upstream.detail,
        })}`,
      );
      process.exit(1);
    }
    const { reclaimListenPort } = await import("../server/port-reclaim");
    await reclaimListenPort(preferred, hostname, {
      timeoutMs: 30_000,
      intervalMs: 100,
      scanIntervalMs: 500,
      killOcxHolders: false,
      dropTcpRows: false,
    });
  }
  try {
    const selected = await findAvailablePort(preferred, hostname, {
      preferRetryMs: hardPin ? 0 : 750,
      preferRetryIntervalMs: 50,
      allowEphemeralFallback: !hardPin,
    });
    if (preferred > 0 && selected !== preferred) {
      console.log(
        `⚠️  Port ${preferred} is busy; starting opencodex on ${selected}.`,
      );
    }
    if (shouldPersistSelectedPort(config.port, selected, preferred)) {
      config.port = selected;
      saveConfig(config);
    }
    return selected;
  } catch (err) {
    if (err instanceof PortUnavailableError) {
      console.error(`❌ ${err.message}`);
      console.error(
        "   Stop whatever holds that port, or change config.port, then retry.",
      );
      process.exit(1);
    }
    throw err;
  }
}

/**
 * gatewayMode=external: this host consumes a gateway it does not own.
 *
 * Never bind. A bind attempt here is the 2026-11-30 weg54 failure mode: the port is
 * already owned by the tunnel/socket unit that publishes the real gateway, so the
 * local process can only lose the race and restart-loop while health checks stay green.
 * Interactive runs probe once and exit; service-managed runs stay resident and log
 * only transitions, so `Restart=always` cannot turn a healthy upstream into a spin.
 */
async function runExternalGatewayMode(requestedPort?: number): Promise<void> {
  const config = loadConfig();
  const port = requestedPort ?? config.port ?? 10100;
  const hostname = effectiveBindHostname(config);
  if (process.env.OCX_SERVICE) {
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    await superviseExternalGateway({ port, hostname, signal: abort.signal });
    return;
  }
  const probe = await probeExternalGateway({ port, hostname });
  if (!probe.ok) {
    console.error(externalGatewayDownNotice(port, hostname, probe));
    process.exit(1);
  }
  console.log(externalGatewayReadyNotice(probe));
}

/**
 * The one place `external` short-circuits a "start a proxy here" path.
 *
 * `ocx ensure`, the tray, and the restart handlers all spawn a detached
 * `start` with `OCX_SERVICE=1`. In external mode that child is a resident
 * supervisor with no PID record, so `ocx stop` cannot reach it and every Codex
 * launch while the upstream is down would leave another one behind. Probe the
 * upstream instead and report. Returns true when it handled the command.
 */
async function externalGatewayHandled(
  options: { quiet?: boolean } = {},
): Promise<boolean> {
  const config = loadConfig();
  if (resolveGatewayMode(config).mode !== "external") return false;
  const port = config.port ?? 10100;
  const hostname = effectiveBindHostname(config);
  const probe = await probeExternalGateway({ port, hostname, timeoutMs: 1200 });
  if (!probe.ok) {
    console.error(externalGatewayDownNotice(port, hostname, probe));
    process.exitCode = 1;
    return true;
  }
  if (!options.quiet) console.log(externalGatewayReadyNotice(probe));
  return true;
}

async function handleStart(options: { block?: boolean } = {}) {
  // Native (WinSW) service mode has no batch wrapper to read the service token file
  // into the environment, so the app loads it here before the server binds. The server
  // auth path reads OPENCODEX_API_AUTH_TOKEN from the environment.
  const serviceToken = loadServiceTokenFromFile(process.env);
  if (serviceToken) {
    process.env.OPENCODEX_API_AUTH_TOKEN = serviceToken;
    appendTrustedLaunchEnvMarker(process.env, "OPENCODEX_API_AUTH_TOKEN");
  }
  const requestedPort = parsePortOption();
  const proxyOnly = args.includes("--proxy-only");
  const syncCodex = !proxyOnly && existsSync(CODEX_CONFIG_PATH);
  // Role first: in external mode this host has no gateway of its own, so a stale
  // journal must NOT be reverted. reconcileJournal() restores the pre-OCX native
  // provider, which would leave Codex bypassing the very gateway the ready notice
  // says clients keep using.
  const gatewayResolution = resolveGatewayMode(loadConfig());
  if (gatewayResolution.invalidEnvValue !== undefined) {
    console.warn(
      `⚠️  ${GATEWAY_MODE_ENV}=${JSON.stringify(gatewayResolution.invalidEnvValue)} is not a gateway mode (local|external); ignoring it.`,
    );
  }
  if (
    gatewayResolution.mode !== "external" &&
    syncCodex &&
    !currentExternalCodexModelProvider()
  ) {
    reconcileJournal();
  }
  const existingPid = readPid();
  if (existingPid) {
    const live = await findLiveProxy();
    if (live) {
      console.error(
        `⚠️  Proxy already running (PID ${live.pid ?? existingPid}, port ${live.port}). Use 'ocx stop' first.`,
      );
      process.exit(1);
    }
    removePid(existingPid);
  }

  if (gatewayResolution.mode === "external") {
    await runExternalGatewayMode(requestedPort);
    return;
  }

  // Interactive-only update prompt. Must run BEFORE we bind a port / write a
  // PID: choosing "Update now" installs globally and exits, so we never want a
  // live daemon holding resources while it overwrites its own binary.
  await maybeShowUpdatePrompt();

  // Port selection is check-then-bind: a concurrent `ocx start`/`ensure` can win the port
  // between the probe and Bun.serve. Soft starts may re-pick; hard-pinned `--port` retries
  // the same port only (never hop — that was the remaining PR #152 gap).
  let port = await chooseListenPort(requestedPort);
  let server: ReturnType<typeof startServer>;
  for (let attempt = 0; ; attempt++) {
    try {
      server = startServer(port);
      // Prewarm the live provider model cache as soon as the port is bound so the
      // first GUI /v1/models (and syncModelsToCodex below) share one discovery flight
      // instead of racing duplicate upstream /models fetches.
      scheduleCatalogPrewarm();
      break;
    } catch (err) {
      if (!isAddrInUse(err) || attempt >= 2) throw err;
      if (requestedPort !== undefined) {
        console.log(
          `⚠️  Port ${port} was taken while starting; waiting to retry the same port...`,
        );
        const hostname = effectiveBindHostname(loadConfig()) ?? "127.0.0.1";
        const freed = await waitForPortAvailable(port, hostname, {
          timeoutMs: 3_000,
          intervalMs: 50,
        });
        if (!freed) {
          console.error(
            `❌ Port ${port} stayed busy; refusing to hop to an ephemeral port.`,
          );
          process.exit(1);
        }
        continue;
      }
      console.log(
        `⚠️  Port ${port} was taken while starting; picking another...`,
      );
      port = await chooseListenPort(requestedPort);
    }
  }
  // A single request's streaming error must never crash the daemon serving every
  // other Codex session — capture the full stack to crash.log and stay up.
  installCrashGuards();
  writePid(process.pid);

  const config = loadConfig();
  // V14: leftover plaintext provider keys are a service defect and a CLI warning.
  // Never refuse — no OCX_SERVICE_STRICT flag exists. Names only; keys stay out of logs.
  warnInlineProviderSecrets(config);
  writeRuntimePort({
    pid: process.pid,
    port,
    hostname: config.hostname,
    ...(proxyOnly ? { proxyOnly: true } : {}),
  });
  // No pre-emptive snapshot here. `injectCodexConfig` journals the exact bytes it
  // is about to transform; snapshotting earlier only captured a baseline that could
  // already be stale by the time injection ran (#477).

  // Background proactive token refresh. No-op unless config.tokenGuardian.enabled; timer is unref'd
  // so it never keeps the process alive on its own. Stopped in syncCleanup so no refresh fires mid-drain.
  const guardian = startTokenGuardian();
  // Design B upgrade path: keep retrying the one-time opencodex→openai history migration in the
  // background — the first `ocx start` after an update usually races the Codex app's DB lock.
  // Loopback-only (legacy mode still forward-tags) and respects syncResumeHistory opt-out.
  let historyGuardian:
    ReturnType<typeof startHistoryMigrationGuardian> | undefined;

  let cleaned = false;
  let cleanupSucceeded = true;
  const syncCleanup = () => {
    if (cleaned) return cleanupSucceeded;
    cleaned = true;
    try {
      guardian.stop();
    } catch {
      /* best-effort */
    }
    try {
      historyGuardian?.stop();
    } catch {
      /* best-effort */
    }
    // Dashboard drain-and-restart (#563) must not tear down injection: the replacement
    // process expects Codex/Grok/env fences to still be in place.
    const recycling = isRecyclingForExit();
    if (!recycling && !proxyOnly) {
      try {
        revertSystemEnv();
      } catch {
        /* best-effort */
      }
    }
    removePid(process.pid);
    removeRuntimePort(process.pid);
    if (
      syncCodex &&
      !recycling &&
      !process.env.OCX_SERVICE &&
      !currentExternalCodexModelProvider()
    ) {
      try {
        const restored = restoreNativeCodex();
        if (!restored.success) {
          cleanupSucceeded = false;
          console.error(
            `⚠️  Native Codex restore failed during shutdown: ${restored.message}`,
          );
        }
      } catch (error) {
        cleanupSucceeded = false;
        console.error(
          `⚠️  Native Codex restore failed during shutdown: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    // Same ownership rule as `ocx stop`: if the installed service belongs to another home, the
    // Grok fence is shared state we must not remove — that service keeps running and would be
    // left pointing nowhere. This guard also covers signal-driven exits, which is the path that
    // would otherwise bypass handleStop's gate entirely.
    if (
      !proxyOnly &&
      !recycling &&
      !process.env.OCX_SERVICE &&
      serviceEnvironmentOwnedHere()
    ) {
      try {
        stripGrokConfig();
      } catch {
        /* best-effort restore */
      }
    }
    return cleanupSucceeded;
  };

  let shuttingDown = false;
  let shutdownStartedAt = 0;
  // Terminal Ctrl-C delivers SIGINT to the whole foreground group AND the launcher
  // forwards its own — two signals land within milliseconds. Treat a duplicate inside
  // this window as the same Ctrl-C (one graceful drain); a deliberate later press
  // escalates to an immediate force-exit ("gradual kill").
  const FORCE_AFTER_MS = 500;
  const shutdown = () => {
    const now = Date.now();
    if (shuttingDown) {
      if (now - shutdownStartedAt < FORCE_AFTER_MS) return; // near-simultaneous duplicate — ignore
      console.log("\n⏹  Force shutdown (second signal).");
      try {
        syncCleanup();
      } catch {
        /* best-effort */
      }
      process.exit(130);
    }
    shuttingDown = true;
    shutdownStartedAt = now;
    console.log("\n🛑 Shutting down opencodex proxy...");
    void (async () => {
      try {
        await drainAndShutdown(server, config.shutdownTimeoutMs ?? 5000);
      } finally {
        await closeServerSentry();
        const restored = syncCleanup(); // idempotent (cleaned-guard); also re-run by process.on("exit")
        process.exit(restored ? 0 : 1);
      }
    })();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // The launcher (bin/ocx.mjs) forwards SIGHUP too (e.g. terminal close); handle it
  // gracefully here so it drains + cleans up instead of a default immediate kill.
  process.on("SIGHUP", shutdown);
  process.on("exit", syncCleanup);

  // System-wide env injection AFTER signal handlers are registered (crash safety:
  // syncCleanup reverts even if injection itself or subsequent startup steps fail).
  if (!proxyOnly) {
    await injectSystemEnv(port, config).catch(() => {});
    // Auto-install .zshrc hook (idempotent — skips if already present).
    installShellHook();
  }

  await maybeShowStarPrompt(); // once-only Yes/No GitHub-star prompt on first interactive start
  if (syncCodex) await syncModelsToCodex(port).catch(() => {});
  if (
    syncCodex &&
    !currentExternalCodexModelProvider() &&
    !shouldInjectApiAuthHeader(config) &&
    config.syncResumeHistory !== false
  ) {
    historyGuardian = startHistoryMigrationGuardian();
  }
  // Build Desktop 3P alias registry so inbound claude-opus-4-8-{code} aliases (and legacy claude-opus-4-{code}) decode correctly.
  try {
    const { fetchAllModels } = await import("../server/management-api");
    const { visibleNativeSlugs, filterCatalogVisibleModels } =
      await import("../codex/catalog");
    const models = filterCatalogVisibleModels(
      await fetchAllModels(config),
      config,
    );
    buildDesktop3pRegistry(
      [...visibleNativeSlugs(config)],
      models.map((m) => ({
        provider: m.provider,
        id: m.id,
        contextWindow: m.contextWindow,
      })),
      config.claudeCode?.desktopProfile,
    );
  } catch {
    /* best-effort — registry rebuilds on first /v1/models call */
  }
  // Grok Build auto-registration: additive fenced block in ~/.grok/config.toml so an installed
  // grok CLI can pick opencodex-routed models without manual config. No-op when ~/.grok is
  // absent or the bind is non-loopback; removed again by stop/eject/uninstall/shutdown.
  // Deliberately a SIBLING of the Desktop-3P block above: nesting it there meant a catalog
  // failure skipped the fence entirely, even though syncGrokConfig handles that case itself.
  try {
    const { syncGrokConfig } = await import("../grok/sync");
    const r = proxyOnly
      ? { changed: false, ok: true, message: "" }
      : await syncGrokConfig(
          port,
          config,
          config.hostname ? { hostname: config.hostname } : {},
        );
    if (r.changed)
      console.log("   + Grok Build config updated (~/.grok/config.toml)");
    else if (!r.ok) console.error(`⚠️  ${r.message}`);
  } catch (err) {
    // Best-effort: grok integration must never block startup. But swallowing the error
    // silently is how a stale fence survives unnoticed — ~/.grok/config.toml keeps
    // pointing at whatever port the LAST successful sync wrote, and if that listener is
    // gone every grok turn retries against a refused connection with nothing in our log
    // to explain it. Name the failure and the one command that repairs it.
    console.error(`⚠️  ${grokSyncFailureMessage(err)}`);
  }
  if (options.block ?? true) {
    setInterval(() => {}, 60_000);
    await new Promise<void>(() => {});
  }
}

async function handleEnsure(): Promise<boolean> {
  getCodexHome();
  const config = loadConfig();
  if (
    resolveGatewayMode(config).mode !== "external" &&
    !currentExternalCodexModelProvider()
  )
    reconcileJournal();
  if (!codexAutoStartEnabled(config)) {
    console.log("Codex autostart is disabled.");
    return false;
  }
  // `ensure` runs on every Codex launch: a local proxy start here would spawn one
  // unreachable supervisor per launch on a client-only host.
  if (await externalGatewayHandled({ quiet: true })) return false;
  const live = await findLiveProxy();
  if (live) {
    await syncModelsToCodex(live.port).catch((e) => {
      console.error(
        `⚠️  Model sync skipped: ${e instanceof Error ? e.message : String(e)}`,
      );
    });
    // Ensure env file exists for already-running proxy (may have been deleted or pre-dates this feature).
    await injectSystemEnv(live.port, config).catch(() => {});
    // Refresh the Grok Build fence too (same contract as start). live.hostname is the
    // hostname the running proxy actually bound — config.hostname may have drifted.
    try {
      const { syncGrokConfig } = await import("../grok/sync");
      const g = await syncGrokConfig(
        live.port,
        config,
        live.hostname ? { hostname: live.hostname } : {},
      );
      if (g.changed)
        console.log("   + Grok Build config updated (~/.grok/config.toml)");
      else if (!g.ok) console.error(`⚠️  ${g.message}`);
    } catch (err) {
      console.error(`⚠️  ${grokSyncFailureMessage(err)}`);
    }
    console.log(`✅ Proxy running on port ${live.port}`);
    return true;
  }

  const pinPort = config.port ?? 10100;
  const child = spawn(
    process.execPath,
    startArgv(pinPort > 0 ? pinPort : undefined),
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, OCX_SERVICE: "1" },
    },
  );
  child.unref();

  const port = (await waitForProxy())?.port;
  if (!port) {
    console.error("❌ Proxy did not become healthy after starting.");
    process.exit(1);
  }
  // Deterministic fence guarantee: the spawned child injects late in its own startup, but
  // this parent returns as soon as /healthz responds — inject here too (idempotent block
  // replace) so `ocx ensure` never returns without the Grok fence in place.
  try {
    const { syncGrokConfig } = await import("../grok/sync");
    const g = await syncGrokConfig(
      port,
      config,
      config.hostname ? { hostname: config.hostname } : {},
    );
    if (g.changed)
      console.log("   + Grok Build config updated (~/.grok/config.toml)");
    else if (!g.ok) console.error(`⚠️  ${g.message}`);
  } catch (err) {
    console.error(`⚠️  ${grokSyncFailureMessage(err)}`);
  }
  // Always sync the LIVE port: after a fallback-port start, config.port still names the
  // busy preferred port — syncing that would point Codex at a dead listener.
  await syncModelsToCodex(port).catch((e) => {
    console.error(
      `⚠️  Model sync skipped: ${e instanceof Error ? e.message : String(e)}`,
    );
  });
  console.log(`✅ Proxy running on port ${port}`);
  return true;
}

/** Fixed tray action: start the proxy without depending on codexAutoStart. */
async function handleTrayProxyStart(): Promise<void> {
  if (await externalGatewayHandled()) return;
  const ok = await runTrayProxyStart({
    findLive: findLiveProxy,
    diagnoseService: () => {
      const service = diagnoseService();
      return {
        installed: service.installed,
        startable: serviceStartableFromTray(service),
        summary: service.summary,
      };
    },
    startService: () => serviceCommand("start"),
    startDirect: () => {
      const config = loadConfig();
      const port = (config.port ?? 10100) > 0 ? (config.port ?? 10100) : 10100;
      const child = spawn(process.execPath, startArgv(port), {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, OCX_SERVICE: "1" },
      });
      child.unref();
    },
    waitForProxy,
    info: (message) => console.log(message),
    error: (message) => console.error(message),
  });
  if (!ok) process.exitCode = 1;
}

async function handleTrayProxyRestart(): Promise<void> {
  if (await externalGatewayHandled()) return;
  const ok = await runTrayProxyRestart({
    stop: async () => {
      await handleStop();
      return !process.exitCode || process.exitCode === 0;
    },
    start: async () => {
      await handleTrayProxyStart();
      return !process.exitCode || process.exitCode === 0;
    },
  });
  if (!ok) process.exitCode = 1;
}

async function handleStop(options: { verifiedProxyOnly?: boolean } = {}) {
  const runtime = readRuntimePort();
  // restart already verified the live proxy's identity. Keep that snapshot even
  // if Windows shutdown removes the PID/runtime files before this second lookup.
  let proxyOnly =
    options.verifiedProxyOnly === true ||
    (runtime?.proxyOnly === true && runtime.pid === readPid());
  let stopFailed = false;
  let stoppedService = false;
  // An ownership mismatch means the service manager was never even contacted: the installed
  // service is still live and will respawn the proxy. Tearing down SHARED state in that
  // situation (native Codex config, the Grok fence) removes config out from under a running
  // service — the exact failure this flag prevents. A plain stop failure is different: we
  // tried, so local teardown still proceeds.
  let ownershipBlocked = false;
  try {
    stoppedService = stopServiceIfInstalled();
    if (stoppedService)
      console.log("🛑 Service manager stopped (won't respawn).");
  } catch (err) {
    if (isServiceOwnershipError(err)) {
      ownershipBlocked = true;
      stopFailed = true;
      console.error(`❌ ${err.message}`);
      console.error(
        "   Skipping shared teardown (native Codex restore, Grok config): the installed service is still running.",
      );
    } else {
      console.error(
        `⚠️  Service manager stop failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const pid = readPid();
  if (pid) {
    try {
      // Graceful-first (management-API drain) — on Windows this is the only path where
      // the proxy's shutdown handlers actually run; taskkill /F is the fallback inside.
      await stopProxy(pid);
      console.log(`✅ Proxy (PID ${pid}) stopped.`);
      removePid(pid);
      removeRuntimePort(pid);
    } catch (err) {
      stopFailed = true;
      console.error(`❌ Failed to stop proxy (PID ${pid}).`);
      // stopProxy throws with the reason — an ownership refusal (409) carries the
      // remediation ("run the stop from that home"). Swallowing it leaves the operator
      // with a bare failure and a manual `kill` as the obvious next move, which is the
      // exact teardown the refusal exists to prevent.
      const detail = err instanceof Error ? err.message : String(err);
      if (detail) console.error(`   ${detail}`);
    }
  } else {
    // Snapshot the stale on-disk state BEFORE the async probe: a concurrent `ocx start`
    // can write fresh records mid-probe, and the purge below must never delete those.
    const stalePidValue = readPidFileValue();
    const staleRuntimePid = readRuntimePort()?.pid ?? null;
    // Orphan recovery: a live proxy can outlive its pid file (crash, manual delete,
    // corrupt file). Identity-checked liveness still finds it via the runtime record.
    const live = await findLiveProxy();
    if (live?.pid) {
      proxyOnly = runtime?.proxyOnly === true && runtime.pid === live.pid;
      try {
        await stopProxy(live.pid);
        console.log(`✅ Proxy (PID ${live.pid}) stopped.`);
      } catch (err) {
        stopFailed = true;
        console.error(`❌ Failed to stop proxy (PID ${live.pid}).`);
        const detail = err instanceof Error ? err.message : String(err);
        if (detail) console.error(`   ${detail}`);
      }
    } else if (live) {
      stopFailed = true;
      ownershipBlocked = true;
      // A runtime-sourced endpoint is still enough evidence to preserve proxy-only
      // client state; it is not enough evidence to kill the process.
      if (live.source === "runtime" && runtime?.proxyOnly === true)
        proxyOnly = true;
      console.error(
        `❌ Live proxy endpoint on port ${live.port} has no locally verified PID; refusing to treat stop as successful.`,
      );
      console.error(
        "   Skipping shared teardown (native Codex restore, Grok config): the endpoint may still be running.",
      );
    } else if (!stoppedService) {
      console.log("No running proxy found.");
    }
    if (!stopFailed) {
      // `readPid() === null` means the snapshotted pid file was absent, invalid, dead, or
      // not ours — stale by definition. Purge (guarded by the snapshot) so `ocx update`'s
      // stop gate can't wedge on it.
      removePidIfValueIs(stalePidValue);
      removeRuntimePortIfPidIs(staleRuntimePid);
    }
  }
  if (!ownershipBlocked && !proxyOnly) {
    const r = restoreNativeCodex();
    if (r.success) console.log(`↩️  ${r.message}`);
    else {
      stopFailed = true;
      console.error(`⚠️  ${r.message}`);
    }
  }
  // Client-integrated safety net when daemon cleanup did not run (SIGKILL).
  // Ownership uncertainty must leave the client environment intact because the endpoint
  // may still be serving it; proxy-only mode likewise owns that client state.
  if (!ownershipBlocked && !proxyOnly) {
    try {
      revertSystemEnv();
    } catch {
      /* best-effort */
    }
  }
  if (!ownershipBlocked && !proxyOnly) {
    // Same safety net for the Grok Build managed block (marker-owned, idempotent).
    try {
      const g = stripGrokConfig();
      if (g.changed) console.log(`↩️  ${g.message}`);
      // A refused strip (e.g. orphaned marker) leaves the fence pointing at a dead proxy —
      // reporting success there hides a broken end state.
      else if (!g.ok) {
        stopFailed = true;
        console.error(`⚠️  ${g.message}`);
      }
    } catch {
      /* best-effort */
    }
  }
  // Set the code rather than exiting inline: `restart` and the tray coordinator call this
  // function and need it to RETURN so they can decide what to do next.
  if (stopFailed) process.exitCode = 1;
  return !stopFailed;
}

async function handleUninstall() {
  const failures: string[] = [];

  const runStep = async (
    label: string,
    step: () => void | boolean | Promise<void | boolean>,
  ) => {
    try {
      const changed = await step();
      if (changed === false) console.log(`- ${label}: not installed`);
      else console.log(`✅ ${label}`);
    } catch (err) {
      failures.push(label);
      console.error(
        `⚠️  ${label} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  await runStep("service stopped", () => stopServiceIfInstalled());

  await runStep("proxy stopped", async () => {
    const pid = readPid();
    if (!pid) return false;
    await stopProxy(pid);
    removePid(pid);
    removeRuntimePort(pid);
    return true;
  });

  await runStep("service removed", () => uninstallServiceIfInstalled());

  if (process.platform === "win32") {
    await runStep("Windows tray removed", async () => {
      const { getWindowsTrayStatus, uninstallWindowsTray } =
        await import("../tray/windows");
      const tray = getWindowsTrayStatus();
      if (!tray.installed && !tray.stale && !tray.running) return false;
      uninstallWindowsTray();
    });
  }

  await runStep("native Codex restored", () => {
    const r = restoreNativeCodex();
    if (!r.success) throw new Error(r.message);
  });

  await runStep("Grok Build config restored", () => {
    const r = stripGrokConfig();
    if (!r.ok) throw new Error(r.message);
    return r.changed;
  });

  await runStep("system env vars reverted", () => {
    const r = revertSystemEnv();
    if (
      !r.reverted &&
      r.reason !== "no tracking file" &&
      r.reason !== "not macOS"
    )
      throw new Error(r.reason ?? "revert failed");
  });

  await runStep("shell hook removed", () => {
    const r = uninstallShellHook();
    if (!r.removed && r.reason !== "not installed" && r.reason !== "not macOS")
      throw new Error(r.reason ?? "remove failed");
  });

  try {
    const { uninstallCodexShim } = await import("../codex/shim");
    const r = uninstallCodexShim();
    console.log(
      r.removed
        ? "✅ Codex autostart shim removed"
        : "- Codex autostart shim removed: not installed",
    );
  } catch (err) {
    failures.push("Codex autostart shim removed");
    console.error(
      `⚠️  Codex autostart shim removed failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (process.platform === "linux") {
    // The Desktop sync link handler lives outside ~/.opencodex. Remove it before the config directory
    // (and its ownership state) goes away, or the orphaned .desktop entry outlives the install.
    try {
      const { uninstallClaudeDesktopProtocol, DesktopProtocolRefusal } =
        await import("../claude/desktop-protocol");
      try {
        const r = uninstallClaudeDesktopProtocol();
        console.log(
          r.status === "uninstalled"
            ? "✅ Claude Desktop sync link removed"
            : "- Claude Desktop sync link removed: not installed",
        );
      } catch (err) {
        // A foreign or unversioned file with our name is not ours to remove and must not block the
        // rest of the uninstall. Any other error is a real failure: keep the config directory (and
        // its ownership state) so the removal can be retried instead of orphaning the entry.
        if (!(err instanceof DesktopProtocolRefusal)) throw err;
        console.error(
          `⚠️  Claude Desktop sync link left in place: ${err.message}`,
        );
      }
    } catch (err) {
      failures.push("Claude Desktop sync link removed");
      console.error(
        `⚠️  Claude Desktop sync link removed failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (failures.length === 0) {
    await runStep("opencodex config removed", () => {
      const result = removeOwnedConfigState(getConfigDir());
      if (result.status === "absent") return false;
      if (result.status === "removed") return true;
      const residual =
        result.residualPaths.length > 0
          ? ` Residual path(s): ${result.residualPaths.join(", ")}`
          : "";
      throw new Error(
        `${result.status} uninstall: ${result.reason ?? "config state was not removed"}.${residual}`,
      );
    });
  } else {
    console.error(
      "Leaving opencodex config/backups in place so the failed restore step can be retried.",
    );
  }

  if (failures.length > 0) {
    console.error(
      `\nUninstall finished with ${failures.length} failed step(s): ${failures.join(", ")}`,
    );
    process.exit(1);
  }
  console.log(
    "\n✅ opencodex local state removed. Remove the package with: npm uninstall -g @groeponline/opencodex",
  );
}

async function handleStatus() {
  const statusArgs = args.slice(1);
  const wantsJson = statusArgs.length === 1 && statusArgs[0] === "--json";
  if (statusArgs.length > 1 || (statusArgs.length === 1 && !wantsJson)) {
    console.error("Usage: ocx status [--json]");
    process.exit(1);
  }

  const status = await collectStatus();
  if (wantsJson) {
    console.log(JSON.stringify(status.json, null, 2));
    return;
  }

  if (proxyStatusIsUp(status)) {
    console.log(`✅ Proxy: ${status.proxyLabel}`);
  } else {
    console.log(`❌ Proxy: ${status.proxyLabel}`);
  }
  console.log(`   Health: ${status.healthLabel}`);
  for (const line of proxyRestartHintLines(status)) {
    console.log(line);
  }
  console.log(`   Dashboard: ${status.json.dashboard.url}`);
  console.log(`   Config: ${status.json.paths.config}`);
  console.log(`   PID file: ${status.json.paths.pid}`);
  console.log(`   Runtime: ${status.json.paths.runtime}`);
  console.log(
    `   Runtime source: ${status.json.runtime.source}${status.json.runtime.overrideEnv ? ` (${status.json.runtime.overrideEnv})` : ""}`,
  );
  console.log(`   Default provider: ${status.json.defaultProvider}`);
  console.log(
    `   Gateway mode: ${gatewayModeSummary(resolveGatewayMode(loadConfig()))}`,
  );
  console.log(
    `   Codex autostart: ${status.json.codexAutostart ? "enabled" : "disabled"}`,
  );
  console.log(
    `   Restart safety: ${startupHealthSummary(status.json.startup)}`,
  );
  console.log(`   Service: ${status.json.service.summary}`);
  console.log(`   ${status.json.codexShim.summary}`);
  console.log(`   Codex runtime: ${status.json.codexRuntime.path}`);
  console.log(
    `   Codex version: ${status.json.codexRuntime.version ?? "unknown"}`,
  );
  console.log(`   Codex source: ${status.json.codexRuntime.source}`);
  console.log(`   Codex home: ${status.json.codexHome.effectiveCodexHome}`);
  if (status.json.codexHome.warning) {
    console.log(`   ⚠️  ${status.json.codexHome.warning}`);
    console.log(`      Action: ${status.json.codexHome.action}`);
  }
  console.log(
    `   Catalog clamp: ${status.json.codexRuntime.catalogClamp.active ? "active" : "inactive"}`,
  );
  if (status.json.codexRuntime.catalogClamp.removedEfforts.length > 0) {
    console.log(
      `   Removed efforts: ${status.json.codexRuntime.catalogClamp.removedEfforts.join(", ")}`,
    );
  }
  if (status.json.codexRuntime.warning) {
    console.log(`   ⚠️  ${status.json.codexRuntime.warning}`);
  }
  if (status.json.codexPlugins.applicable) {
    const icon = status.json.codexPlugins.stale ? "⚠️ " : "✅";
    console.log(
      `   ${icon} Codex bundled plugins: ${status.json.codexPlugins.summary}`,
    );
    if (status.json.codexPlugins.suggestedRepair) {
      console.log(
        `      Suggested: ${status.json.codexPlugins.suggestedRepair}`,
      );
    }
  }
  const { collectOAuthHealthEntriesForCli, oauthLoginSummary } =
    await import("../oauth");
  const { formatOAuthHealthForStatus } = await import("./status-oauth");
  console.log(`   OAuth logins:`);
  for (const e of oauthLoginSummary()) {
    console.log(
      `     ${e.provider.padEnd(10)} ${e.loggedIn ? `✓ logged in${e.email ? ` (${e.email})` : ""}` : "✗ not logged in"}`,
    );
  }
  const oauthHealthBlock = formatOAuthHealthForStatus(
    await collectOAuthHealthEntriesForCli(),
  );
  if (oauthHealthBlock) {
    for (const line of oauthHealthBlock.split("\n")) {
      console.log(`   ${line}`);
    }
  }
}

function handleRecoverHistory() {
  if (args[1] !== "--legacy-openai") {
    console.error("Usage: ocx recover-history --legacy-openai");
    console.error(
      "Only use this if an older syncResumeHistory build already remapped OpenAI Codex App history to opencodex before backup support existed.",
    );
    process.exit(1);
  }
  const r = restoreLegacyOpenaiHistory();
  if (r.failed) {
    console.error(
      "⚠️  Recovery SKIPPED: the Codex history DB is locked (Codex app/IDE open?). Close it and rerun this command.",
    );
    process.exit(1);
  }
  console.log(
    `Recovered ${r.rows} legacy thread(s) to openai (${r.files} rollout file(s) updated).`,
  );
}

async function runStartWithObservability() {
  initServerSentry();
  try {
    await handleStart();
  } catch (error) {
    captureServerFailure(error);
    await closeServerSentry();
    throw error;
  }
}

switch (command) {
  case "init":
  case "setup": {
    const { runInit } = await import("./init");
    await runInit(args.slice(1));
    break;
  }
  case "start":
    await runStartWithObservability();
    break;
  case "stop": {
    // Downtime warning lives HERE, not in handleStop: `restart`/tray-restart callers
    // re-start the proxy immediately, so warning there would contradict the next line.
    if (await handleStop()) {
      console.log(
        "⚠️  Codex/Claude requests through the proxy will fail until it is restarted ('ocx start' or 'ocx service start').",
      );
    }
    break;
  }
  case "restore":
  case "eject": {
    if (args[1] === "back") {
      // Reverse switch: re-point plain `codex` at the RUNNING proxy without touching its
      // lifecycle — the counterpart of `ocx restore`. Start/stop triggers are unchanged;
      // this only re-runs the same inject (config + catalog + history) `ocx start` does.
      const live = await findLiveProxy();
      if (!live) {
        console.error(
          "No running proxy found. Run 'ocx start' — it injects opencodex automatically.",
        );
        process.exit(1);
      }
      const synced = await syncModelsToCodex(live.port);
      if (!synced.ok) {
        process.exitCode = 1;
        console.error(
          "Plain `codex` was not switched back to opencodex. Fix the reported Codex config issue and retry.",
        );
        break;
      }
      const target = collectOrcaCodexHomeDiagnostic();
      console.log(
        `Plain \`codex\` now routes through opencodex in ${target.effectiveCodexHome} (undo with: ocx restore).`,
      );
      break;
    }
    let r: { success: boolean; message: string };
    try {
      r = restoreNativeCodex();
    } catch (err) {
      r = {
        success: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
    if (r.success) console.log(`✅ ${r.message}`);
    else {
      console.error(`⚠️  ${r.message}`);
      process.exitCode = 1;
    }
    try {
      const g = stripGrokConfig();
      if (g.changed) console.log(`✅ ${g.message}`);
      else if (!g.ok) {
        console.error(`⚠️  ${g.message}`);
        process.exitCode = 1;
      }
    } catch {
      /* best-effort */
    }
    if (r.success) {
      console.log(
        "Plain `codex` now runs natively (no proxy). Switch back with: ocx restore back",
      );
    } else {
      console.error(
        "Plain `codex` was not fully restored. Inspect $CODEX_HOME/config.toml before using native Codex.",
      );
    }
    break;
  }
  case "recover-history":
    handleRecoverHistory();
    break;
  case "uninstall":
  case "remove":
    await handleUninstall();
    break;
  case "status":
    await handleStatus();
    break;
  case "doctor": {
    const { runDoctor } = await import("./doctor");
    await runDoctor(args.slice(1));
    break;
  }
  case "debug": {
    const { handleDebugCommand } = await import("./debug");
    await handleDebugCommand(args.slice(1));
    break;
  }
  case "ensure":
    await handleEnsure();
    break;
  case "login": {
    const { handleLogin } = await import("../oauth/login-cli");
    await handleLogin(args[1]);
    break;
  }
  case "logout": {
    const { removeCredential } = await import("../oauth/store");
    const name = (args[1] ?? "").trim().toLowerCase();
    await removeCredential(name);
    console.log(`Logged out of ${name || "(none)"}.`);
    break;
  }
  case "sync": {
    const flags = args.slice(1);
    const desktopOnly = flags.includes("--desktop-only");
    const codexOnly = flags.includes("--codex-only");
    if (
      flags.some(
        (flag) =>
          !["--desktop-only", "--codex-only", "--restart-codex"].includes(flag),
      ) ||
      new Set(flags).size !== flags.length ||
      (desktopOnly && (codexOnly || flags.includes("--restart-codex")))
    ) {
      console.error(
        "Usage: ocx sync [--desktop-only | --codex-only] [--restart-codex]",
      );
      process.exitCode = 1;
      break;
    }
    // Desktop is an independent client: a Codex config failure must not prevent its sync.
    const { syncClaudeDesktopLibrary } = await import("../claude/desktop-sync");
    try {
      if (!codexOnly) {
        const desktop = await syncClaudeDesktopLibrary({
          automatic: !desktopOnly,
        });
        if (desktop.status !== "skipped")
          console.log(
            `Claude Desktop: ${desktop.models} models ${desktop.status}.`,
          );
      }
    } catch (error) {
      process.exitCode = 1;
      console.error(
        error instanceof Error ? error.message : "Claude Desktop sync failed",
      );
    }
    if (desktopOnly) break;
    try {
      getCodexHome();
    } catch (error) {
      process.exitCode = 1;
      console.error(
        error instanceof Error ? error.message : "Codex home validation failed",
      );
      break;
    }
    maybeAutoRestoreCodexShim(command, args);
    if (
      !codexOnly &&
      !flags.includes("--restart-codex") &&
      !existsSync(CODEX_CONFIG_PATH)
    ) {
      console.log(
        "Codex: skipped (not configured). The proxy and other clients do not require Codex.",
      );
      break;
    }
    const restartCodex = flags.includes("--restart-codex");
    const synced = await syncModelsToCodex((await findLiveProxy())?.port);
    if (!synced.ok) {
      process.exitCode = 1;
      console.error(
        "Codex sync did not complete. Fix the reported Codex config issue and retry.",
      );
    }
    // Only warn/restart when a catalog or models_cache write actually happened. This is
    // deliberately not an `else`: refreshCodexModelCatalog runs before injectCodexConfig,
    // so a sync can fail (`ok: false`) after the catalog was already rewritten — which is
    // exactly when a long-lived app-server is holding the stale list.
    if (synced.catalogWritten || synced.cacheSynced) {
      const { afterCatalogWriteHandleAppServers } =
        await import("../codex/app-server-processes");
      afterCatalogWriteHandleAppServers({
        restart: restartCodex,
        log: console,
      });
    }
    break;
  }
  case "v2": {
    const { cmdV2 } = await import("./v2");
    process.exitCode = await cmdV2(
      args.slice(1),
      {},
      async () => (await findLiveProxy())?.port,
    );
    break;
  }
  case "sync-cache": {
    const restartCodex = args.slice(1).includes("--restart-codex");
    const { invalidateCodexModelsCache } = await import("../codex/catalog");
    // Only warn/restart when models_cache was actually rewritten from a readable catalog.
    if (invalidateCodexModelsCache()) {
      const { afterCatalogWriteHandleAppServers } =
        await import("../codex/app-server-processes");
      afterCatalogWriteHandleAppServers({
        restart: restartCodex,
        log: console,
      });
    }
    break;
  }
  case "gui": {
    const cfg = await import("../config");
    const config = cfg.loadConfig();
    // Identity-checked liveness (not the pid file + a fixed sleep): finds a fallback-port
    // proxy and waits until the spawned one actually answers before opening the browser.
    if (resolveGatewayMode(config).mode === "external") {
      const port = config.port ?? 10100;
      const hostname = effectiveBindHostname(config);
      const probe = await probeExternalGateway({ port, hostname });
      if (!probe.ok) {
        console.error(externalGatewayDownNotice(port, hostname, probe));
        process.exitCode = 1;
        break;
      }
      const guiUrl = `http://${probeHostname(hostname)}:${port}/`;
      console.log(`Opening ${guiUrl}`);
      const { openUrl } = await import("../lib/open-url");
      openUrl(guiUrl);
      break;
    }
    let live = await findLiveProxy();
    if (!live) {
      console.log("Proxy not running. Starting...");
      const child = spawn(
        process.execPath,
        startArgv(
          (config.port ?? 10100) > 0 ? (config.port ?? 10100) : undefined,
        ),
        {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: process.env,
        },
      );
      child.unref();
      live = await waitForProxy();
      if (!live) {
        console.error(
          "❌ Proxy did not become healthy after starting. Not opening the GUI.",
        );
        process.exit(1);
      }
    }
    // Open the host the proxy actually binds — `localhost` only answers for
    // loopback/wildcard binds, not a concrete LAN/IPv6 hostname.
    const guiHost = probeHostname(live?.hostname ?? config.hostname);
    const guiUrl = `http://${guiHost === "127.0.0.1" ? "localhost" : guiHost}:${live?.port ?? config.port}`;
    console.log(`Opening ${guiUrl}`);
    const { openUrl } = await import("../lib/open-url");
    openUrl(guiUrl);
    break;
  }
  case "service":
    await serviceCommand(...args.slice(1));
    break;
  case "tray": {
    const { windowsTrayCommand } = await import("../tray/windows");
    await windowsTrayCommand(args.slice(1));
    break;
  }
  case "codex-shim": {
    const { codexShimStatus, installCodexShim, uninstallCodexShim } =
      await import("../codex/shim");
    switch (args[1]) {
      case "install": {
        const r = installCodexShim();
        console.log(r.installed ? `✅ ${r.message}` : `⚠️  ${r.message}`);
        break;
      }
      case "status":
        console.log(codexShimStatus());
        break;
      case "uninstall":
      case "remove": {
        const r = uninstallCodexShim();
        console.log(r.removed ? `✅ ${r.message}` : `⚠️  ${r.message}`);
        break;
      }
      default:
        console.error(
          "Usage: ocx codex-shim <install|status|uninstall|remove>",
        );
        process.exit(1);
    }
    break;
  }
  case "update": {
    // `ocx update --help` must print usage and exit WITHOUT side effects — running the
    // real self-update stops the proxy and drops in-flight routed streams (issue #168).
    if (hasHelpFlag(args.slice(1))) {
      printSubcommandUsage("update");
      break;
    }
    const { runUpdate } = await import("../update");
    await runUpdate();
    break;
  }
  case "__refresh-version": {
    // Hidden, detached helper spawned by the update prompt to refresh the
    // cached latest version without blocking the foreground start. Not in help.
    const { refreshVersionCache } = await import("../update/notify");
    const channel = args[1] === "preview" ? "preview" : "latest";
    await refreshVersionCache(channel);
    break;
  }
  case "__tray-start":
  case "__tray-restart":
  case "__startup-health":
    await dispatchInternalCliCommand(command as InternalCliCommand, {
      trayStart: handleTrayProxyStart,
      trayRestart: handleTrayProxyRestart,
      startupHealth: async () => {
        const { collectStartupHealth } =
          await import("../codex/autostart-health");
        console.log(JSON.stringify(collectStartupHealth(loadConfig())));
      },
    });
    break;
  case "__tray-host": {
    const { runWindowsTrayHost } = await import("../tray/windows");
    await runWindowsTrayHost();
    break;
  }
  case "__gui-update-worker": {
    const jobId = args[1];
    if (!jobId) process.exit(1);
    const channel = normalizeUpdateChannel(args[2]);
    await runGuiUpdateWorker(jobId, channel, args[3] === "restart");
    break;
  }
  case "restart": {
    if (await externalGatewayHandled()) break;
    // A failed stop must not be followed by a re-inject: with a foreign service still running
    // (ownership mismatch) we would rewrite shared config we just declined to touch.
    const runtime = readRuntimePort();
    const live = runtime?.proxyOnly === true ? await findLiveProxy() : null;
    const previousPid = runtime?.pid ?? live?.pid ?? readPid() ?? null;
    // A healthy proxy OR its live PID record establishes the proxy-only mode.
    // Do not re-derive this mode after stop starts tearing down runtime files.
    const proxyOnly =
      runtime?.proxyOnly === true &&
      (live?.pid === runtime.pid || readPid() === runtime.pid);
    if (await handleStop({ verifiedProxyOnly: proxyOnly })) {
      if (proxyOnly) {
        const child = spawn(process.execPath, startArgv(runtime?.port, true), {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: process.env,
        });
        child.unref();
        // A cold Windows process-identity probe can outlive the ordinary 8s health wait.
        if (!(await waitForProxy(30_000, previousPid))) {
          console.error("Proxy did not become healthy after restarting.");
          process.exitCode = 1;
        }
      } else {
        maybeAutoRestoreCodexShim(command, args);
        const replacementExpected = await handleEnsure();
        // Derive the contract from the ensure control flow, not from one liveness
        // sample: a transient probe miss must not skip replacement identity validation.
        if (replacementExpected && !(await waitForProxy(30_000, previousPid))) {
          console.error("Proxy did not become healthy after restarting.");
          process.exitCode = 1;
        }
      }
    } else {
      console.error("↩️  Restart aborted: the proxy was not stopped cleanly.");
      process.exitCode = 1;
    }
    break;
  }
  case "health": {
    const healthArgs = args.slice(1);
    const wantsHealthJson = healthArgs.includes("--json");
    const config = loadConfig();
    if (resolveGatewayMode(config).mode === "external") {
      const port = config.port ?? 10100;
      const probe = await probeExternalGateway({
        port,
        hostname: effectiveBindHostname(config),
      });
      if (wantsHealthJson) {
        console.log(
          JSON.stringify({
            ok: probe.ok,
            pid: null,
            port: probe.ok ? port : null,
          }),
        );
      } else {
        console.log(probe.detail);
      }
      process.exit(probe.ok ? 0 : 1);
    }
    const live = await findLiveProxy();
    if (wantsHealthJson) {
      console.log(
        JSON.stringify({
          ok: !!live,
          pid: live?.pid ?? null,
          port: live?.port ?? null,
        }),
      );
    } else {
      console.log(
        live
          ? `Proxy healthy (PID ${live.pid}, port ${live.port})`
          : "Proxy not healthy",
      );
    }
    process.exit(live ? 0 : 1);
    break;
  }
  case "provider": {
    const { handleProviderCommand } = await import("./provider");
    await handleProviderCommand(args.slice(1));
    break;
  }
  case "account": {
    const { cmdAccount } = await import("./account");
    process.exitCode = await cmdAccount(args.slice(1));
    break;
  }
  case "models":
  case "model": {
    const { handleModels } = await import("./models");
    await handleModels(args.slice(1));
    break;
  }
  case "combo": {
    const { handleComboCommand } = await import("./combo");
    process.exitCode = await handleComboCommand(args.slice(1));
    break;
  }
  case "route": {
    if (args[1] !== "combo") {
      console.error("Usage: ocx route combo <subcommand>");
      process.exitCode = 2;
      break;
    }
    const { handleComboCommand } = await import("./combo");
    process.exitCode = await handleComboCommand(args.slice(2));
    break;
  }
  case "agent": {
    const { handleAgentCommand } = await import("./agent");
    process.exitCode = await handleAgentCommand(args.slice(1));
    break;
  }
  case "observe": {
    const { handleObserveCommand } = await import("./observe");
    process.exitCode = await handleObserveCommand(args.slice(1));
    break;
  }
  case "logs":
  case "usage":
  case "budgets":
  case "storage":
  case "memory":
  case "cache": {
    const { handleObserveCommand } = await import("./observe");
    process.exitCode = await handleObserveCommand([command, ...args.slice(1)]);
    break;
  }
  case "trace": {
    const { handleTraceCommand } = await import("./trace");
    process.exitCode = await handleTraceCommand(args.slice(1));
    break;
  }
  case "access": {
    const { handleAccessCommand } = await import("./access");
    process.exitCode = await handleAccessCommand(args.slice(1));
    break;
  }
  case "api-key": {
    const { handleAccessCommand } = await import("./access");
    process.exitCode = await handleAccessCommand(["key", ...args.slice(1)]);
    break;
  }
  case "grok": {
    const { handleGrokCommand } = await import("./integrations");
    process.exitCode = await handleGrokCommand(args.slice(1));
    break;
  }
  case "integration": {
    const integration = args[1];
    if (integration === "grok") {
      const { handleGrokCommand } = await import("./integrations");
      process.exitCode = await handleGrokCommand(args.slice(2));
    } else if (integration === "claude") {
      const { handleClaudeConfigCommand } = await import("./integrations");
      process.exitCode = await handleClaudeConfigCommand(args.slice(2));
    } else {
      console.error("Usage: ocx integration <claude|grok> <subcommand>");
      process.exitCode = 2;
    }
    break;
  }
  case "system": {
    const { handleSystemCommand } = await import("./system-command");
    process.exitCode = await handleSystemCommand(args.slice(1));
    break;
  }
  case "config": {
    const { handleConfigCommand } = await import("./config-command");
    process.exitCode = await handleConfigCommand(args.slice(1));
    break;
  }
  // "ocx claude-desktop" → alias van "ocx claude desktop"
  case "claude-desktop": {
    const { handleClaudeDesktopCommand } = await import("./claude-desktop");
    const exitCode = await handleClaudeDesktopCommand(args.slice(1));
    if (exitCode !== 0) process.exit(exitCode);
    break;
  }
  case "claude": {
    const { cmdClaude } = await import("./claude");
    // "ocx claude desktop" → write Desktop 3P config
    if (args[1] === "desktop") {
      const { handleClaudeDesktopCommand } = await import("./claude-desktop");
      const exitCode = await handleClaudeDesktopCommand(args.slice(2));
      if (exitCode !== 0) process.exit(exitCode);
      break;
    }
    if (args[1] === "config") {
      const { handleClaudeConfigCommand } = await import("./integrations");
      process.exitCode = await handleClaudeConfigCommand(args.slice(2));
      break;
    }
    process.exit(await cmdClaude(args.slice(1)));
    break;
  }
  case "opencode": {
    const { cmdOpencode } = await import("./opencode");
    process.exit(await cmdOpencode(args.slice(1)));
    break;
  }
  case "droid": {
    const { cmdDroid } = await import("./droid");
    process.exit(await cmdDroid(args.slice(1)));
    break;
  }
  case "preflight": {
    const { handlePreflightCommand } = await import("./preflight");
    process.exitCode = handlePreflightCommand(args.slice(1));
    break;
  }
  case "verify-receipt": {
    const { handleVerifyReceiptCommand } = await import("./preflight");
    process.exitCode = handleVerifyReceiptCommand(args.slice(1));
    break;
  }
  case "preflight-mcp": {
    const { handlePreflightMcpCommand } = await import("./preflight");
    process.exitCode = await handlePreflightMcpCommand();
    break;
  }
  case "help":
  case "--help":
  case "-h":
  case undefined:
    printUsage();
    break;
  default:
    console.error(`Unknown command: ${command}`);
    printUsage();
    process.exit(1);
}
