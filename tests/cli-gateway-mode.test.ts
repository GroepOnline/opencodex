/**
 * `gatewayMode: "external"` at the CLI boundary.
 *
 * The weg54 host had a tunnel owning `127.0.0.1:10100` and a gateway unit that
 * could never bind, so it restart-looped while clients stayed green. These cases
 * run the real CLI: external mode must verify the upstream and exit instead of
 * fighting for the port, and a client-only host must not spawn a proxy it cannot
 * even stop (`ocx ensure` runs on every Codex launch).
 */
import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const CLI_TEST_TIMEOUT = { timeout: 20_000 };

interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
}

function writeHome(config: Record<string, unknown>): string {
  const home = mkdtempSync(join(tmpdir(), "ocx-gateway-mode-"));
  // `ensure` resolves CODEX_HOME before it looks at the gateway role.
  mkdirSync(join(home, "codex-home"));
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  return home;
}

async function runCli(
  home: string,
  argv: string[],
  env: Record<string, string> = {},
): Promise<RunResult> {
  const started = Date.now();
  const child = Bun.spawn([process.execPath, "src/cli/index.ts", ...argv], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      USERPROFILE: home,
      SYSTEMROOT: process.env.SYSTEMROOT,
      OPENCODEX_HOME: home,
      CODEX_HOME: join(home, "codex-home"),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr, elapsedMs: Date.now() - started };
}

function baseConfig(
  port: number,
  gatewayMode?: string,
): Record<string, unknown> {
  return {
    port,
    ...(gatewayMode === undefined ? {} : { gatewayMode }),
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
      },
    },
    defaultProvider: "openai",
    codexAutoStart: true,
  };
}

test(
  "external mode verifies the upstream and never binds its port",
  async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json({ status: "ok", service: "opencodex", version: "1.5.8" }),
    });
    const home = writeHome(baseConfig(upstream.port, "external"));
    try {
      const result = await runCli(home, ["start", "--proxy-only"]);
      expect(result.stderr).toBe("");
      // The upstream still owns the port for this whole run, so exit 0 with the
      // upstream alive is proof that the CLI did not try to bind over it.
      expect(result.stdout).toContain("gatewayMode=external");
      expect(result.stdout).toContain("Not binding a local listener");
      expect(result.exitCode).toBe(0);
      expect(upstream.port).toBeGreaterThan(0);
    } finally {
      upstream.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT,
);

test(
  "external mode exits non-zero and names both repairs when the upstream is down",
  async () => {
    const port = await freePort();
    const home = writeHome(baseConfig(port, "external"));
    try {
      const result = await runCli(home, ["start", "--proxy-only"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("gatewayMode=external");
      expect(result.stderr).toContain("no opencodex gateway answers");
      expect(result.stderr).toContain('gatewayMode to "local"');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT,
);

test(
  "OCX_GATEWAY_MODE pins the role of a host whose config says local",
  async () => {
    const port = await freePort();
    const home = writeHome(baseConfig(port));
    try {
      const result = await runCli(home, ["start", "--proxy-only"], {
        OCX_GATEWAY_MODE: "external",
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("no opencodex gateway answers");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT,
);

test(
  "`ocx ensure` on a client-only host reports the upstream instead of spawning a proxy",
  async () => {
    const port = await freePort();
    const home = writeHome(baseConfig(port, "external"));
    try {
      const result = await runCli(home, ["ensure"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("no opencodex gateway answers");
      // The old path spawned a detached `start` and then waited for a proxy that
      // never appears; it printed this instead of the upstream diagnosis.
      expect(result.stdout).not.toContain("Proxy did not become healthy");
      expect(result.stdout).not.toContain("Proxy running on port");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT,
);

test(
  "external ensure and restart preserve existing Codex routing and stale journal",
  async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ status: "ok", service: "opencodex" }),
    });
    const home = writeHome(baseConfig(upstream.port, "external"));
    const configPath = join(home, "codex-home", "config.toml");
    const journalPath = join(home, "codex-home", "opencodex-journal.json");
    const routing = 'model_provider = "opencodex"\n';
    const journal = JSON.stringify({
      version: 1,
      originalConfig: Buffer.from('model_provider = "openai"\n').toString(
        "base64",
      ),
      originalProfile: null,
      pid: 2147483647,
      timestamp: new Date().toISOString(),
    });
    try {
      writeFileSync(configPath, routing);
      writeFileSync(journalPath, journal);
      for (const command of ["ensure", "restart"]) {
        const result = await runCli(home, [command]);
        expect(result.exitCode).toBe(0);
        expect(readFileSync(configPath, "utf8")).toBe(routing);
        expect(readFileSync(journalPath, "utf8")).toBe(journal);
      }
    } finally {
      upstream.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT,
);

test(
  "external GUI and restart report a down upstream instead of starting locally",
  async () => {
    const home = writeHome(baseConfig(await freePort(), "external"));
    try {
      for (const command of ["gui", "restart"]) {
        const result = await runCli(home, [command]);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("no opencodex gateway answers");
        expect(result.stdout).not.toContain("Starting...");
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT,
);

test(
  "external health and status use the configured upstream and never claim its PID",
  async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json({ status: "ok", service: "opencodex", pid: 12345 }),
    });
    const home = writeHome(baseConfig(upstream.port, "external"));
    try {
      const health = await runCli(home, ["health", "--json"]);
      expect(health.exitCode).toBe(0);
      expect(JSON.parse(health.stdout)).toEqual({
        ok: true,
        pid: null,
        port: upstream.port,
      });
      const status = await runCli(home, ["status", "--json"]);
      expect(status.exitCode).toBe(0);
      expect(JSON.parse(status.stdout)).toMatchObject({
        gatewayMode: "external",
        proxy: { running: true, pid: null, health: { ok: true } },
        listen: { port: upstream.port, source: "config" },
      });
    } finally {
      upstream.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT,
);

async function freePort(): Promise<number> {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(""),
  });
  const port = probe.port;
  probe.stop(true);
  return port;
}
