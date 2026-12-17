import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  managementReaderStateForTests,
  readUsageSummaryForManagement,
  resetUsageReadCacheForTests,
  usageLogPath,
  usageReadCacheStatsForTests,
  type PersistedUsageEntry,
} from "../src/usage/log";
import { computeLatencyStats } from "../src/usage/percentiles";
import {
  computeExactP95,
  LatencyHistogram,
} from "../src/usage/latency-histogram";
import { UsageRollup } from "../src/usage/rollup";
import {
  summarizeUsage,
  type UsageRange,
  type UsageSurface,
} from "../src/usage/summary";

const FIXED_NOW = Date.UTC(2026, 5, 28, 15, 30, 0);
const DAY_MS = 86_400_000;

function makeEntry(
  overrides: Partial<PersistedUsageEntry> & {
    timestamp: number;
    requestId: string;
  },
): PersistedUsageEntry {
  return {
    provider: "openai",
    model: "gpt-5.5",
    status: 200,
    durationMs: 120,
    usageStatus: "reported",
    ...overrides,
  };
}

describe("LatencyHistogram", () => {
  test("matches computeLatencyStats p95 across integers, zeros, large values, and floats", () => {
    const samples = [
      0, 1, 5, 10, 12.5, 42, 255, 256, 257, 1024, 65_535, 65_536, 70_000,
      120_000.75, 500, 999.25, 333, 444, 555, 666,
    ];
    const h1 = new LatencyHistogram();
    const h2 = new LatencyHistogram();
    for (let i = 0; i < samples.length; i++) {
      if (i % 2 === 0) h1.add(samples[i]!);
      else h2.add(samples[i]!);
    }
    expect(h1.count + h2.count).toBe(samples.length);
    expect(computeExactP95([h1, h2])).toBe(computeLatencyStats(samples).p95);
    expect(computeExactP95([])).toBe(0);
  });
});

