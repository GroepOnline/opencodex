import { afterEach, describe, expect, test } from "bun:test";
import {
  createConnection,
  createServer,
  Server as NetServer,
  type Server,
  type Socket,
} from "node:net";
import {
  findAvailablePort,
  isAddrInUse,
  isPortAvailable,
  portConflictGuidance,
  PortUnavailableError,
  shouldPersistSelectedPort,
  shouldWaitForPinnedPort,
  waitForPortAvailable,
} from "../src/server/ports";

const servers: Server[] = [];

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function listen(port = 0): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.once("listening", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("unexpected server address"));
        return;
      }
      servers.push(server);
      resolve({ server, port: address.port });
    });
    server.listen({ port, host: "127.0.0.1" });
  });
}

/**
 * Make the probe listener accept a real socket immediately before its first close.
 * Without the probe connection handler in ports.ts, the original close callback waits
 * for this client forever; this keeps the timing regression deterministic.
 */
async function expectProbeToClosePastAcceptedSocket(
  runProbe: () => Promise<unknown>,
): Promise<void> {
  const originalClose = NetServer.prototype.close as unknown as (
    this: Server,
    callback?: () => void,
  ) => Server;
  let injected = false;
  let client: Socket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  NetServer.prototype.close = function (
    this: Server,
    callback?: () => void,
  ): Server {
    if (injected) return originalClose.call(this, callback);
    injected = true;
    const address = this.address();
    if (!address || typeof address === "string")
      throw new Error("probe server was not listening");
    client = createConnection(address.port, "127.0.0.1");
    client.on("error", () => {});
    client.once("connect", () => originalClose.call(this, callback));
    return this;
  } as unknown as typeof NetServer.prototype.close;
  try {
    const completed = await Promise.race([
      runProbe().then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 1_000);
      }),
    ]);
    expect(injected).toBe(true);
    expect(completed).toBe(true);
  } finally {
    clearTimeout(timer);
    NetServer.prototype.close =
      originalClose as unknown as typeof NetServer.prototype.close;
    client?.destroy();
  }
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(close));
});

describe("port selection", () => {
  test("probe listeners close despite a connection accepted immediately before close", async () => {
    await expectProbeToClosePastAcceptedSocket(() => isPortAvailable(0));
    await expectProbeToClosePastAcceptedSocket(() => findAvailablePort(0));
  });

  test("resolves port 0 to a concrete ephemeral port", async () => {
    const selected = await findAvailablePort(0);

    expect(selected).toBeGreaterThan(0);
    expect(selected).toBeLessThanOrEqual(65535);
    expect(await isPortAvailable(selected)).toBe(true);
  });

  test("keeps the preferred port when it is free", async () => {
    const { port } = await listen();
    const server = servers.pop();
    if (server) await close(server);

    expect(await isPortAvailable(port)).toBe(true);
    expect(await findAvailablePort(port)).toBe(port);
  });

  test("falls back to another available port when the preferred port is busy", async () => {
    const { port } = await listen();

    expect(await isPortAvailable(port)).toBe(false);
    const selected = await findAvailablePort(port);
    expect(selected).not.toBe(port);
    expect(await isPortAvailable(selected)).toBe(true);
  });

  test("persists only the preferred port, not a transient fallback", () => {
    expect(shouldPersistSelectedPort(58195, 10100, 10100)).toBe(true);
    expect(shouldPersistSelectedPort(10100, 58195, 10100)).toBe(false);
    expect(shouldPersistSelectedPort(10100, 10100, 10100)).toBe(false);
  });

  test("waitForPortAvailable resolves once a busy port is released", async () => {
    const { server, port } = await listen();
    expect(await isPortAvailable(port)).toBe(false);

    const waiting = waitForPortAvailable(port, "127.0.0.1", {
      timeoutMs: 2000,
      intervalMs: 25,
    });
    await close(server);
    const idx = servers.indexOf(server);
    if (idx >= 0) servers.splice(idx, 1);

    await expect(waiting).resolves.toBe(true);
    expect(await isPortAvailable(port)).toBe(true);
  });

  test("waitForPortAvailable returns false when the port stays busy past the timeout", async () => {
    const { port } = await listen();
    await expect(
      waitForPortAvailable(port, "127.0.0.1", {
        timeoutMs: 80,
        intervalMs: 20,
      }),
    ).resolves.toBe(false);
    expect(await isPortAvailable(port)).toBe(false);
  });

  test("findAvailablePort retries the preferred port briefly before falling back", async () => {
    const { server, port } = await listen();
    expect(await isPortAvailable(port)).toBe(false);

    const pending = findAvailablePort(port, "127.0.0.1", {
      preferRetryMs: 500,
      preferRetryIntervalMs: 25,
    });
    // Free the preferred port during the retry window.
    setTimeout(() => {
      void close(server).then(() => {
        const idx = servers.indexOf(server);
        if (idx >= 0) servers.splice(idx, 1);
      });
    }, 60);

    expect(await pending).toBe(port);
  });

  test("refuses ephemeral hop when allowEphemeralFallback is false", async () => {
    const { port } = await listen();
    expect(await isPortAvailable(port)).toBe(false);
    await expect(
      findAvailablePort(port, "127.0.0.1", {
        preferRetryMs: 80,
        preferRetryIntervalMs: 20,
        allowEphemeralFallback: false,
      }),
    ).rejects.toBeInstanceOf(PortUnavailableError);
  });

  test("isAddrInUse recognizes bind conflicts by code or message and rejects everything else", () => {
    expect(
      isAddrInUse(
        Object.assign(new Error("listen failed"), { code: "EADDRINUSE" }),
      ),
    ).toBe(true);
    expect(
      isAddrInUse(
        new Error("listen EADDRINUSE: address already in use ::1:8123"),
      ),
    ).toBe(true);
    expect(
      isAddrInUse(new Error("Failed to start server. Is port 8123 in use?")),
    ).toBe(true);
    expect(
      isAddrInUse(
        Object.assign(new Error("no ipv6"), { code: "EAFNOSUPPORT" }),
      ),
    ).toBe(false);
    expect(isAddrInUse(new Error("permission denied"))).toBe(false);
    expect(isAddrInUse(null)).toBe(false);
    expect(isAddrInUse("EADDRINUSE")).toBe(false);
  });
});

