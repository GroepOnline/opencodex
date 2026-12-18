import { durableBunRuntime } from "../lib/bun-runtime";
import {
  codexAutoStartEnabled,
  getConfigPath,
  getPidPath,
  readConfigDiagnostics,
  readPid,
  readRuntimePort,
  type RuntimePortState,
} from "../config";
import {
  diagnoseCodexBundledPlugins,
  type CodexPluginsDiagnostic,
} from "../codex/plugins-doctor";
import {
  findReachableProxyForCli,
  isOpencodexHealthz,
  probeHostname,
} from "../server/proxy-liveness";
import type { OcxConfig } from "../types";
import { diagnoseService } from "../service";
import {
  collectStartupHealth,
  type StartupHealth,
} from "../codex/autostart-health";
import { getCodexRoutingKind } from "../codex/inject";
import { diagnoseCodexShim } from "../codex/shim";
import {
  displayCodexRuntimePath,
  effortClampAppliesToRuntime,
  loadLastEffortClamp,
  resolveCodexRuntime,
} from "../codex/runtime";
import { redactSecretString, redactUserPath } from "../lib/redact";
import {
  collectOrcaCodexHomeDiagnostic,
  type OrcaCodexHomeDiagnostic,
} from "../codex/home";
import { grokFenceEndpointDrift, readGrokStatus } from "../grok/status";
import {
  collectProviderSecurityStatusAsync,
  type ProviderSecurityStatusReport,
} from "../provider-security/status";
import {
  resolveGatewayMode,
  probeExternalGateway,
} from "../server/gateway-mode";
import { effectiveBindHostname } from "../server/auth-cors";

type HealthCheck = {
  ok: boolean;
  url: string;
  message: string;
  label: string;
};

export type CliStatusJson = {
  schemaVersion: 1;
  proxy: {
    running: boolean;
    pid: number | null;
    health: {
      ok: boolean;
      url: string;
      message: string;
    };
  };
  dashboard: { url: string };
  listen: {
    port: number;
    hostname: string | null;
    source: "runtime" | "config";
  };
  paths: {
    config: string;
    pid: string;
    runtime: string;
  };
  runtime: {
    source: string;
    overrideEnv?: string;
  };
  codexAutostart: boolean;
  startup: StartupHealth;
  defaultProvider: string | null;
  /** Host role: "local" runs the gateway here, "external" consumes one elsewhere. */
  gatewayMode: "local" | "external";
  gatewayModeSource: "env" | "config" | "default";
  config: {
    source: "default" | "file" | "fallback";
    error: string | null;
  };
  service: { summary: string };
  codexShim: { summary: string };
  codexPlugins: CodexPluginsDiagnostic;
  codexRuntime: {
    path: string;
    version: string | null;
    source: string;
    newerAvailable: { path: string; version: string | null } | null;
    warning: string | null;
    catalogClamp: {
      active: boolean;
      removedEfforts: string[];
      runtimeVersion: string | null;
    };
  };
  codexHome: OrcaCodexHomeDiagnostic;
  providerSecurity: ProviderSecurityStatusReport;
};

export type CliStatusView = {
  json: CliStatusJson;
  proxyLabel: string;
  healthLabel: string;
};

/** Human `ocx status` keys off reachability, not a local killable PID. */
export function proxyStatusIsUp(status: CliStatusView): boolean {
  return status.json.proxy.running;
}

export function proxyRestartHintLines(status: CliStatusView): string[] {
  if (proxyStatusIsUp(status)) return [];
  if (status.json.gatewayMode === "external")
    return [
      "   ↳ Upstream gateway unavailable — Codex/Claude requests will fail with connection errors.",
      "     Check the upstream gateway or its tunnel; this host does not run a local gateway.",
    ];
  return [
    "   ↳ Not running — Codex/Claude requests will fail with connection errors.",
    "     Restart with 'ocx start', or install the persistent service: 'ocx service install'.",
  ];
}

function healthFromLive(
  live: { pid: number | null; version?: string; uptime?: number },
  url: string,
): HealthCheck {
  const version = typeof live.version === "string" ? ` v${live.version}` : "";
  const uptime =
    typeof live.uptime === "number"
      ? `, uptime ${Math.round(live.uptime)}s`
      : "";
  const pidNote = live.pid ? ` (pid ${live.pid})` : "";
  const message = `ok${version}${uptime}${pidNote}`;
  return { ok: true, url, message, label: `${url} ${message}` };
}

export type ListenTarget = {
  port: number;
  hostname?: string;
  source: "runtime" | "config";
  healthUrl: string;
  dashboardUrl: string;
};

