import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managementFetch as fetch } from "./helpers/management-auth";
import {
  installIsolatedCodexHome,
  type IsolatedCodexHome,
} from "./helpers/isolated-codex-home";
import { saveConfig } from "../src/config";
import {
  recordOwnedConfigPath,
  removeOwnedConfigState,
} from "../src/lib/config-ownership";
import { startServer } from "../src/server";
import { MANAGEMENT_CONTRACT_VERSION } from "../src/server/contract-version";
import { buildHealthContract } from "../src/server/health-contract";
import type { OcxConfig } from "../src/types";
import {
  appendUsageEntry,
  flushUsageLog,
  listUsageLogFiles,
  readRecentUsageEntries,
  readUsageEntries,
  readUsageEntriesSince,
  readUsageFileAsync,
  resetUsageReadCacheForTests,
  skipMissingUsageFile,
  statUsageFileRevisionAsync,
  usageLogDir,
  usageLogPath,
  usagePartitionDateKey,
  usagePartitionPath,
  type PersistedUsageEntry,
} from "../src/usage/log";
import {
  summarizeUsageForManagement,
  usagePartitionCacheStatsForTests,
} from "../src/usage/partition-rollup";
import {
  summarizeUsage,
  type UsageRange,
  type UsageSurface,
} from "../src/usage/summary";
import { backupState } from "../scripts/backup-state";
import {
  createBackup,
  inventoryStore,
  runReconcile,
  verifyBackup,
} from "../scripts/state-reconcile";

const DAY_MS = 86_400_000;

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

function makeEntry(
  id: string,
  timestamp: number,
  overrides: Partial<PersistedUsageEntry> = {},
): PersistedUsageEntry {
  return {
    requestId: id,
    timestamp,
    provider: "openai",
    model: "gpt-5.5",
    status: 200,
    durationMs: 120,
    firstOutputMs: 45,
    usageStatus: "reported",
    usage: {
      inputTokens: 100,
      outputTokens: 40,
      cacheReadInputTokens: 20,
    },
    totalTokens: 140,
    ...overrides,
  };
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  isolatedCodexHome = installIsolatedCodexHome("ocx-usage-parts-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-usage-parts-"));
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