describe("UsageRollup parity with summarizeUsage", () => {
  test("preserves insertion order for ties across a partial and a complete day", () => {
    const now = new Date(2026, 5, 28, 12).getTime();
    const since = now - 7 * DAY_MS;
    const entries = [
      makeEntry({ requestId: "expired", timestamp: since - 2 * DAY_MS }),
      makeEntry({ requestId: "first", timestamp: now }),
      makeEntry({ requestId: "before", timestamp: since - 1 }),
      makeEntry({
        requestId: "second",
        timestamp: since + 1,
        provider: "anthropic",
        model: "claude-fable-5",
      }),
    ];
    const rollup = new UsageRollup();
    rollup.addAll(entries);
    const actual = rollup.summarize("7d", now);
    const expected = summarizeUsage(entries, "7d", now);

    expect(actual.models.map((row) => row.model)).toEqual(
      expected.models.map((row) => row.model),
    );
    expect(actual.providers.map((row) => row.provider)).toEqual(
      expected.providers.map((row) => row.provider),
    );
  });

  test("matches summarizeUsage across all ranges and surfaces for mixed datasets", () => {
    const entries: PersistedUsageEntry[] = [
      // Boundary day for 7d: one entry just BEFORE 7d cutoff, one just AFTER
      makeEntry({
        requestId: "boundary-before-7d",
        timestamp: FIXED_NOW - 7 * DAY_MS - 1_000,
        provider: "openai",
        model: "gpt-5.5",
        durationMs: 500,
        firstOutputMs: 50,
        usage: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 40 },
        totalTokens: 120,
      }),
      makeEntry({
        requestId: "boundary-after-7d",
        timestamp: FIXED_NOW - 7 * DAY_MS + 1_000,
        provider: "openai",
        model: "gpt-5.5",
        durationMs: 150,
        firstOutputMs: 25,
        usage: { inputTokens: 200, outputTokens: 30, cacheReadInputTokens: 60 },
        totalTokens: 230,
      }),
      // Legacy combined cachedInputTokens row (claude surface)
      makeEntry({
        requestId: "legacy-claude-cache",
        timestamp: FIXED_NOW - 2 * DAY_MS,
        provider: "anthropic",
        model: "claude-fable-5",
        surface: "claude",
        status: 200,
        durationMs: 70_000,
        firstOutputMs: 120.5,
        usage: {
          inputTokens: 744_002,
          outputTokens: 1_875,
          totalTokens: 745_877,
          cachedInputTokens: 743_998,
          cacheCreationInputTokens: 743_998,
        },
        totalTokens: 1_489_875,
      }),
      // claude-desktop should map to claude surface
      makeEntry({
        requestId: "claude-desktop-429",
        timestamp: FIXED_NOW - 1 * DAY_MS,
        provider: "anthropic",
        model: "claude-fable-5",
        surface: "claude-desktop",
        status: 429,
        durationMs: 45,
        usageStatus: "unreported",
      }),
      // Grok surface with 502 status
      makeEntry({
        requestId: "grok-502",
        timestamp: FIXED_NOW - 3 * DAY_MS,
        provider: "grok",
        model: "grok-3",
        surface: "grok",
        status: 502,
        durationMs: 310,
        usageStatus: "unsupported",
      }),
      // Antigravity canonicalization with suffix and resolvedModel
      makeEntry({
        requestId: "ag-flash-high",
        timestamp: FIXED_NOW - 4 * DAY_MS,
        provider: "google-antigravity",
        model: "gemini-3.5-flash-high",
        resolvedModel: "gemini-3.5-flash-high",
        durationMs: 210,
        firstOutputMs: 35,
        usage: { inputTokens: 1_000, outputTokens: 100 },
        totalTokens: 1_100,
      }),
      makeEntry({
        requestId: "ag-resolved-only-cost",
        timestamp: FIXED_NOW - 5 * DAY_MS,
        provider: "google-antigravity",
        model: "gemini-3.6-flash",
        resolvedModel: "gemini-pro-agent",
        durationMs: 180,
        firstOutputMs: 30,
        usage: { inputTokens: 800, outputTokens: 80 },
        totalTokens: 880,
      }),
      makeEntry({
        requestId: "ag-base-wire",
        timestamp: FIXED_NOW - 12 * DAY_MS,
        provider: "google-antigravity",
        model: "gemini-3.6-flash",
        resolvedModel: "gemini-3.6-flash-high",
        durationMs: 220,
        firstOutputMs: 40,
        usage: { inputTokens: 500, outputTokens: 50 },
        totalTokens: 550,
      }),
      // Multi-attempt combo with same-provider and cross-provider attempts
      makeEntry({
        requestId: "combo-multi",
        timestamp: FIXED_NOW - 1 * DAY_MS + 5_000,
        provider: "combo",
        model: "combo/free",
        durationMs: 410,
        firstOutputMs: 90,
        usageStatus: "estimated",
        usage: { inputTokens: 120, outputTokens: 12, estimated: true },
        totalTokens: 132,
        attempts: [
          {
            ordinal: 1,
            provider: "openai",
            model: "gpt-5.5",
            adapter: "openai-responses",
            status: 503,
            durationMs: 100,
            sendCount: 1,
            recoveryKinds: [],
            usageStatus: "estimated",
            usage: { inputTokens: 50, outputTokens: 0, estimated: true },
            totalTokens: 50,
          },
          {
            ordinal: 2,
            provider: "openai",
            model: "gpt-5.5",
            adapter: "openai-responses",
            status: 200,
            durationMs: 150,
            sendCount: 1,
            recoveryKinds: [],
            usageStatus: "reported",
            usage: { inputTokens: 40, outputTokens: 6 },
            totalTokens: 46,
          },
          {
            ordinal: 3,
            provider: "anthropic",
            model: "claude-fable-5",
            adapter: "anthropic",
            status: 200,
            durationMs: 160,
            sendCount: 1,
            recoveryKinds: [],
            usageStatus: "reported",
            usage: { inputTokens: 30, outputTokens: 6 },
            totalTokens: 36,
          },
        ],
      }),
      // Older than 30d (only included in "all")
      makeEntry({
        requestId: "old-45d",
        timestamp: FIXED_NOW - 45 * DAY_MS,
        provider: "openai-apikey",
        model: "gpt-5.6-sol-pro",
        resolvedModel: "gpt-5.6-sol",
        durationMs: 0,
        usage: { inputTokens: 300, outputTokens: 30 },
        totalTokens: 330,
      }),
    ];

    const rollup = new UsageRollup();
    // Feed in chunks to exercise incremental folding
    rollup.addAll(entries.slice(0, 4));
    rollup.addAll(entries.slice(4));

    const ranges: UsageRange[] = ["7d", "30d", "all"];
    const surfaces: UsageSurface[] = ["all", "codex", "claude", "grok"];

    const roundCost = (value: number | undefined): number | undefined =>
      value === undefined ? undefined : Number(value.toFixed(12));
    const normalizeCosts = (s: ReturnType<typeof summarizeUsage>) => ({
      ...s,
      summary: {
        ...s.summary,
        estimatedCostUsd: roundCost(s.summary.estimatedCostUsd)!,
      },
      models: s.models.map((m) => ({
        ...m,
        ...(m.estimatedCostUsd !== undefined
          ? { estimatedCostUsd: roundCost(m.estimatedCostUsd) }
          : {}),
      })),
      providers: s.providers.map((p) => ({
        ...p,
        ...(p.estimatedCostUsd !== undefined
          ? { estimatedCostUsd: roundCost(p.estimatedCostUsd) }
          : {}),
      })),
    });

    for (const range of ranges) {
      for (const surface of surfaces) {
        const expected = summarizeUsage(entries, range, FIXED_NOW, surface);
        const actual = rollup.summarize(range, FIXED_NOW, surface);
        expect(normalizeCosts(actual)).toEqual(normalizeCosts(expected));
      }
    }
  });
});

