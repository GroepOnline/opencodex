import { codexAutoStartEnabled } from "../config";
import {
  diagnoseLiveCheckout,
  type LiveCheckoutDiagnostic,
} from "../lib/live-checkout";
import { diagnoseService, type ServiceDiagnostic } from "../service";
import type { OcxConfig } from "../types";
import { resolveGatewayMode, type GatewayMode } from "../server/gateway-mode";
import { getCodexRoutingKind, type CodexRoutingKind } from "./inject";
import { diagnoseCodexShim, type CodexShimDiagnostic } from "./shim";

export type StartupProtection = "service" | "shim" | "none";
export type StartupHealthStatus = "native" | "protected" | "at-risk";
export type ShimCoverage = "full" | "cli-only" | "none";

export interface StartupHealthInputs {
  gatewayMode?: GatewayMode;
  routingKind: CodexRoutingKind;
  autostartEnabled: boolean;
  serviceInstalled: boolean;
  serviceViable: boolean;
  serviceEnabled: boolean;
  serviceRunning: boolean;
  serviceStale: boolean;
  serviceConflict: boolean;
  serviceSupported: boolean;
  shimInstalled: boolean;
  shimHealthy: boolean;
  platform: NodeJS.Platform;
  diagnosticStale?: boolean;
}

export interface StartupHealth {
  gatewayMode?: GatewayMode;
  status: StartupHealthStatus;
  routingKind: CodexRoutingKind;
  routingInjected: boolean;
  localRoutingDependency: boolean;
  autostartEnabled: boolean;
  rebootSafe: boolean;
  protection: StartupProtection;
  serviceInstalled: boolean;
  serviceViable: boolean;
  serviceEnabled: boolean;
  serviceRunning: boolean;
  serviceStale: boolean;
  serviceConflict: boolean;
  shimInstalled: boolean;
  shimHealthy: boolean;
  shimCoverage: ShimCoverage;
  serviceSupported: boolean;
  platform: NodeJS.Platform;
  diagnosticStale: boolean;
  recommendedCommand: string | null;
  commands: {
    installService: string;
    installShim: string;
    restoreNative: string;
  };
  /** Present on collectStartupHealth / `__startup-health`. Never includes diffs. */
  liveCheckout?: LiveCheckoutDiagnostic;
}

const COMMANDS = {
  installService: "ocx service install",
  installShim: "ocx codex-shim install",
  restoreNative: "ocx restore",
} as const;

export function deriveStartupHealth(
  inputs: StartupHealthInputs,
): StartupHealth {
  const shimEffective = inputs.autostartEnabled && inputs.shimHealthy;
  const routingInjected = inputs.routingKind === "opencodex-local";
  const localRoutingDependency =
    inputs.routingKind === "opencodex-local" ||
    inputs.routingKind === "custom-local" ||
    inputs.routingKind === "unknown";
  // Script launchers never cover Codex Desktop/app-server surfaces. This is
  // intentionally conservative on every OS and for WSL-shared Codex homes.
  const shimCoverage: ShimCoverage = !shimEffective ? "none" : "cli-only";
  // We can only credit an opencodex service/shim for routing that opencodex owns.
  // An arbitrary localhost gateway has an independent lifecycle that OCX cannot repair.
  const ownsLocalRouting =
    inputs.routingKind === "opencodex-local" &&
    inputs.gatewayMode !== "external";
  const protection: StartupProtection =
    ownsLocalRouting && inputs.serviceViable
      ? "service"
      : ownsLocalRouting && shimEffective
        ? "shim"
        : "none";
  const rebootSafe =
    !localRoutingDependency || (ownsLocalRouting && inputs.serviceViable);
  const status: StartupHealthStatus = !localRoutingDependency
    ? "native"
    : rebootSafe
      ? "protected"
      : "at-risk";
  const recommendedCommand =
    status !== "at-risk"
      ? null
      : inputs.gatewayMode === "external" ||
          inputs.routingKind === "custom-local"
        ? null // Only the external service owner can repair this lifecycle.
        : inputs.routingKind === "unknown"
          ? COMMANDS.restoreNative
          : inputs.serviceSupported
            ? COMMANDS.installService
            : COMMANDS.restoreNative;
  return {
    ...inputs,
    diagnosticStale: inputs.diagnosticStale ?? false,
    routingInjected,
    localRoutingDependency,
    status,
    rebootSafe,
    protection,
    shimCoverage,
    recommendedCommand,
    commands: { ...COMMANDS },
  };
}

export interface StartupHealthDiagnostics {
  routingKind?: CodexRoutingKind;
  service?: ServiceDiagnostic;
  shim?: CodexShimDiagnostic;
}

/** Collect current machine state without mutating config, services, or shims. */
export function collectStartupHealth(
  config: Pick<OcxConfig, "codexAutoStart" | "gatewayMode">,
  diagnostics: StartupHealthDiagnostics = {},
): StartupHealth {
  const shim = diagnostics.shim ?? diagnoseCodexShim();
  const service = diagnostics.service ?? diagnoseService();
  return {
    ...deriveStartupHealth({
      gatewayMode: resolveGatewayMode(config).mode,
      routingKind: diagnostics.routingKind ?? getCodexRoutingKind(),
      autostartEnabled: codexAutoStartEnabled(config),
      serviceInstalled: service.installed,
      serviceViable: service.viable,
      serviceEnabled: service.enabled,
      serviceRunning: service.running,
      serviceStale: service.stale,
      serviceConflict: service.conflict,
      serviceSupported: service.supported,
      shimInstalled: shim.installed,
      shimHealthy: shim.healthy,
      platform: process.platform,
    }),
    liveCheckout: diagnoseLiveCheckout(),
  };
}

export function startupHealthSummary(health: StartupHealth): string {
  if (health.status === "native")
    return health.routingKind === "custom-remote"
      ? "custom remote Codex routing (no local restart dependency)"
      : "native Codex routing (no opencodex restart dependency)";
  if (health.gatewayMode === "external")
    return "AT RISK after restart (externally managed gateway; verify the tunnel and upstream startup lifecycle)";
  if (health.protection === "service") return "protected by background service";
  const command = health.recommendedCommand ?? health.commands.restoreNative;
  if (health.routingKind === "unknown")
    return `AT RISK after restart (Codex routing could not be verified; run '${command}')`;
  if (health.routingKind === "custom-local")
    return "AT RISK after restart (externally managed local gateway; verify its own startup service and upstream availability)";
  if (health.shimCoverage === "cli-only")
    return `AT RISK for Codex Desktop after restart (launcher shim covers CLI scripts only; run '${command}')`;
  if (health.serviceConflict)
    return `AT RISK after restart (background service managers conflict; run '${command}')`;
  if (health.serviceStale)
    return `AT RISK after restart (background service files are stale; run '${command}')`;
  if (health.serviceInstalled && !health.serviceViable)
    return `AT RISK after restart (installed service is disabled, stopped, or unhealthy; run '${command}')`;
  return `AT RISK after restart (no viable background service; run '${command}')`;
}