describe("daily-rotated usage log partitions", () => {
  test("a removed usage partition is skipped, but unexpected read errors propagate", async () => {
    const dateKey = "2026-06-11";
    const path = usagePartitionPath(dateKey);
    const file = { path, dateKey, isLegacy: false };
    mkdirSync(usageLogDir(), { recursive: true });
    writeFileSync(path, "");
    expect((await statUsageFileRevisionAsync(file))?.path).toBe(path);

    rmSync(path);
    expect(await statUsageFileRevisionAsync(file)).toBeNull();
    expect(await skipMissingUsageFile(() => readUsageFileAsync(file))).toBeNull();

    mkdirSync(path);
    await expect(statUsageFileRevisionAsync(file)).rejects.toThrow("not a regular file");
  });

  test("routes appended entries to usage/usage-YYYY-MM-DD.jsonl by timestamp", () => {
    const day1 = Date.UTC(2026, 5, 10, 14, 0, 0);
    const day2 = Date.UTC(2026, 5, 11, 9, 30, 0);
    appendUsageEntry(makeEntry("r-day1-a", day1));
    appendUsageEntry(makeEntry("r-day2-a", day2));
    appendUsageEntry(makeEntry("r-day1-b", day1 + 60_000));
    flushUsageLog();

    expect(existsSync(usageLogPath())).toBe(false);
    expect(existsSync(usagePartitionPath("2026-06-10"))).toBe(true);
    expect(existsSync(usagePartitionPath("2026-06-11"))).toBe(true);

    const files = listUsageLogFiles();
    expect(files.map((f) => f.dateKey)).toEqual(["2026-06-10", "2026-06-11"]);
    expect(readUsageEntries().map((e) => e.requestId)).toEqual([
      "r-day1-a",
      "r-day1-b",
      "r-day2-a",
    ]);
  });

  test("GET /api/usage?range=7d reads at most 8 partitions cold and only today on warm append", async () => {
    const now = Date.now();
    // Seed 90 daily partitions (D-89 .. D-0)
    for (let offset = 89; offset >= 0; offset -= 1) {
      const ts = now - offset * DAY_MS;
      const dateKey = usagePartitionDateKey(ts);
      const partPath = usagePartitionPath(dateKey);
      mkdirSync(usageLogDir(), { recursive: true });
      writeFileSync(
        partPath,
        `${JSON.stringify(
          makeEntry(`hist-${offset}`, ts, {
            durationMs: 50 + offset * 3,
            firstOutputMs: 10 + offset,
            status: offset % 10 === 0 ? 429 : 200,
          }),
        )}\n`,
        { mode: 0o600 },
      );
    }

    const server = startServer(0);
    try {
      // Cold 7d query must read at most 8 partitions
      const cold = await fetch(new URL("/api/usage?range=7d", server.url)).then(
        (r) => r.json(),
      );
      const afterCold = usagePartitionCacheStatsForTests();
      expect(afterCold.partitionReads).toBeLessThanOrEqual(8);
      expect(afterCold.partitionReads).toBeGreaterThanOrEqual(7);
      expect(afterCold.partitionCacheHits).toBe(0);
      expect(cold.summary.requests).toBeGreaterThanOrEqual(7);

      // Warm poll with no writes hits usageSummaryCache (0 new partition reads)
      const warmUnchanged = await fetch(
        new URL("/api/usage?range=7d", server.url),
      ).then((r) => r.json());
      expect(warmUnchanged.summary).toEqual(cold.summary);
      expect(usagePartitionCacheStatsForTests().partitionReads).toBe(
        afterCold.partitionReads,
      );

      // Append a new request to today's partition: only today's partition is re-read
      appendUsageEntry(makeEntry("live-today", now + 1_000));
      flushUsageLog();

      const afterAppend = await fetch(
        new URL("/api/usage?range=7d", server.url),
      ).then((r) => r.json());
      const statsAfterAppend = usagePartitionCacheStatsForTests();
      expect(afterAppend.summary.requests).toBe(cold.summary.requests + 1);
      expect(statsAfterAppend.partitionReads).toBe(
        afterCold.partitionReads + 1,
      );
      expect(statsAfterAppend.partitionCacheHits).toBe(
        afterCold.partitionReads - 1,
      );
    } finally {
      await server.stop(true);
    }
  });

  test("summarizeUsageForManagement matches summarizeUsage identically across legacy + partitioned logs", async () => {
    const now = Date.UTC(2026, 6, 15, 18, 30, 0);
    // Legacy usage.jsonl with mixed old and recent entries
    const legacyEntries: PersistedUsageEntry[] = [
      makeEntry("leg-40d", now - 40 * DAY_MS, {
        surface: "codex",
        durationMs: 500,
        firstOutputMs: 90,
        status: 502,
      }),
      makeEntry("leg-12d", now - 12 * DAY_MS, {
        surface: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        durationMs: 320,
        firstOutputMs: 60,
        usage: {
          inputTokens: 400,
          outputTokens: 120,
          cacheReadInputTokens: 200,
          cacheCreationInputTokens: 50,
        },
        totalTokens: 520,
      }),
      makeEntry("leg-5d", now - 5 * DAY_MS, {
        surface: "grok",
        provider: "xai",
        model: "grok-3",
        durationMs: 210,
        firstOutputMs: 35,
        status: 429,
        usageStatus: "unreported",
        usage: undefined,
        totalTokens: undefined,
      }),
    ];
    writeFileSync(
      usageLogPath(),
      `${legacyEntries.map((e) => JSON.stringify(e)).join("\n")}\n`,
      { mode: 0o600 },
    );

    // Daily partitions including boundary day (exact 7d - 1h vs 7d + 1h) and combo attempts
    const partitionedEntries: PersistedUsageEntry[] = [
      makeEntry("part-boundary-out", now - 7 * DAY_MS - 3_600_000, {
        durationMs: 999,
      }),
      makeEntry("part-boundary-in", now - 7 * DAY_MS + 3_600_000, {
        durationMs: 180,
        firstOutputMs: 40,
      }),
      makeEntry("part-combo", now - 2 * DAY_MS, {
        surface: "claude-desktop",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        durationMs: 410,
        firstOutputMs: 75,
        attempts: [
          {
            ordinal: 1,
            provider: "openai",
            model: "gpt-5.5",
            adapter: "openai-responses",
            status: 502,
            durationMs: 100,
            sendCount: 1,
            recoveryKinds: ["transient-5xx"],
            usageStatus: "unreported",
          },
          {
            ordinal: 2,
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            adapter: "anthropic",
            status: 200,
            durationMs: 310,
            firstOutputMs: 75,
            sendCount: 1,
            recoveryKinds: [],
            usageStatus: "reported",
            usage: { inputTokens: 250, outputTokens: 80 },
            totalTokens: 330,
          },
        ],
      }),
      makeEntry("part-today", now - 60_000, {
        surface: "codex",
        provider: "openai-p123abc",
        model: "gpt-5.5",
        resolvedModel: "gpt-5.5-base",
        durationMs: 95,
        firstOutputMs: 25,
      }),
    ];
    for (const entry of partitionedEntries) appendUsageEntry(entry);
    flushUsageLog();

    const allEntries = readUsageEntries();
    const ranges: UsageRange[] = ["7d", "30d", "all"];
    const surfaces: UsageSurface[] = ["all", "codex", "claude", "grok"];
    for (const range of ranges) {
      for (const surface of surfaces) {
        const expected = summarizeUsage(allEntries, range, now, surface);
        const actual = (
          await summarizeUsageForManagement({ range, surface, now })
        ).summary;
        expect(actual.summary.estimatedCostUsd).toBeCloseTo(
          expected.summary.estimatedCostUsd,
          12,
        );
        expect({
          ...actual,
          summary: {
            ...actual.summary,
            estimatedCostUsd: expected.summary.estimatedCostUsd,
          },
        }).toEqual(expected);
      }
    }
  });

  test("recent reads preserve the first complete row at a tail window boundary", () => {
    const timestamp = Date.UTC(2026, 5, 11, 14);
    const first = JSON.stringify(makeEntry("first", timestamp)) + "\n";
    const second = JSON.stringify(makeEntry("second", timestamp + 1)) + "\n";
    const padding = " ".repeat(64 * 1024 - Buffer.byteLength(second));
    mkdirSync(usageLogDir(), { recursive: true });
    writeFileSync(
      usagePartitionPath(usagePartitionDateKey(timestamp)),
      "invalid\n" + first + " ".repeat(192 * 1024 - Buffer.byteLength(first)) +
        padding + second,
    );

    expect(readRecentUsageEntries(2).map((entry) => entry.requestId)).toEqual([
      "first",
      "second",
    ]);
  });

  test("recent reads keep newer rows when a sparse tail exhausts the read budget", () => {
    const older = Date.UTC(2026, 5, 10, 14);
    const newer = Date.UTC(2026, 5, 11, 14);
    mkdirSync(usageLogDir(), { recursive: true });
    writeFileSync(
      usagePartitionPath(usagePartitionDateKey(older)),
      JSON.stringify(makeEntry("older", older)) + "\n",
    );
    writeFileSync(
      usagePartitionPath(usagePartitionDateKey(newer)),
      "invalid\n".repeat(50_000) +
        [makeEntry("newer-a", newer), makeEntry("newer-b", newer + 1)]
          .map((entry) => JSON.stringify(entry))
          .join("\n") +
        "\n",
    );

    expect(readRecentUsageEntries(3).map((entry) => entry.requestId)).toEqual([
      "older",
      "newer-a",
      "newer-b",
    ]);
  });

  test("readRecentUsageEntries and readUsageEntriesSince scan accurately across partition boundaries and legacy file", () => {
    const base = Date.UTC(2026, 7, 1, 12, 0, 0);
    // Legacy entry
    writeFileSync(
      usageLogPath(),
      `${JSON.stringify(makeEntry("leg-0", base - 2 * DAY_MS))}\n`,
      { mode: 0o600 },
    );
    // Partitioned entries across 4 days
    for (let day = 0; day < 4; day += 1) {
      for (let idx = 0; idx < 3; idx += 1) {
        appendUsageEntry(
          makeEntry(`d${day}-${idx}`, base + day * DAY_MS + idx * 1_000),
        );
      }
    }
    flushUsageLog();

    expect(readRecentUsageEntries(5).map((e) => e.requestId)).toEqual([
      "d2-1",
      "d2-2",
      "d3-0",
      "d3-1",
      "d3-2",
    ]);
    expect(readRecentUsageEntries(20).map((e) => e.requestId)).toEqual([
      "leg-0",
      "d0-0",
      "d0-1",
      "d0-2",
      "d1-0",
      "d1-1",
      "d1-2",
      "d2-0",
      "d2-1",
      "d2-2",
      "d3-0",
      "d3-1",
      "d3-2",
    ]);

    const sinceMidDay2 = base + 2 * DAY_MS + 1_000;
    expect(readUsageEntriesSince(sinceMidDay2).map((e) => e.requestId)).toEqual(
      ["d2-1", "d2-2", "d3-0", "d3-1", "d3-2"],
    );
  });

  test("health contract, ownership uninstall, backup-state, and state-reconcile support daily partitions", () => {
    // 1. Health contract recognizes usage/ partition directory without legacy usage.jsonl
    const dayTs = Date.UTC(2026, 8, 10, 10, 0, 0);
    appendUsageEntry(makeEntry("health-1", dayTs));
    flushUsageLog();
    expect(existsSync(usageLogPath())).toBe(false);
    const health = buildHealthContract(baseConfig(), {
      managementAuthAvailable: true,
      contractVersion: MANAGEMENT_CONTRACT_VERSION,
    });
    expect(health.components.persistence.status).toBe("ok");

    // 2. backup-state copies and fingerprints daily partition files
    const backupDest = join(tmpdir(), `ocx-part-backup-${Date.now()}`);
    try {
      const result = backupState({ home: testDir, dest: backupDest });
      expect(result.copied).toContain("usage/usage-2026-09-10.jsonl");
      expect(
        existsSync(join(backupDest, "usage", "usage-2026-09-10.jsonl")),
      ).toBe(true);
    } finally {
      rmSync(backupDest, { recursive: true, force: true });
    }

    // 3. state-reconcile inventories, backs up, verifies, and merges partitioned usage
    const legacyDir = mkdtempSync(join(tmpdir(), "ocx-reconcile-part-leg-"));
    const recBackup = mkdtempSync(join(tmpdir(), "ocx-reconcile-part-bak-"));
    const recStaging = mkdtempSync(join(tmpdir(), "ocx-reconcile-part-stg-"));
    try {
      writeFileSync(
        join(legacyDir, "config.json"),
        readFileSync(join(testDir, "config.json"), "utf8"),
      );
      mkdirSync(join(legacyDir, "usage"), { recursive: true });
      writeFileSync(
        join(legacyDir, "usage", "usage-2026-09-09.jsonl"),
        `${JSON.stringify(makeEntry("legacy-part-1", dayTs - DAY_MS))}\n`,
      );
      const inv = inventoryStore(testDir, "current");
      expect(inv.usageRequestIds).toContain("health-1");
      createBackup(testDir, recBackup);
      expect(verifyBackup(testDir, recBackup).ok).toBe(true);
      const report = runReconcile({
        currentDir: testDir,
        legacyDirs: [legacyDir],
        backupDir: recBackup,
        stagingDir: recStaging,
        mode: "apply",
        prefer: "current",
      });
      expect(
        report.domains.find((d) => d.domain === "usage")?.missingFromCurrent,
      ).toEqual(["legacy-part-1"]);
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
      rmSync(recBackup, { recursive: true, force: true });
      rmSync(recStaging, { recursive: true, force: true });
    }

    // 4. Config ownership cleanly removes owned usage/ partition directory on uninstall
    const ownedParent = mkdtempSync(join(tmpdir(), "ocx-owned-part-"));
    const ownedDir = join(ownedParent, "config");
    try {
      expect(recordOwnedConfigPath(ownedDir, join(ownedDir, "usage"))).toBe(
        true,
      );
      mkdirSync(join(ownedDir, "usage"), { recursive: true });
      writeFileSync(
        join(ownedDir, "usage", "usage-2026-09-10.jsonl"),
        `${JSON.stringify(makeEntry("owned-1", dayTs))}\n`,
      );
      expect(removeOwnedConfigState(ownedDir)).toEqual({
        status: "removed",
        residualPaths: [],
      });
      expect(existsSync(ownedDir)).toBe(false);
    } finally {
      rmSync(ownedParent, { recursive: true, force: true });
    }
  });
});