describe("Incremental async tail reader benchmark (50k rows)", () => {
  let testDir = "";
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env.OPENCODEX_HOME;
    testDir = mkdtempSync(join(tmpdir(), "ocx-usage-bench-"));
    process.env.OPENCODEX_HOME = testDir;
    resetUsageReadCacheForTests();
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (testDir) rmSync(testDir, { recursive: true, force: true });
  });

  test("50,000-row log with 10 appended rows per poll stays fast and avoids full reparsing", async () => {
    const now = Date.now();
    const totalRows = 50_000;
    const lines: string[] = new Array(totalRows);
    for (let i = 0; i < totalRows; i++) {
      const dayOffset = i % 25;
      lines[i] = JSON.stringify({
        requestId: `bench-${i}`,
        timestamp: now - dayOffset * DAY_MS - (i % 10_000),
        provider: i % 3 === 0 ? "anthropic" : "openai",
        model: i % 3 === 0 ? "claude-fable-5" : "gpt-5.5",
        surface: i % 3 === 0 ? "claude" : "codex",
        status: 200,
        durationMs: 50 + (i % 500),
        firstOutputMs: 10 + (i % 100),
        usageStatus: "reported",
        usage: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 25 },
        totalTokens: 120,
      });
    }
    writeFileSync(usageLogPath(), `${lines.join("\n")}\n`, { mode: 0o600 });

    const coldStart = performance.now();
    const initial = await readUsageSummaryForManagement("30d", now, "all");
    const coldMs = performance.now() - coldStart;
    expect(initial.summary.requests).toBe(totalRows);
    expect(usageReadCacheStatsForTests()).toEqual({
      fullReads: 1,
      tailReads: 0,
      parsedLines: totalRows,
    });

    // Append 10 rows per poll across 5 polls and measure incremental latency
    const pollTimes: number[] = [];
    for (let poll = 0; poll < 5; poll++) {
      const batch: string[] = [];
      for (let j = 0; j < 10; j++) {
        batch.push(
          JSON.stringify({
            requestId: `bench-tail-${poll}-${j}`,
            timestamp: now + poll * 100 + j,
            provider: "openai",
            model: "gpt-5.5",
            surface: "codex",
            status: 200,
            durationMs: 80 + j,
            firstOutputMs: 15 + j,
            usageStatus: "reported",
            usage: { inputTokens: 100, outputTokens: 20 },
            totalTokens: 120,
          }),
        );
      }
      appendFileSync(usageLogPath(), `${batch.join("\n")}\n`);

      const t0 = performance.now();
      const updated = await readUsageSummaryForManagement(
        "30d",
        now + 1_000,
        "all",
      );
      const elapsed = performance.now() - t0;
      pollTimes.push(elapsed);
      expect(updated.summary.requests).toBe(totalRows + (poll + 1) * 10);
    }

    const minIncrementalMs = Math.min(...pollTimes);
    expect(usageReadCacheStatsForTests()).toEqual({
      fullReads: 1,
      tailReads: 5,
      parsedLines: totalRows + 50,
    });
    expect(managementReaderStateForTests()).toEqual({
      hasState: true,
      hasRetainedEntries: false,
      offset: statSync(usageLogPath()).size,
    });
    // Generous non-flaky bound alongside the exact work-count assertions above.
    expect(minIncrementalMs).toBeLessThan(Math.max(coldMs * 2, 1_000));
  });

  test("range=all day grid produces unique contiguous calendar days across DST transitions", () => {
    // Anchor at 23:30 local time on a US fall-back DST day (2026-11-01) and span
    // back across the transition; subtracting 86_400_000 ms would collapse two
    // adjacent slots onto the same date in DST-observing timezones.
    const dstNow = new Date(2026, 10, 1, 23, 30, 0, 0).getTime();
    const entries: PersistedUsageEntry[] = [
      makeEntry({
        requestId: "dst-old",
        timestamp: new Date(2026, 9, 29, 12, 0, 0, 0).getTime(),
        usage: { inputTokens: 10, outputTokens: 5 },
        totalTokens: 15,
      }),
      makeEntry({
        requestId: "dst-now",
        timestamp: dstNow - 60_000,
        usage: { inputTokens: 20, outputTokens: 10 },
        totalTokens: 30,
      }),
    ];

    const rollup = new UsageRollup();
    for (const entry of entries) rollup.add(entry);

    const fromRollup = rollup.summarize("all", dstNow, "all");
    const fromSummary = summarizeUsage(entries, "all", dstNow, "all");
    expect(fromRollup).toEqual(fromSummary);

    const dates = fromRollup.days.map((d) => d.date);
    expect(new Set(dates).size).toBe(dates.length);
    expect(dates).toContain("2026-10-29");
    expect(dates).toContain("2026-10-30");
    expect(dates).toContain("2026-10-31");
    expect(dates).toContain("2026-11-01");
  });
});
