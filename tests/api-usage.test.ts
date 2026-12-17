import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { managementFetch as fetch } from "./helpers/management-auth";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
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
  saveConfig(baseConfig());
});

afterEach(() => {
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

  test("tails appended rows incrementally without reparsing the existing prefix", async () => {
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
      expect(usageReadCacheStatsForTests()).toEqual({
        fullReads: 1,
        tailReads: 0,
        parsedLines: 3,
      });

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
      expect(usageReadCacheStatsForTests()).toEqual({
        fullReads: 1,
        tailReads: 1,
        parsedLines: 4,
      });

      // Switching range and surface serves from the same synchronized rollup state
      // without triggering another full or tail read.
      const sevenDay = await fetch(
        new URL("/api/usage?range=7d&surface=codex", server.url),
      ).then((res) => res.json());
      const allClaude = await fetch(
        new URL("/api/usage?range=all&surface=claude", server.url),
      ).then((res) => res.json());
      expect(sevenDay.summary.requests).toBe(2);
      expect(allClaude.summary.requests).toBe(1);
      expect(usageReadCacheStatsForTests()).toEqual({
        fullReads: 1,
        tailReads: 1,
        parsedLines: 4,
      });
    } finally {
      await server.stop(true);
    }
  });

  test("coalesces concurrent polls across different ranges and surfaces into one tail read", async () => {
    writeFixture(Date.now());
    const server = startServer(0);
    try {
      await fetch(new URL("/api/usage?range=30d", server.url));
      expect(usageReadCacheStatsForTests()).toEqual({
        fullReads: 1,
        tailReads: 0,
        parsedLines: 3,
      });

      appendFileSync(
        join(testDir, "usage.jsonl"),
        `${JSON.stringify({
          requestId: "ocx-concurrent-grok",
          timestamp: Date.now(),
          provider: "grok",
          model: "grok-3",
          surface: "grok",
          status: 200,
          durationMs: 25,
          usageStatus: "reported",
          usage: { inputTokens: 20, outputTokens: 10 },
          totalTokens: 30,
        })}\n`,
      );

      const [r7d, r30d, rAllGrok] = await Promise.all([
        fetch(new URL("/api/usage?range=7d&surface=all", server.url)).then(
          (res) => res.json(),
        ),
        fetch(new URL("/api/usage?range=30d&surface=codex", server.url)).then(
          (res) => res.json(),
        ),
        fetch(new URL("/api/usage?range=all&surface=grok", server.url)).then(
          (res) => res.json(),
        ),
      ]);
      expect(r7d.summary.requests).toBe(3);
      expect(r30d.summary.requests).toBe(2);
      expect(rAllGrok.summary.requests).toBe(1);
      expect(usageReadCacheStatsForTests()).toEqual({
        fullReads: 1,
        tailReads: 1,
        parsedLines: 4,
      });
    } finally {
      await server.stop(true);
    }
  });

  test("defers partial trailing lines without newline until the write completes", async () => {
    writeFixture(Date.now());
    const server = startServer(0);
    try {
      const initial = await fetch(
        new URL("/api/usage?range=30d", server.url),
      ).then((res) => res.json());
      expect(initial.summary.requests).toBe(3);

      const fullRow = JSON.stringify({
        requestId: "ocx-partial-line",
        timestamp: Date.now(),
        provider: "openai",
        model: "gpt-5.5",
        status: 200,
        durationMs: 5,
        usageStatus: "reported",
        usage: { inputTokens: 8, outputTokens: 2 },
        totalTokens: 10,
      });
      const splitAt = Math.floor(fullRow.length / 2);
      appendFileSync(join(testDir, "usage.jsonl"), fullRow.slice(0, splitAt));

      const midWrite = await fetch(
        new URL("/api/usage?range=30d", server.url),
      ).then((res) => res.json());
      expect(midWrite.summary.requests).toBe(3);
      expect(usageReadCacheStatsForTests()).toEqual({
        fullReads: 1,
        tailReads: 0,
        parsedLines: 3,
      });

      appendFileSync(
        join(testDir, "usage.jsonl"),
        `${fullRow.slice(splitAt)}\n`,
      );
      const completed = await fetch(
        new URL("/api/usage?range=30d", server.url),
      ).then((res) => res.json());
      expect(completed.summary.requests).toBe(4);
      expect(completed.summary.totalTokens).toBe(
        initial.summary.totalTokens + 10,
      );
      expect(usageReadCacheStatsForTests()).toEqual({
        fullReads: 1,
        tailReads: 1,
        parsedLines: 4,
      });
    } finally {
      await server.stop(true);
    }
  });

  test("rebuilds rollups on truncation, prefix rewrite, inode replacement, and OPENCODEX_HOME change", async () => {
    const now = Date.now();
    writeFixture(now);
    const server = startServer(0);
    const secondHome = mkdtempSync(join(tmpdir(), "ocx-api-usage-home2-"));
    try {
      const first = await fetch(
        new URL("/api/usage?range=30d", server.url),
      ).then((res) => res.json());
      expect(first.summary.requests).toBe(3);
      expect(usageReadCacheStatsForTests().fullReads).toBe(1);

      // 1. Truncate / shorter overwrite
      const shortRow = `${JSON.stringify({
        requestId: "ocx-truncated",
        timestamp: now,
        provider: "openai",
        model: "gpt-5.5",
        status: 200,
        durationMs: 7,
        usageStatus: "reported",
        usage: { inputTokens: 4, outputTokens: 1 },
        totalTokens: 5,
      })}\n`;
      writeFileSync(join(testDir, "usage.jsonl"), shortRow, { mode: 0o600 });
      const afterTruncate = await fetch(
        new URL("/api/usage?range=30d", server.url),
      ).then((res) => res.json());
      expect(afterTruncate.summary.requests).toBe(1);
      expect(afterTruncate.summary.totalTokens).toBe(5);
      expect(usageReadCacheStatsForTests().fullReads).toBe(2);

      // 2. Longer in-place overwrite with different prefix bytes
      const rewrittenRows =
        [
          JSON.stringify({
            requestId: "ocx-rewritten-1",
            timestamp: now,
            provider: "openai",
            model: "gpt-5.5",
            status: 200,
            durationMs: 8,
            usageStatus: "reported",
            usage: { inputTokens: 10, outputTokens: 10 },
            totalTokens: 20,
          }),
          JSON.stringify({
            requestId: "ocx-rewritten-2",
            timestamp: now,
            provider: "openai",
            model: "gpt-5.5",
            status: 200,
            durationMs: 9,
            usageStatus: "reported",
            usage: { inputTokens: 10, outputTokens: 10 },
            totalTokens: 20,
          }),
        ].join("\n") + "\n";
      writeFileSync(join(testDir, "usage.jsonl"), rewrittenRows, {
        mode: 0o600,
      });
      const afterRewrite = await fetch(
        new URL("/api/usage?range=30d", server.url),
      ).then((res) => res.json());
      expect(afterRewrite.summary.requests).toBe(2);
      expect(afterRewrite.summary.totalTokens).toBe(40);
      expect(usageReadCacheStatsForTests().fullReads).toBe(3);

      // 3. Replace file inode atomically via temp file + renameSync
      const usagePath = join(testDir, "usage.jsonl");
      const prevIno = statSync(usagePath).ino;
      const replacementPath = join(testDir, "usage.jsonl.replacement");
      const replacedRows =
        [
          JSON.stringify({
            requestId: "ocx-replaced-1",
            timestamp: now,
            provider: "openai",
            model: "gpt-5.5",
            status: 200,
            durationMs: 11,
            usageStatus: "reported",
            usage: { inputTokens: 15, outputTokens: 15 },
            totalTokens: 30,
          }),
          JSON.stringify({
            requestId: "ocx-replaced-2",
            timestamp: now,
            provider: "openai",
            model: "gpt-5.5",
            status: 200,
            durationMs: 12,
            usageStatus: "reported",
            usage: { inputTokens: 15, outputTokens: 15 },
            totalTokens: 30,
          }),
        ].join("\n") + "\n";
      writeFileSync(replacementPath, replacedRows, { mode: 0o600 });
      renameSync(replacementPath, usagePath);
      expect(statSync(usagePath).ino).not.toBe(prevIno);
      const afterInodeReplace = await fetch(
        new URL("/api/usage?range=30d", server.url),
      ).then((res) => res.json());
      expect(afterInodeReplace.summary.requests).toBe(2);
      expect(afterInodeReplace.summary.totalTokens).toBe(60);
      expect(usageReadCacheStatsForTests().fullReads).toBe(4);

      // 4. Switch OPENCODEX_HOME without calling resetUsageReadCacheForTests
      await server.stop(true);
      writeFileSync(join(secondHome, "usage.jsonl"), shortRow, { mode: 0o600 });
      process.env.OPENCODEX_HOME = secondHome;
      saveConfig(baseConfig());
      const secondServer = startServer(0);
      try {
        const afterHomeSwitch = await fetch(
          new URL("/api/usage?range=30d", secondServer.url),
        ).then((res) => res.json());
        expect(afterHomeSwitch.summary.requests).toBe(1);
        expect(afterHomeSwitch.summary.totalTokens).toBe(5);
        expect(usageReadCacheStatsForTests().fullReads).toBe(5);
      } finally {
        await secondServer.stop(true);
      }
    } finally {
      process.env.OPENCODEX_HOME = testDir;
      rmSync(secondHome, { recursive: true, force: true });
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
    } finally {
      await server.stop(true);
    }
  });
});