export function selectListenTarget(
  config: Pick<OcxConfig, "port" | "hostname">,
  pid: number | null,
  runtimePort: RuntimePortState | null,
): ListenTarget {
  const currentRuntimePort =
    pid && runtimePort?.pid === pid ? runtimePort : null;
  const port = currentRuntimePort
    ? currentRuntimePort.port
    : (config.port ?? 10100);
  const hostname = currentRuntimePort
    ? currentRuntimePort.hostname
    : config.hostname;
  return {
    port,
    hostname,
    source: currentRuntimePort ? "runtime" : "config",
    healthUrl: `http://${probeHostname(hostname)}:${port}/healthz`,
    dashboardUrl: `http://localhost:${port}/`,
  };
}

/** Prefer live result (including authoritative null pid) over the on-disk pid file. */
export function resolveStatusPid(
  live: { pid: number | null } | null,
  pidFile: number | null,
): number | null {
  return live ? live.pid : pidFile;
}

async function checkProxyHealth(target: ListenTarget): Promise<HealthCheck> {
  const url = target.healthUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 800);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      const message = `returned HTTP ${response.status}`;
      return { ok: false, url, message, label: `${url} ${message}` };
    }
    const body = (await response.json().catch(() => null)) as {
      service?: unknown;
      status?: unknown;
      version?: unknown;
      uptime?: unknown;
    } | null;
    if (!isOpencodexHealthz(body)) {
      const message = "responded, but not an opencodex proxy";
      return { ok: false, url, message, label: `${url} ${message}` };
    }
    const version =
      typeof body?.version === "string" ? ` v${body.version}` : "";
    const uptime =
      typeof body?.uptime === "number"
        ? `, uptime ${Math.round(body.uptime)}s`
        : "";
    const message = `ok${version}${uptime}`;
    return { ok: true, url, message, label: `${url} ${message}` };
  } catch (error) {
    const reason =
      error instanceof Error && error.name === "AbortError"
        ? "timed out"
        : "unreachable";
    return { ok: false, url, message: reason, label: `${url} ${reason}` };
  } finally {
    clearTimeout(timer);
  }
}

