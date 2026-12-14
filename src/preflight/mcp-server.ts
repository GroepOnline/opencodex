#!/usr/bin/env bun
/**
 * `opencodex-preflight-mcp` — stdio MCP server exposing:
 *   - `run_stitch_preflight`: runs configured/auto-detected verify suite +
 *     domain-proof checks and writes deterministic `.stitch/verified-manifest.json`.
 *   - `verify_stitch_receipt`: fast fail-closed verification of
 *     `.stitch/verified-manifest.json` against the actual git diff & SHA-256 hashes.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { runStitchPreflight } from "./runner";
import { verifyReceiptManifest } from "./verify";

function readServerVersion(): string {
  try {
    const pkgPath = join(
      dirname(fileURLToPath(new URL("../../package.json", import.meta.url))),
      "package.json",
    );
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "1.0.0";
  } catch {
    return "1.0.0";
  }
}

export function createPreflightMcpServer(): McpServer {
  const server = new McpServer({
    name: "opencodex-preflight-mcp",
    version: readServerVersion(),
  });

  server.registerTool(
    "run_stitch_preflight",
    {
      description:
        "Run dynamically configured or auto-detected repository verification and domain-proof checks (exit 0, skipped = 0), returning actionable recovery steps on failure or writing deterministic .stitch/verified-manifest.json on 100% pass. Does not wrap git push.",
      inputSchema: {
        repoRoot: z
          .string()
          .optional()
          .describe(
            "Optional path to the repository root (defaults to current working directory).",
          ),
        baseRef: z
          .string()
          .optional()
          .describe(
            "Optional base git ref for diff calculation (auto-detected if omitted).",
          ),
        configPath: z
          .string()
          .optional()
          .describe(
            "Optional path to preflight config JSON (defaults to .stitch/preflight.json if present).",
          ),
        manifestPath: z
          .string()
          .optional()
          .describe(
            "Optional output path for the verified manifest (defaults to .stitch/verified-manifest.json).",
          ),
      },
    },
    async (args) => {
      const result = runStitchPreflight({
        repoRoot: args.repoRoot,
        baseRef: args.baseRef,
        configPath: args.configPath,
        manifestPath: args.manifestPath,
      });

      return {
        isError: !result.isOk,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );

  server.registerTool(
    "verify_stitch_receipt",
    {
      description:
        "Fast fail-closed verification of .stitch/verified-manifest.json against git diff and recomputed SHA-256 hashes of every changed file and proof artifact.",
      inputSchema: {
        repoRoot: z
          .string()
          .optional()
          .describe(
            "Optional path to the repository root (defaults to current working directory).",
          ),
        baseRef: z
          .string()
          .optional()
          .describe(
            "Optional base git ref to validate manifest baseSha against.",
          ),
        manifestPath: z
          .string()
          .optional()
          .describe(
            "Optional relative path to verified manifest (defaults to .stitch/verified-manifest.json).",
          ),
      },
    },
    async (args) => {
      const result = verifyReceiptManifest({
        repoRoot: args.repoRoot,
        baseRef: args.baseRef,
        manifestPath: args.manifestPath,
      });

      return {
        isError: !result.isValid,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );

  return server;
}

export async function startPreflightMcpServer(): Promise<void> {
  const server = createPreflightMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (import.meta.main) {
  startPreflightMcpServer().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`opencodex-preflight-mcp: ${message}\n`);
    process.exit(1);
  });
}
