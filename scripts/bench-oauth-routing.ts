/**
 * Benchmark pooled OAuth routing latency and auth.json syscall counts across
 * pool sizes 1, 10, and 50 for Anthropic, Cursor, and Google Antigravity.
 *
 * Usage:
 *   bun scripts/bench-oauth-routing.ts
 */
import * as fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spyOn } from "bun:test";
import {
  clearAnthropicAccountPoolState,
  resolveAnthropicAccountForSession,
} from "../src/oauth/anthropic-routing";
import {
  clearCursorAccountPoolState,
  resolveCursorAccountForSession,
} from "../src/oauth/cursor-routing";
import {
  clearGoogleAntigravityAccountPoolState,
  resolveGoogleAntigravityAccountForSession,
} from "../src/oauth/google-antigravity-routing";
import type { OcxConfig } from "../src/types";

type ProviderKind = "anthropic" | "cursor" | "google-antigravity";

const POOL_SIZES = [1, 10, 50] as const;
const ITERATIONS = 200;

interface BenchRow {
  provider: ProviderKind;
  poolSize: number;
  coldReads: number;
  coldStats: number;
  coldChmods: number;
  steadyReadsPerCall: number;
  steadyStatsPerCall: number;
  steadyChmodsPerCall: number;
  steadyJsonParsesPerCall: number;
  steadyAvgUs: number;
}

function makeConfig(): OcxConfig {
  return {
    port: 10100,
    providers: {},
    anthropicAccountPool: { enabled: true, strategy: "round-robin" },
    cursorAccountPool: { enabled: true, strategy: "round-robin" },
    googleAntigravityAccountPool: { enabled: true, strategy: "round-robin" },
  } as OcxConfig;
}

function buildStoreFixture(
  provider: ProviderKind,
  count: number,
): Record<string, unknown> {
  const now = Date.now();
  const accounts = Array.from({ length: count }, (_, idx) => {
    const id = `acct-${String(idx + 1).padStart(3, "0")}`;
    return {
      id,
      credential: {
        access: `access-token-${idx + 1}`,
        refresh: `refresh-token-${idx + 1}`,
        expires: now + 3_600_000,
        email: `user${idx + 1}@example.com`,
        accountId: id,
        ...(provider === "google-antigravity"
          ? { projectId: `proj-${idx + 1}` }
          : {}),
      },
      addedAt: now - idx * 1000,
    };
  });
  return {
    [provider]: {
      activeAccountId: accounts[0]!.id,
      accounts,
    },
  };
}

function resolveForProvider(
  provider: ProviderKind,
  sessionKey: string,
  config: OcxConfig,
  now: number,
): void {
  if (provider === "anthropic") {
    resolveAnthropicAccountForSession(sessionKey, config, now);
  } else if (provider === "cursor") {
    resolveCursorAccountForSession(sessionKey, config, now);
  } else {
    resolveGoogleAntigravityAccountForSession(sessionKey, config, now);
  }
}

function clearForProvider(provider: ProviderKind): void {
  if (provider === "anthropic") clearAnthropicAccountPoolState();
  else if (provider === "cursor") clearCursorAccountPoolState();
  else clearGoogleAntigravityAccountPoolState();
}

function runBenchFor(provider: ProviderKind, poolSize: number): BenchRow {
  const dir = mkdtempSync(join(tmpdir(), `ocx-bench-${provider}-${poolSize}-`));
  const authPath = join(dir, "auth.json");
  const prevHome = process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = dir;

  try {
    writeFileSync(
      authPath,
      JSON.stringify(buildStoreFixture(provider, poolSize), null, 2) + "\n",
      {
        mode: 0o600,
      },
    );
    clearForProvider(provider);
    const config = makeConfig();
    const now = Date.now();

    const readSpy = spyOn(fs, "readFileSync");
    const statSpy = spyOn(fs, "statSync");
    const chmodSpy = spyOn(fs, "chmodSync");
    const parseSpy = spyOn(JSON, "parse");

    const countAuthPath = (calls: unknown[][]) =>
      calls.filter((args) => args[0] === authPath).length;

    try {
      // Cold call (new OPENCODEX_HOME)
      readSpy.mockClear();
      statSpy.mockClear();
      chmodSpy.mockClear();
      parseSpy.mockClear();

      resolveForProvider(provider, "cold-session", config, now);
      const coldReads = countAuthPath(readSpy.mock.calls);
      const coldStats = countAuthPath(statSpy.mock.calls);
      const coldChmods = countAuthPath(chmodSpy.mock.calls);

      // Steady-state calls (unbound new sessions exercising full eligibility + strategy path)
      readSpy.mockClear();
      statSpy.mockClear();
      chmodSpy.mockClear();
      parseSpy.mockClear();

      const startNs = Bun.nanoseconds();
      for (let i = 0; i < ITERATIONS; i++) {
        resolveForProvider(provider, `steady-session-${i}`, config, now);
      }
      const elapsedNs = Bun.nanoseconds() - startNs;

      const steadyReads = countAuthPath(readSpy.mock.calls);
      const steadyStats = countAuthPath(statSpy.mock.calls);
      const steadyChmods = countAuthPath(chmodSpy.mock.calls);
      const steadyParses = parseSpy.mock.calls.length;

      return {
        provider,
        poolSize,
        coldReads,
        coldStats,
        coldChmods,
        steadyReadsPerCall: steadyReads / ITERATIONS,
        steadyStatsPerCall: steadyStats / ITERATIONS,
        steadyChmodsPerCall: steadyChmods / ITERATIONS,
        steadyJsonParsesPerCall: steadyParses / ITERATIONS,
        steadyAvgUs: elapsedNs / ITERATIONS / 1_000,
      };
    } finally {
      readSpy.mockRestore();
      statSpy.mockRestore();
      chmodSpy.mockRestore();
      parseSpy.mockRestore();
    }
  } finally {
    clearForProvider(provider);
    if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
}

function main(): void {
  const providers: ProviderKind[] = [
    "anthropic",
    "cursor",
    "google-antigravity",
  ];
  const rows: BenchRow[] = [];
  for (const provider of providers) {
    for (const poolSize of POOL_SIZES) {
      rows.push(runBenchFor(provider, poolSize));
    }
  }

  console.log(
    "provider             |  N | cold(r/s/c) | steady reads | steady stats | steady chmod | steady parse | avg us/call",
  );
  console.log(
    "---------------------+----+-------------+--------------+--------------+--------------+--------------+------------",
  );
  for (const row of rows) {
    console.log(
      `${row.provider.padEnd(20)} | ${String(row.poolSize).padStart(2)} | ` +
        `${String(row.coldReads).padStart(3)}/${String(row.coldStats).padStart(2)}/${String(row.coldChmods).padStart(2)}   | ` +
        `${row.steadyReadsPerCall.toFixed(1).padStart(12)} | ` +
        `${row.steadyStatsPerCall.toFixed(1).padStart(12)} | ` +
        `${row.steadyChmodsPerCall.toFixed(1).padStart(12)} | ` +
        `${row.steadyJsonParsesPerCall.toFixed(1).padStart(12)} | ` +
        `${row.steadyAvgUs.toFixed(2).padStart(10)}`,
    );
  }
}

main();