export async function collectStatus(): Promise<CliStatusView> {
  const configDiagnostics = readConfigDiagnostics();
  const config = configDiagnostics.config;
  const gatewayResolution = resolveGatewayMode(config);
  // Prefer identity-verified liveness (runtime-port + /healthz) over ocx.pid alone (#618).
  // Pass the already-resolved diagnostics config so findLiveProxy does not re-load and
  // warn on malformed config.json (status --json must stay stderr-clean).
  const external = gatewayResolution.mode === "external";
  const live = external
    ? null
    : await findReachableProxyForCli({
        configFn: () => ({ port: config.port, hostname: config.hostname }),
      });
  const pidFile = external ? null : readPid();
  // Preserve an authoritative null from orphan/legacy liveness — do not restore pidFile.
  const pid = resolveStatusPid(live, pidFile);
  const listen = live
    ? {
        port: live.port,
        hostname: live.hostname,
        source: live.source,
        healthUrl: `http://${probeHostname(live.hostname)}:${live.port}/healthz`,
        dashboardUrl: `http://localhost:${live.port}/`,
      }
    : selectListenTarget(
        external
          ? { ...config, hostname: effectiveBindHostname(config) }
          : config,
        pidFile,
        pidFile ? readRuntimePort(pidFile) : null,
      );
  const externalProbe = external
    ? await probeExternalGateway({
        port: listen.port,
        hostname: listen.hostname,
      })
    : null;
  // A pidless reachable endpoint is commonly a local socket/SSH/Tailscale forward.
  // Do not re-probe with a shorter timeout: liveness already proved /healthz, and a
  // cold forward can fail the follow-up while `running` stays true.
  const health = externalProbe
    ? {
        ok: externalProbe.ok,
        url: listen.healthUrl,
        message: externalProbe.detail,
        label: externalProbe.detail,
      }
    : live
      ? healthFromLive(live, listen.healthUrl)
      : await checkProxyHealth(listen);
  const bunRuntime = durableBunRuntime();
  const service = diagnoseService();
  const serviceSummary = service.summary;
  const codexShim = diagnoseCodexShim();
  const codexShimSummary = codexShim.summary;
  const startup = collectStartupHealth(config, {
    service,
    shim: codexShim,
    routingKind: getCodexRoutingKind(),
  });
  const codexPlugins = diagnoseCodexBundledPlugins();
  const resolvedRuntime = (() => {
    try {
      return resolveCodexRuntime();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const redacted = redactUserPath(redactSecretString(message)).slice(
        0,
        160,
      );
      return {
        runtime: {
          command: "codex",
          version: null,
          source: "fallback" as const,
        },
        failures: [
          {
            command: "codex",
            source: "fallback" as const,
            reason: `resolve threw: ${redacted}`,
          },
        ],
        replacedConfigured: undefined,
        newerAvailable: undefined,
      };
    }
  })();
  const lastClamp = loadLastEffortClamp();
  const clampActive = effortClampAppliesToRuntime(
    lastClamp,
    resolvedRuntime.runtime,
  );
  const codexHome = collectOrcaCodexHomeDiagnostic();
  const warningParts: string[] = [];
  if (
    resolvedRuntime.replacedConfigured &&
    resolvedRuntime.replacedConfigured.from.command !==
      resolvedRuntime.runtime.command
  ) {
    warningParts.push(
      `Preferred Codex runtime is unavailable; using ${displayCodexRuntimePath(resolvedRuntime.runtime.command)} instead. Run ocx doctor for diagnosis and recovery.`,
    );
  } else if (
    resolvedRuntime.runtime.source === "fallback" &&
    resolvedRuntime.failures.length > 0 &&
    !resolvedRuntime.runtime.version
  ) {
    const detail = resolvedRuntime.failures[0]?.reason;
    warningParts.push(
      detail
        ? `No validated Codex runtime found (${detail}); falling back to \`codex\`. Run ocx doctor for diagnosis and recovery.`
        : "No validated Codex runtime found; falling back to `codex`. Run ocx doctor for diagnosis and recovery.",
    );
  }
  if (resolvedRuntime.newerAvailable) {
    warningParts.push(
      "OpenCodex is using an older Codex binary. Run ocx doctor for diagnosis and recovery.",
    );
  }
  if (clampActive) {
    warningParts.push(
      `Catalog clamp removed: ${lastClamp!.removedEfforts.join(", ")}. Run ocx doctor for diagnosis and recovery.`,
    );
  }
  // A Grok fence naming a port we are not listening on is invisible everywhere else:
  // grok retries the refused connection on its own side, so no request — and therefore
  // no log line — ever reaches us. Surface it here, where the live port is already known.
  const grokDrift = (() => {
    try {
      return grokFenceEndpointDrift(
        readGrokStatus(),
        health.ok ? listen.port : undefined,
      );
    } catch {
      return null; // reading grok's config must never break `ocx status`
    }
  })();
  if (grokDrift) {
    warningParts.push(
      `Grok Build config points at port ${grokDrift.fencePort}, but the proxy is on ` +
        `${grokDrift.livePort}; grok turns will retry against a closed port. Run 'ocx ensure' to repoint it.`,
    );
  }
  const codexRuntime = {
    path: displayCodexRuntimePath(resolvedRuntime.runtime.command),
    version: resolvedRuntime.runtime.version,
    source: resolvedRuntime.runtime.source,
    newerAvailable: resolvedRuntime.newerAvailable
      ? {
          path: displayCodexRuntimePath(resolvedRuntime.newerAvailable.command),
          version: resolvedRuntime.newerAvailable.version,
        }
      : null,
    warning: warningParts.length > 0 ? warningParts.join(" ") : null,
    catalogClamp: {
      active: clampActive,
      removedEfforts: clampActive ? (lastClamp?.removedEfforts ?? []) : [],
      runtimeVersion: clampActive ? (lastClamp?.runtimeVersion ?? null) : null,
    },
  };
  const proxyLabel = external
    ? health.ok
      ? "reachable (external gateway)"
      : "upstream unavailable"
    : live
      ? live.pid
        ? `running (PID ${live.pid})`
        : "reachable (no verified local PID; forwarded/remote endpoint)"
      : pid && health.ok
        ? `running (PID ${pid})`
        : pid
          ? `PID file points to PID ${pid}, but health check failed`
          : health.ok
            ? "reachable, but PID file is missing or stale"
            : "not running";

  const providerSecurity = await collectProviderSecurityStatusAsync(config);

  return {
    proxyLabel,
    healthLabel: health.label,
    json: {
      schemaVersion: 1,
      proxy: {
        running: external
          ? health.ok
          : Boolean(live) || Boolean(pid && health.ok),
        pid: live?.pid ?? pid,
        health: {
          ok: health.ok,
          url: health.url,
          message: health.message,
        },
      },
      dashboard: {
        url: external
          ? `http://${probeHostname(listen.hostname)}:${listen.port}/`
          : listen.dashboardUrl,
      },
      listen: {
        port: listen.port,
        hostname: listen.hostname ?? null,
        source: listen.source,
      },
      paths: {
        config: getConfigPath(),
        pid: getPidPath(),
        runtime: bunRuntime.path,
      },
      runtime: {
        source: bunRuntime.source,
        ...(bunRuntime.source === "override"
          ? { overrideEnv: bunRuntime.overrideEnv }
          : {}),
      },
      codexAutostart: codexAutoStartEnabled(config),
      startup,
      defaultProvider:
        typeof config.defaultProvider === "string"
          ? config.defaultProvider
          : null,
      gatewayMode: gatewayResolution.mode,
      gatewayModeSource: gatewayResolution.source,
      config: {
        source: configDiagnostics.source,
        error: configDiagnostics.error,
      },
      service: { summary: serviceSummary },
      codexShim: { summary: codexShimSummary },
      codexPlugins,
      codexRuntime,
      codexHome,
      providerSecurity,
    },
  };
}
