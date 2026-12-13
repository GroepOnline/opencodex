#!/usr/bin/env bun
/**
 * Repeatable micro-benchmark for pooled OAuth routing across pool sizes 1, 10, and 50.
 * Measures per-call latency (us) for resolve*AccountForSession across Anthropic,
 * Cursor, and Google Antigravity pools under quota, round-robin, and fill-first strategies.
 *
 * Usage: bun run scripts/bench-oauth-routing.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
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
import { clearPoolRotationState } from "../src/codex/pool-rotation";
import {
  clearAccountQuotaCache,
  setCachedProviderAccountQuotaForTests,
} from "../src/providers/quota";
import type { OcxAccountPoolRotationStrategy, OcxConfig } from "../src/types";

const POOL_SIZES = [1, 10, 50] as const;
const WARMUP_ITERS = 20;
const MEASURE_ITERS = 100;
const STRATEGIES: OcxAccountPoolRotationStrategy[] = [
  "quota",
  "round-robin",
  "fill-first",
];

function buildAuthStore(poolSize: number) {
  const expires = Date.now() + 3_600_000;
  const makeAccounts = (provider: string) =>
    Array.from({ length: poolSize }, (_, i) => {
      const id = `${provider}-acct-${String(i).padStart(3, "0")}`;
      return {
        id,
        credential: {
          access: `access-${id}`,
          refresh: `refresh-${id}`,
          expires,
          email: `${id}@example.test`,
          accountId: `uid-${id}`,
          ...(provider === "anthropic" && i % 3 === 0
            ? { source: "local-cli" as const }
            : {}),
          ...(provider === "google-antigravity"
            ? { projectId: `proj-${id}` }
            : {}),
        },
        addedAt: Date.now() - i * 1000,
      };
    });

  const anthropicAccounts = makeAccounts("anthropic");
  const cursorAccounts = makeAccounts("cursor");
  const antigravityAccounts = makeAccounts("google-antigravity");

  return {
    anthropic: {
      activeAccountId: anthropicAccounts[0]!.id,
      accounts: anthropicAccounts,
    },
    cursor: {
      activeAccountId: cursorAccounts[0]!.id,
      accounts: cursorAccounts,
    },
    "google-antigravity": {
      activeAccountId: antigravityAccounts[0]!.id,
      accounts: antigravityAccounts,
    },
  };
}

function makeConfig(strategy: OcxAccountPoolRotationStrategy): OcxConfig {
  return {
    port: 0,
    defaultProvider: "anthropic",
    providers: {
      anthropic: {
        adapter: "anthropic",
        baseUrl: "https://api.anthropic.com",
        authMode: "oauth",
      },
      cursor: {
        adapter: "cursor",
        baseUrl: "https://api2.cursor.sh",
        authMode: "oauth",
      },
      "google-antigravity": {
        adapter: "google-antigravity",
        baseUrl: "https://cloudcode-pa.googleapis.com",
        authMode: "oauth",
      },
    },
    anthropicAccountPool: { enabled: true, autoSwitchThreshold: 80, strategy },
    cursorAccountPool: { enabled: true, autoSwitchThreshold: 80, strategy },
    googleAntigravityAccountPool: {
      enabled: true,
      autoSwitchThreshold: 80,
      strategy,
    },
  } as OcxConfig;
}

interface BenchResult {
  provider: string;
  strategy: OcxAccountPoolRotationStrategy;
  poolSize: number;
  avgUs: number;
  totalMs: number;
}

function runBench(): BenchResult[] {
  const originalHome = process.env.OPENCODEX_HOME;
  const results: BenchResult[] = [];

  for (const poolSize of POOL_SIZES) {
    const home = mkdtempSync(join(tmpdir(), `ocx-oauth-bench-${poolSize}-`));
    try {
      process.env.OPENCODEX_HOME = home;
      const store = buildAuthStore(poolSize);
      writeFileSync(join(home, "auth.json"), JSON.stringify(store), {
        mode: 0o600,
      });

      // Put active account above threshold so quota & fill-first exercise full pool scan
      setCachedProviderAccountQuotaForTests(
        "anthropic",
        store.anthropic.activeAccountId,
        {
          fiveHourPercent: 95,
        },
      );
      setCachedProviderAccountQuotaForTests(
        "cursor",
        store.cursor.activeAccountId,
        {
          monthlyPercent: 95,
        },
      );
      setCachedProviderAccountQuotaForTests(
        "google-antigravity",
        store["google-antigravity"].activeAccountId,
        {
          fiveHourPercent: 95,
        },
      );

      const runners: Array<{
        provider: string;
        fn: (sessionKey: string, config: OcxConfig, now: number) => unknown;
      }> = [
        { provider: "anthropic", fn: resolveAnthropicAccountForSession },
        { provider: "cursor", fn: resolveCursorAccountForSession },
        {
          provider: "google-antigravity",
          fn: resolveGoogleAntigravityAccountForSession,
        },
      ];

      for (const strategy of STRATEGIES) {
        const config = makeConfig(strategy);
        for (const runner of runners) {
          clearAnthropicAccountPoolState();
          clearCursorAccountPoolState();
          clearGoogleAntigravityAccountPoolState();
          clearPoolRotationState();
          const now = Date.now();

          for (let i = 0; i < WARMUP_ITERS; i++) {
            runner.fn(`warmup-${poolSize}-${strategy}-${i}`, config, now);
          }

          const start = performance.now();
          for (let i = 0; i < MEASURE_ITERS; i++) {
            runner.fn(`session-${poolSize}-${strategy}-${i}`, config, now);
          }
          const totalMs = performance.now() - start;
          const avgUs = (totalMs * 1000) / MEASURE_ITERS;
          results.push({
            provider: runner.provider,
            strategy,
            poolSize,
            avgUs,
            totalMs,
          });
        }
      }
    } finally {
      clearAnthropicAccountPoolState();
      clearCursorAccountPoolState();
      clearGoogleAntigravityAccountPoolState();
      clearPoolRotationState();
      clearAccountQuotaCache("anthropic");
      clearAccountQuotaCache("cursor");
      clearAccountQuotaCache("google-antigravity");
      if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = originalHome;
      rmSync(home, { recursive: true, force: true });
    }
  }

  return results;
}

const results = runBench();
console.log(
  "provider            | strategy    | N=1 (us) | N=10 (us) | N=50 (us) | 50x/1x ratio",
);
console.log(
  "--------------------+-------------+----------+-----------+-----------+-------------",
);
for (const provider of ["anthropic", "cursor", "google-antigravity"]) {
  for (const strategy of STRATEGIES) {
    const r1 = results.find(
      (r) =>
        r.provider === provider && r.strategy === strategy && r.poolSize === 1,
    )!;
    const r10 = results.find(
      (r) =>
        r.provider === provider && r.strategy === strategy && r.poolSize === 10,
    )!;
    const r50 = results.find(
      (r) =>
        r.provider === provider && r.strategy === strategy && r.poolSize === 50,
    )!;
    const ratio = r50.avgUs / Math.max(r1.avgUs, 0.001);
    console.log(
      `${provider.padEnd(19)} | ${strategy.padEnd(11)} | ${r1.avgUs.toFixed(1).padStart(8)} | ${r10.avgUs.toFixed(1).padStart(9)} | ${r50.avgUs.toFixed(1).padStart(9)} | ${ratio.toFixed(2).padStart(11)}x`,
    );
  }
}
