/**
 * Repeatable micro-benchmark for OAuth store read and pool-selection latency
 * and synchronous I/O counts (readFileSync, chmodSync, JSON.parse) across
 * 1, 10, and 50 pooled accounts.
 *
 * Usage:
 *   bun run scripts/bench-oauth-store-cache.ts
 */
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectOauthPoolCandidate } from "../src/availability/oauth-pool";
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
import { getAccountSet, mutateStore } from "../src/oauth/store";
import type { OcxConfig, OcxProviderConfig } from "../src/types";

const ACCOUNT_COUNTS = [1, 10, 50] as const;
const ITERATIONS = 200;

interface BenchRow {
  accounts: number;
  operation: string;
  readFileSyncPerOp: number;
  chmodSyncPerOp: number;
  jsonParsePerOp: number;
  avgMs: number;
}

function makeConfig(): OcxConfig {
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
    anthropicAccountPool: { enabled: true, autoSwitchThreshold: 80 },
    cursorAccountPool: { enabled: true },
    googleAntigravityAccountPool: { enabled: true },
  } as OcxConfig;
}

async function seedAccounts(count: number): Promise<void> {
  const expires = Date.now() + 3_600_000;
  await mutateStore((store) => {
    for (const provider of [
      "anthropic",
      "cursor",
      "google-antigravity",
    ] as const) {
      const accounts = Array.from({ length: count }, (_, i) => ({
        id: `acct-${String(i + 1).padStart(3, "0")}`,
        credential: {
          access: `access-token-${provider}-${i + 1}`,
          refresh: `refresh-token-${provider}-${i + 1}`,
          expires,
          accountId: `uid-${provider}-${i + 1}`,
          email: `user${i + 1}@example.test`,
          ...(provider === "google-antigravity"
            ? { projectId: `proj-${i + 1}` }
            : {}),
        },
        addedAt: Date.now(),
      }));
      store[provider] = {
        activeAccountId: accounts[0]!.id,
        accounts,
      };
    }
  });
}

async function countIoForOneCall(fn: () => void | Promise<void>): Promise<{
  readFileSync: number;
  chmodSync: number;
  jsonParse: number;
}> {
  const readSpy = spyOn(fs, "readFileSync");
  const chmodSpy = spyOn(fs, "chmodSync");
  const parseSpy = spyOn(JSON, "parse");

  try {
    await fn();
    return {
      readFileSync: readSpy.mock.calls.length,
      chmodSync: chmodSpy.mock.calls.length,
      jsonParse: parseSpy.mock.calls.length,
    };
  } finally {
    readSpy.mockRestore();
    chmodSpy.mockRestore();
    parseSpy.mockRestore();
  }
}

async function benchOp(
  accounts: number,
  operation: string,
  fn: (i: number) => void | Promise<void>,
): Promise<BenchRow> {
  // Warmup (ensures first-load cache fill & JIT warmup)
  for (let i = 0; i < 5; i += 1) {
    await fn(i);
  }

  const io = await countIoForOneCall(() => fn(1000));

  const start = performance.now();
  for (let i = 0; i < ITERATIONS; i += 1) {
    await fn(i);
  }
  const elapsedMs = performance.now() - start;

  return {
    accounts,
    operation,
    readFileSyncPerOp: io.readFileSync,
    chmodSyncPerOp: io.chmodSync,
    jsonParsePerOp: io.jsonParse,
    avgMs: Number((elapsedMs / ITERATIONS).toFixed(4)),
  };
}

async function main(): Promise<void> {
  const originalHome = process.env.OPENCODEX_HOME;
  const rows: BenchRow[] = [];

  try {
    for (const count of ACCOUNT_COUNTS) {
      const home = mkdtempSync(join(tmpdir(), `ocx-oauth-bench-${count}-`));
      process.env.OPENCODEX_HOME = home;
      clearAnthropicAccountPoolState();
      clearCursorAccountPoolState();
      clearGoogleAntigravityAccountPoolState();

      try {
        await seedAccounts(count);
        // Prime read once before benchmarking steady-state
        getAccountSet("anthropic");
        const config = makeConfig();
        const routedAnthropic = config.providers.anthropic as OcxProviderConfig;
        const now = Date.now();

        rows.push(
          await benchOp(count, "resolveAnthropicAccountForSession", (i) => {
            resolveAnthropicAccountForSession(`sess-a-${i % 16}`, config, now);
          }),
        );
        rows.push(
          await benchOp(count, "resolveCursorAccountForSession", (i) => {
            resolveCursorAccountForSession(`sess-c-${i % 16}`, config, now);
          }),
        );
        rows.push(
          await benchOp(
            count,
            "resolveGoogleAntigravityAccountForSession",
            (i) => {
              resolveGoogleAntigravityAccountForSession(
                `sess-g-${i % 16}`,
                config,
                now,
              );
            },
          ),
        );
        rows.push(
          await benchOp(
            count,
            "selectOauthPoolCandidate(anthropic)",
            async (i) => {
              await selectOauthPoolCandidate({
                providerName: "anthropic",
                config,
                routedProvider: routedAnthropic,
                sessionKey: `sess-p-${i % 16}`,
                now,
              });
            },
          ),
        );
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  } finally {
    if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = originalHome;
  }

  console.table(rows);
}

await main();
