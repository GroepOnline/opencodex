import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(
  fileURLToPath(new URL("../package.json", import.meta.url)),
);
const cliPath = join(repoRoot, "src", "cli", "index.ts");

function runCli(args: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync([process.execPath, cliPath, ...args], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    status: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

describe("ocx restart", () => {
  test("restart --help prints usage", () => {
    const result = runCli(["restart", "--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("ocx restart");
  });

  test("help restart shows restart help entry", () => {
    const result = runCli(["help", "restart"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Stop and restart the proxy");
    expect(result.stdout).toContain("preserving proxy-only mode");
  });
});

describe("ocx health", () => {
  test("health --help prints usage", () => {
    const result = runCli(["health", "--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("ocx health");
  });

  test("help health shows health help entry", () => {
    const result = runCli(["help", "health"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Check proxy health");
  });

  test("health exits 1 with no proxy running (isolated home)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-health-"));
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        port: 19999,
        providers: {
          openai: {
            adapter: "openai-responses",
            baseUrl: "https://chatgpt.com/backend-api/codex",
            authMode: "forward",
          },
        },
        defaultProvider: "openai",
        codexAutoStart: false,
      }),
      "utf8",
    );
    try {
      const result = runCli(["health"], { OPENCODEX_HOME: dir });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("not healthy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("health --json exits 1 with valid JSON when no proxy", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-health-json-"));
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        port: 19999,
        providers: {
          openai: {
            adapter: "openai-responses",
            baseUrl: "https://chatgpt.com/backend-api/codex",
            authMode: "forward",
          },
        },
        defaultProvider: "openai",
        codexAutoStart: false,
      }),
      "utf8",
    );
    try {
      const result = runCli(["health", "--json"], { OPENCODEX_HOME: dir });
      expect(result.status).toBe(1);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.ok).toBe(false);
      expect(parsed.pid).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
