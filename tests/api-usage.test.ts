import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { managementFetch as fetch } from "./helpers/management-auth";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../src/config";
import { startServer } from "../src/server";
import type { OcxConfig } from "../src/types";
import {
  installIsolatedCodexHome,
  type IsolatedCodexHome,
} from "./helpers/isolated-codex-home";
import {
  resetUsageReadCacheForTests,
  usageReadCacheStatsForTests,
} from "../src/usage/log";
import { getBudgetTracker, resetBudgetTracker } from "../src/usage/budgets";

let testDir = "";
let previousHome: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;

function baseConfig(): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "openai",
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        authMode: "forward",
      },
    },
  } as OcxConfig;
}

function writeFixture(now: number): void {
  const lines = [
    JSON.stringify({
      requestId: "ocx-old",
      timestamp: now - 10 * 86_400_000,
      provider: "openai",
      model: "gpt-5.5",
      status: 200,
      durationMs: 12,
      usageStatus: "reported",
      usage: { inputTokens: 100, outputTokens: 50 },
      totalTokens: 150,
    }),
    JSON.stringify({
      requestId: "ocx-recent",
      timestamp: now - 1 * 86_400_000,
      provider: "openai",
      model: "gpt-5.5",
      status: 200,
      durationMs: 10,
      usageStatus: "reported",
      usage: { inputTokens: 10, outputTokens: 5 },
      totalTokens: 15,
    }),
    JSON.stringify({
      requestId: "ocx-missing",
      timestamp: now - 1 * 86_400_000,
      provider: "anthropic",
      model: "claude-x",
      surface: "claude",
      status: 200,
      durationMs: 11,
      usageStatus: "unreported",
    }),
  ];
  writeFileSync(join(testDir, "usage.jsonl"), `${lines.join("\n")}\n`, {
    mode: 0o600,
  });
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  isolatedCodexHome = installIsolatedCodexHome("ocx-api-usage-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-api-usage-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageReadCacheForTests();
  resetBudgetTracker();
  saveConfig(baseConfig());
});

afterEach(() => {
  resetBudgetTracker();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testDir) rmSync(testDir, { recursive: true, force: true });
});