/**
 * A hard-pinned start (`--port`, i.e. every service wrapper and update restart)
 * waits for the port instead of hopping. That wait is only useful while the holder
 * can still go away; these are the decisions that stop it from becoming a silent
 * 30-second restart cadence on a port a tunnel owns.
 */
describe("shouldWaitForPinnedPort", () => {
  test("waits when nothing answers: the holder may be our own draining proxy", () => {
    expect(
      shouldWaitForPinnedPort({
        hasUpstreamAnswer: false,
        isOwnPidAlive: false,
      }),
    ).toBe(true);
    expect(
      shouldWaitForPinnedPort({
        hasUpstreamAnswer: false,
        isOwnPidAlive: true,
      }),
    ).toBe(true);
  });

  test("waits when the PID file proves the listener is ours", () => {
    expect(
      shouldWaitForPinnedPort({ hasUpstreamAnswer: true, isOwnPidAlive: true }),
    ).toBe(true);
  });

  test("does not wait for a live gateway this host does not own", () => {
    expect(
      shouldWaitForPinnedPort({
        hasUpstreamAnswer: true,
        isOwnPidAlive: false,
      }),
    ).toBe(false);
  });
});

describe("portConflictGuidance", () => {
  test("names the forwarding owner instead of a generic busy port", () => {
    const guidance = portConflictGuidance({
      port: 10100,
      hostname: "127.0.0.1",
      hasUpstreamAnswer: true,
      isOwnPidAlive: false,
      detail: "http://127.0.0.1:10100/healthz ok v1.5.8",
    });
    expect(guidance).toContain("http://127.0.0.1:10100/healthz ok v1.5.8");
    expect(guidance).toContain("gatewayMode");
    expect(guidance).toContain("external");
  });

  test("brackets an IPv6 bind host so the named target is a real URL", () => {
    const guidance = portConflictGuidance({
      port: 10100,
      hostname: "::1",
      hasUpstreamAnswer: true,
      isOwnPidAlive: false,
    });
    expect(guidance).toContain("http://[::1]:10100");
    expect(guidance).not.toContain("http://::1:");
  });

  test("falls back to the busy-port wording when nothing answered", () => {
    const guidance = portConflictGuidance({
      port: 10100,
      hostname: "127.0.0.1",
      hasUpstreamAnswer: false,
      isOwnPidAlive: false,
    });
    expect(guidance).toContain("still busy");
    expect(guidance).not.toContain("gatewayMode");
  });
});
