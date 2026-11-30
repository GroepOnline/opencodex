/**
 * Gateway mode — does this host RUN the gateway, or does it only CONSUME one?
 *
 * Fleet failure this exists for (2026-11-30, weg54): a host had both
 * `ocx-tunnel.socket` (systemd socket activation → ssh -W to the real gateway on
 * bc-scan-2, owning 127.0.0.1:10100) and `opencodex-proxy.service` (a local
 * gateway that wanted the same port). The local service could never bind, so it
 * restart-looped every ~35s with `Port 10100 ... still busy after prefer-retry`
 * for as long as the unit stayed enabled — and nothing surfaced it, because the
 * tunnel kept answering health checks and every client stayed green.
 *
 * `gatewayMode: "external"` makes that state explicit and non-fatal:
 *   - `ocx start` never binds; it verifies the upstream and exits (interactive)
 *     or supervises it quietly (service-managed, so Restart=always cannot spin).
 *   - `ocx service install` refuses to create a second gateway on a port it does
 *     not own, and names the tunnel that should own it instead.
 *
 * Default stays "local": every ordinary install keeps running its own gateway.
 */

export type GatewayMode = "local" | "external";

export const GATEWAY_MODE_ENV = "OCX_GATEWAY_MODE";

/** Parse a raw value; anything unrecognised is not a mode. */
export function parseGatewayMode(value: unknown): GatewayMode | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized === "local" || normalized === "external"
    ? normalized
    : undefined;
}

export interface GatewayModeResolution {
  mode: GatewayMode;
  /** Where the value came from — used by status/doctor output, not routing. */
  source: "env" | "config" | "default";
  /** Set when an env value was present but unusable, so callers can warn once. */
  invalidEnvValue?: string;
}

/**
 * Env wins over config so a service unit can pin a host's role without editing
 * the shared config file; config wins over the "local" default.
 */
export function resolveGatewayMode(
  config: { gatewayMode?: unknown } | null | undefined,
  env: Record<string, string | undefined> = process.env,
): GatewayModeResolution {
  const rawEnv = env[GATEWAY_MODE_ENV];
  const fromEnv = parseGatewayMode(rawEnv);
  if (fromEnv) return { mode: fromEnv, source: "env" };
  // A set-but-unusable env value is reported even when config answers, so a typo in a
  // service unit cannot silently fall back to a role nobody intended.
  const invalid =
    rawEnv !== undefined && rawEnv.trim() !== ""
      ? { invalidEnvValue: rawEnv }
      : {};
  const fromConfig = parseGatewayMode(config?.gatewayMode);
  if (fromConfig) return { mode: fromConfig, source: "config", ...invalid };
  return { mode: "local", source: "default", ...invalid };
}

export function gatewayHealthUrl(port: number, hostname?: string): string {
  const host =
    !hostname || hostname === "0.0.0.0" || hostname === "::"
      ? "127.0.0.1"
      : hostname;
  return `http://${host}:${port}/healthz`;
}

export interface ExternalGatewayProbe {
  ok: boolean;
  version?: string;
  detail: string;
}

export interface ProbeExternalGatewayOptions {
  port: number;
  hostname?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * A reachable upstream answers `/healthz` with `{"status":"ok","service":"opencodex"}`.
 * Anything else — refused, timeout, foreign service, malformed body — is "not our
 * gateway", and the caller must not bind in its place.
 */
export async function probeExternalGateway(
  options: ProbeExternalGatewayOptions,
): Promise<ExternalGatewayProbe> {
  const url = gatewayHealthUrl(options.port, options.hostname);
  const timeoutMs = options.timeoutMs ?? 2000;
  const doFetch = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await doFetch(url, { signal: controller.signal });
    if (!response.ok) {
      return { ok: false, detail: `${url} answered HTTP ${response.status}` };
    }
    const body: unknown = await response.json();
    const record =
      body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    if (record["service"] !== "opencodex" || record["status"] !== "ok") {
      return { ok: false, detail: `${url} is not an opencodex gateway` };
    }
    const version =
      typeof record["version"] === "string" ? record["version"] : undefined;
    return {
      ok: true,
      detail: `${url} ok${version ? ` v${version}` : ""}`,
      ...(version ? { version } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `${url} unreachable (${message})` };
  } finally {
    clearTimeout(timer);
  }
}

export function externalGatewayReadyNotice(
  probe: ExternalGatewayProbe,
): string {
  return [
    `↪️  gatewayMode=external — ${probe.detail}`,
    "   Not binding a local listener; clients keep using that gateway.",
  ].join("\n");
}

export function externalGatewayDownNotice(
  port: number,
  hostname: string | undefined,
  probe: ExternalGatewayProbe,
): string {
  const target = gatewayHealthUrl(port, hostname);
  return [
    `❌ gatewayMode=external, but no opencodex gateway answers at ${target}`,
    `   ${probe.detail}`,
    "   Fix the upstream (or the tunnel that publishes it), then retry.",
    '   To run a gateway on this host instead: set gatewayMode to "local" in config.json',
    `   (or unset ${GATEWAY_MODE_ENV}) and pick a port that is not already taken.`,
  ].join("\n");
}

export interface ExternalSupervisorOptions {
  port: number;
  hostname?: string;
  /** Probe cadence. Kept coarse: this loop must never be a load source itself. */
  intervalMs?: number;
  timeoutMs?: number;
  probe?: (
    options: ProbeExternalGatewayOptions,
  ) => Promise<ExternalGatewayProbe>;
  log?: (line: string) => void;
  sleep?: (milliseconds: number) => Promise<void>;
  signal?: AbortSignal;
  /** Stop after N checks (tests). Omit to run until the signal aborts. */
  maxChecks?: number;
}

/**
 * Service-managed external mode stays resident instead of exiting.
 *
 * A fast `exit 0` under `Restart=always` is still a restart loop; it just looks
 * successful. Staying up and logging only state TRANSITIONS keeps the journal
 * quiet while the upstream is healthy and still leaves a breadcrumb when it is not.
 */
export async function superviseExternalGateway(
  options: ExternalSupervisorOptions,
): Promise<void> {
  const intervalMs = options.intervalMs ?? 60_000;
  const probe = options.probe ?? probeExternalGateway;
  const log = options.log ?? ((line: string) => console.log(line));
  const sleep =
    options.sleep ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const maxChecks = options.maxChecks ?? Number.POSITIVE_INFINITY;
  let lastUp: boolean | undefined;
  let checks = 0;
  while (checks < maxChecks && !options.signal?.aborted) {
    const result = await probe({
      port: options.port,
      hostname: options.hostname,
      ...(options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
    });
    if (result.ok !== lastUp) {
      log(
        result.ok
          ? externalGatewayReadyNotice(result)
          : externalGatewayDownNotice(options.port, options.hostname, result),
      );
      lastUp = result.ok;
    }
    checks += 1;
    if (checks >= maxChecks) break;
    await sleep(intervalMs);
  }
}

/** One-line summary for `ocx status` / `ocx doctor`. */
export function gatewayModeSummary(resolution: GatewayModeResolution): string {
  const suffix =
    resolution.source === "default"
      ? " (default)"
      : ` (from ${resolution.source})`;
  return `${resolution.mode}${suffix}`;
}