describe("GET /api/usage", () => {
  test("returns documented shape with summary, days, models, providers", async () => {
    writeFixture(Date.now());
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/usage", server.url));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toHaveProperty("range");
      expect(body.surface).toBe("all");
      expect(body).toHaveProperty("summary");
      expect(body).toHaveProperty("days");
      expect(body).toHaveProperty("models");
      expect(body).toHaveProperty("providers");
      expect(Array.isArray(body.days)).toBe(true);
      expect(Array.isArray(body.models)).toBe(true);
      expect(Array.isArray(body.providers)).toBe(true);
      expect(body.summary).toMatchObject({
        p95LatencyMs: expect.any(Number),
        p95TtftMs: expect.any(Number),
        cacheReadRatio: expect.any(Number),
        ratio429: expect.any(Number),
        ratio502: expect.any(Number),
      });
    } finally {
      await server.stop(true);
    }
  });

  test("reuses only a compact summary for an unchanged revision", async () => {
    writeFixture(Date.now());
    const server = startServer(0);
    try {
      const first = await fetch(
        new URL("/api/usage?range=30d", server.url),
      ).then((res) => res.json());
      const second = await fetch(
        new URL("/api/usage?range=30d", server.url),
      ).then((res) => res.json());
      expect(second.summary).toEqual(first.summary);
      expect(usageReadCacheStatsForTests().fullReads).toBe(1);

      appendFileSync(
        join(testDir, "usage.jsonl"),
        `${JSON.stringify({
          requestId: "ocx-appended",
          timestamp: Date.now(),
          provider: "openai",
          model: "gpt-5.5",
          status: 200,
          durationMs: 1,
          usageStatus: "reported",
          usage: { inputTokens: 1, outputTokens: 1 },
          totalTokens: 2,
        })}\n`,
      );
      const changed = await fetch(
        new URL("/api/usage?range=30d", server.url),
      ).then((res) => res.json());
      expect(changed.summary.requests).toBe(first.summary.requests + 1);
      expect(usageReadCacheStatsForTests().fullReads).toBe(2);
    } finally {
      await server.stop(true);
    }
  });

  test("range=7d drops entries older than 7 days", async () => {
    writeFixture(Date.now());
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/usage?range=7d", server.url));
      const body = await res.json();
      expect(body.range).toBe("7d");
      expect(body.summary.requests).toBe(2);
      expect(body.summary.totalTokens).toBe(15);
    } finally {
      await server.stop(true);
    }
  });

  test("default range is 30d and includes the older entry", async () => {
    writeFixture(Date.now());
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/usage", server.url));
      const body = await res.json();
      expect(body.range).toBe("30d");
      expect(body.summary.requests).toBe(3);
      expect(body.summary.measuredRequests).toBe(2);
      expect(body.summary.reportedRequests).toBe(2);
      expect(body.summary.unreportedRequests).toBe(1);
      expect(body.summary.totalTokens).toBe(165);
    } finally {
      await server.stop(true);
    }
  });

  test("unknown range falls back to 30d", async () => {
    writeFixture(Date.now());
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/usage?range=quarter", server.url));
      const body = await res.json();
      expect(body.range).toBe("30d");
    } finally {
      await server.stop(true);
    }
  });

  test("filters by surface and normalizes unknown values to all", async () => {
    writeFixture(Date.now());
    const server = startServer(0);
    try {
      const codex = await fetch(
        new URL("/api/usage?range=all&surface=codex", server.url),
      ).then((res) => res.json());
      expect(codex.surface).toBe("codex");
      expect(codex.summary).toMatchObject({ requests: 2, totalTokens: 165 });
      expect(
        codex.models.map((model: { model: string }) => model.model),
      ).toEqual(["gpt-5.5"]);
      expect(
        codex.providers.map(
          (provider: { provider: string }) => provider.provider,
        ),
      ).toEqual(["openai"]);

      const claude = await fetch(
        new URL("/api/usage?range=all&surface=claude", server.url),
      ).then((res) => res.json());
      expect(claude.surface).toBe("claude");
      expect(claude.summary).toMatchObject({ requests: 1, totalTokens: 0 });
      expect(
        claude.models.map((model: { model: string }) => model.model),
      ).toEqual(["claude-x"]);
      expect(
        claude.providers.map(
          (provider: { provider: string }) => provider.provider,
        ),
      ).toEqual(["anthropic"]);

      const fallback = await fetch(
        new URL("/api/usage?range=all&surface=unknown", server.url),
      ).then((res) => res.json());
      expect(fallback.surface).toBe("all");
      expect(fallback.summary).toMatchObject({ requests: 3, totalTokens: 165 });
    } finally {
      await server.stop(true);
    }
  });

  test("read failure keeps the normalized surface in the fallback response", async () => {
    mkdirSync(join(testDir, "usage.jsonl"));
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/usage?surface=claude", server.url));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.surface).toBe("claude");
      expect(body.summary.requests).toBe(0);
      expect(body.error).toBe("read_failed");
    } finally {
      await server.stop(true);
    }
  });

  test("missing usage.jsonl returns zeroed summary, not 500", async () => {
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/usage", server.url));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.summary.requests).toBe(0);
      expect(body.summary.measuredRequests).toBe(0);
      expect(body.summary.totalTokens).toBe(0);
      expect(body.summary.coverageRatio).toBe(0);
      expect(body.budget).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("includes read-only budget summary when config.budgets is configured", async () => {
    writeFixture(Date.now());
    const cfg = baseConfig();
    cfg.budgets = {
      tokenDaily: 5_000,
      tokenWeekly: 25_000,
      costDailyEur: 10,
      alertActions: [],
    };
    saveConfig(cfg);
    getBudgetTracker(cfg.budgets).recordUsage("openai", "gpt-4o", {
      inputTokens: 300,
      outputTokens: 100,
    });

    const server = startServer(0);
    try {
      const first = await fetch(
        new URL("/api/usage?range=30d", server.url),
      ).then((res) => res.json());
      expect(first.budget).toMatchObject({
        todayTokens: 400,
        weekTokens: 400,
        limits: {
          tokenDaily: 5_000,
          tokenWeekly: 25_000,
          costDailyEur: 10,
        },
      });
      expect(typeof first.budget.todayCostEur).toBe("number");

      // Second request hits usageSummaryCache and still reflects live budget counter updates.
      getBudgetTracker(cfg.budgets).recordUsage("openai", "gpt-4o", {
        inputTokens: 50,
        outputTokens: 50,
      });
      const second = await fetch(
        new URL("/api/usage?range=30d", server.url),
      ).then((res) => res.json());
      expect(second.budget.todayTokens).toBe(500);
      expect(second.budget.weekTokens).toBe(500);
    } finally {
      await server.stop(true);
    }
  });
});
