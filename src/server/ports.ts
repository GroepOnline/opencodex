import { createServer } from "node:net";

/**
 * True when an error means "this port/address is already bound" — the only bind failure
 * that is safe to answer with a retry on another port. Bun/Node surface it as
 * `code: "EADDRINUSE"` or an EADDRINUSE / "address in use" message depending on the API.
 */
export function isAddrInUse(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  if (code === "EADDRINUSE") return true;
  const text = typeof message === "string" ? message.toLowerCase() : "";
  return text.includes("eaddrinuse") || text.includes("in use");
}

export async function isPortAvailable(
  port: number,
  hostname = "127.0.0.1",
): Promise<boolean> {
  return await new Promise((resolve) => {
    const server = createServer();
    // A local readiness or desktop probe can connect in the small interval after bind
    // succeeds but before close runs. `server.close()` waits for that accepted socket,
    // so discard all probe traffic rather than letting port selection hang on a client
    // that never sends or closes.
    server.on("connection", (socket) => socket.destroy());
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen({ port, host: hostname });
  });
}

export type WaitForPortOptions = {
  timeoutMs?: number;
  intervalMs?: number;
};

/** Poll until `port` accepts a bind, or until the timeout elapses. */
export async function waitForPortAvailable(
  port: number,
  hostname = "127.0.0.1",
  opts: WaitForPortOptions = {},
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const intervalMs = opts.intervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await isPortAvailable(port, hostname)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export type FindAvailablePortOptions = {
  /** How long to keep retrying the preferred port before falling back to an ephemeral port. */
  preferRetryMs?: number;
  preferRetryIntervalMs?: number;
  /**
   * When false, never bind `port: 0` — prefer-retry then throw if the preferred port
   * stays busy. Used for explicit `ocx start --port N` and service-baked pins so an
   * update restart cannot hop to a random ephemeral listener (PR #152 gap).
   */
  allowEphemeralFallback?: boolean;
};

export class PortUnavailableError extends Error {
  readonly port: number;
  constructor(port: number, hostname: string) {
    super(
      `Port ${port} on ${hostname} is still busy after prefer-retry; refusing ephemeral fallback.`,
    );
    this.name = "PortUnavailableError";
    this.port = port;
  }
}

export async function findAvailablePort(
  preferredPort: number,
  hostname = "127.0.0.1",
  opts: FindAvailablePortOptions = {},
): Promise<number> {
  const preferRetryMs = opts.preferRetryMs ?? 0;
  const allowEphemeral = opts.allowEphemeralFallback !== false;
  // Port 0 asks the OS to select an ephemeral port. Resolve it to that concrete
  // port here so callers never persist or advertise an unusable `:0` endpoint.
  if (preferredPort > 0 && preferRetryMs > 0) {
    if (
      await waitForPortAvailable(preferredPort, hostname, {
        timeoutMs: preferRetryMs,
        intervalMs: opts.preferRetryIntervalMs ?? 50,
      })
    ) {
      return preferredPort;
    }
  } else if (
    preferredPort > 0 &&
    (await isPortAvailable(preferredPort, hostname))
  ) {
    return preferredPort;
  }

  if (!allowEphemeral) {
    throw new PortUnavailableError(preferredPort, hostname);
  }

  return await new Promise((resolve, reject) => {
    const server = createServer();
    // See isPortAvailable: this is also a short-lived probe listener, not a server
    // that should retain readiness-scanner connections while closing.
    server.on("connection", (socket) => socket.destroy());
    server.once("error", reject);
    server.once("listening", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("failed to allocate an available port"));
      });
    });
    server.listen({ port: 0, host: hostname });
  });
}

export type PinnedPortConflict = {
  /** A live opencodex gateway answers `/healthz` on the port. */
  hasUpstreamAnswer: boolean;
  /** The live PID has a runtime record for this exact port. */
  isOwnPidAlive: boolean;
};

/**
 * Whether a hard-pinned start should keep waiting for its port.
 *
 * Waiting is only useful while the holder might still go away by itself — our own
 * proxy draining for an update restart. A live gateway that answers `/healthz` while
 * our PID file names nothing live is a forwarded/foreign endpoint: it will never
 * free, so waiting 30s per attempt only builds a silent restart cadence.
 */
export function shouldWaitForPinnedPort(conflict: PinnedPortConflict): boolean {
  return !conflict.hasUpstreamAnswer || conflict.isOwnPidAlive;
}

export type PortConflictGuidance = {
  port: number;
  hostname: string;
  hasUpstreamAnswer: boolean;
  isOwnPidAlive: boolean;
  /** Probe detail for the live gateway, e.g. `http://…/healthz ok v1.5.8`. */
  detail?: string;
};

/** Wildcards map to loopback; an IPv6 literal needs brackets inside a URL. */
function normalizeUrlHost(hostname: string | undefined): string {
  const trimmed = (hostname ?? "").trim();
  if (
    !trimmed ||
    trimmed === "0.0.0.0" ||
    trimmed === "::" ||
    trimmed === "[::]"
  ) {
    return "127.0.0.1";
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed;
  return trimmed.includes(":") ? `[${trimmed}]` : trimmed;
}

/** The one explanation a pinned start prints before refusing to bind. */
export function portConflictGuidance(conflict: PortConflictGuidance): string {
  const host = normalizeUrlHost(conflict.hostname);
  const target = `http://${host}:${conflict.port}`;
  if (!conflict.hasUpstreamAnswer || conflict.isOwnPidAlive) {
    return `Port ${conflict.port} on ${conflict.hostname} is still busy`;
  }
  return [
    `${target} already serves an opencodex gateway this host does not own${conflict.detail ? ` (${conflict.detail})` : ""}.`,
    "   Waiting cannot free it: a tunnel, socket unit, or another box publishes that port.",
    "   This host is a client, not the gateway:",
    '     - set `gatewayMode` to "external" in config.json (or OCX_GATEWAY_MODE=external), then `ocx stop`,',
    "     - or give this host its own port with `ocx start --port <free port>` if it really should serve.",
  ].join("\n");
}

export function shouldPersistSelectedPort(
  configPort: number | undefined,
  selectedPort: number,
  preferredPort: number,
): boolean {
  return selectedPort === preferredPort && configPort !== selectedPort;
}
