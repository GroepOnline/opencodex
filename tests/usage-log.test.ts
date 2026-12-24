import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  closeSync,
  writeSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendUsageEntry,
  currentUsageLogRevision,
  flushUsageLog,
  managementReaderStateForTests,
  readRecentUsageEntries,
  readUsageEntries,
  readUsageEntriesForManagement,
  readUsageSnapshotForManagement,
  readUsageSummaryForManagement,
  resetUsageReadCacheForTests,
  setUsageParseYieldHookForTests,
  usageForFinalLog,
  usageLogPath,
  usageStatusForFinalLog,
  usageTotalTokens,
  usagePrefixVerifyBytesReadForTests,
  usageReadCacheStatsForTests,
  usageLogRevisionKey,
} from "../src/usage/log";

import { observeOpenAiResponsesPromptCache } from "../src/prompt-cache/observability";

let testDir = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-usage-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageReadCacheForTests();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) rmSync(testDir, { recursive: true, force: true });
});

describe("usage log", () => {
  const persistedLine = (requestId: string) =>
    JSON.stringify({
      requestId,
      timestamp: 1,
      provider: "openai",
      model: "gpt-5.5",
      status: 200,
      durationMs: 1,
      usageStatus: "reported",
      usage: { inputTokens: 1, outputTokens: 1 },
      totalTokens: 2,
    });

  test("sanitizes User-Agent during direct writes and legacy reads", async () => {
    const secret = "fixture-sensitive-marker-12345";
    const row = JSON.parse(persistedLine("ua-privacy")) as Parameters<
      typeof appendUsageEntry
    >[0];
    appendUsageEntry({
      ...row,
      clientUserAgent: `unknown-cli/2.4.6 Bearer ${secret}`,
    });
    flushUsageLog();
    expect(readFileSync(usageLogPath(), "utf8")).not.toContain(secret);
    expect(readUsageEntries()[0]?.clientUserAgent).toBe("unknown-cli/2.4.6");

    // Records written by an older version must not leak through the usage APIs.
    writeFileSync(
      usageLogPath(),
      JSON.stringify({
        ...row,
        requestId: "legacy-ua",
        clientUserAgent: `unknown-cli/2.4.6 token=${secret}`,
      }) + "\n",
    );
    expect(readRecentUsageEntries(1)[0]?.clientUserAgent).toBe(
      "unknown-cli/2.4.6",
    );
    const [management] = await readUsageEntriesForManagement();
    expect(management?.clientUserAgent).toBe("unknown-cli/2.4.6");
    expect(JSON.stringify(management)).not.toContain(secret);
  });

  test("file revisions change after append and in-place rewrite", () => {
    writeFileSync(
      usageLogPath(),
      `${persistedLine("a")}\n${persistedLine("b")}\n`,
    );
    const first = usageLogRevisionKey(currentUsageLogRevision());
    writeFileSync(usageLogPath(), `${persistedLine("new")}\n`);
    expect(usageLogRevisionKey(currentUsageLogRevision())).not.toBe(first);
    expect(readUsageEntries().map((entry) => entry.requestId)).toEqual(["new"]);
  });

  test("management full reads yield while parsing a large existing log", async () => {
    writeFileSync(
      usageLogPath(),
      `${Array.from({ length: 2_100 }, (_, index) => persistedLine(`row-${index}`)).join("\n")}\n`,
    );
    let timerRan = false;
    setTimeout(() => {
      timerRan = true;
    }, 0);
    const entries = await readUsageEntriesForManagement();
    expect(entries).toHaveLength(2_100);
    expect(timerRan).toBe(true);
    expect(usageReadCacheStatsForTests()).toEqual({
      fullReads: 1,
      tailReads: 0,
      parsedLines: 2_100,
    });
  });

  test("a replacement does not join an in-flight read for the previous file revision", async () => {
    writeFileSync(
      usageLogPath(),
      `${Array.from({ length: 2_100 }, (_, index) => persistedLine(`old-${index}`)).join("\n")}\n`,
    );
    let markOldInFlight!: () => void;
    const oldInFlight = new Promise<void>((resolve) => {
      markOldInFlight = resolve;
    });
    let releaseOldRead!: () => void;
    const oldReadGate = new Promise<void>((resolve) => {
      releaseOldRead = resolve;
    });
    let oldReadCompleted = false;

    setUsageParseYieldHookForTests(async () => {
      setUsageParseYieldHookForTests(null);
      markOldInFlight();
      await oldReadGate;
    });

    const oldRead = readUsageSnapshotForManagement().then((snapshot) => {
      oldReadCompleted = true;
      return snapshot;
    });
    await oldInFlight;
    expect(oldReadCompleted).toBe(false);

    writeFileSync(usageLogPath(), `${persistedLine("replacement")}\n`);
    const newSnapshot = await readUsageSnapshotForManagement();
    // Replacement read must finish independently while oldRead is still paused in flight.
    expect(oldReadCompleted).toBe(false);
    expect(newSnapshot.entries.map((entry) => entry.requestId)).toEqual([
      "replacement",
    ]);

    releaseOldRead();
    const oldSnapshot = await oldRead;
    expect(oldSnapshot.entries).toHaveLength(2_100);
    expect(usageLogRevisionKey(newSnapshot.revision)).not.toBe(
      usageLogRevisionKey(oldSnapshot.revision),
    );
  });

  test("includes a complete valid final JSON row without trailing newline without double-counting", async () => {
    const now = Date.now();
    const row = (requestId: string, tokens: number) =>
      JSON.stringify({
        requestId,
        timestamp: now,
        provider: "openai",
        model: "gpt-5.5",
        status: 200,
        durationMs: 10,
        usageStatus: "reported",
        usage: { inputTokens: tokens, outputTokens: 0 },
        totalTokens: tokens,
      });

    // Full read of a log ending in a complete valid JSON row without '\n'.
    writeFileSync(usageLogPath(), `${row("r1", 10)}\n${row("r2", 20)}`);
    const initial = await readUsageSummaryForManagement("30d", now);
    expect(initial.summary.requests).toBe(2);
    expect(initial.summary.totalTokens).toBe(30);
    expect(readUsageEntries()).toHaveLength(2);

    // Appending a newline later must not double-count r2.
    appendFileSync(usageLogPath(), "\n");
    const afterNewline = await readUsageSummaryForManagement("30d", now);
    expect(afterNewline.summary.requests).toBe(2);
    expect(afterNewline.summary.totalTokens).toBe(30);

    // Incremental tail read of a complete valid JSON row without '\n'.
    appendFileSync(usageLogPath(), row("r3", 40));
    const afterTailNoNewline = await readUsageSummaryForManagement("30d", now);
    expect(afterTailNoNewline.summary.requests).toBe(3);
    expect(afterTailNoNewline.summary.totalTokens).toBe(70);

    // Appending '\n' + another row must count r4 once and never double-count r3.
    appendFileSync(usageLogPath(), `\n${row("r4", 50)}\n`);
    const afterNextRow = await readUsageSummaryForManagement("30d", now);
    expect(afterNextRow.summary.requests).toBe(4);
    expect(afterNextRow.summary.totalTokens).toBe(120);
  });

  test("management summary reads stay purely rollup-backed without retaining raw entries", async () => {
    const now = Date.now();
    const makeRow = (requestId: string) =>
      JSON.stringify({
        requestId,
        timestamp: now,
        provider: "openai",
        model: "gpt-5.5",
        status: 200,
        durationMs: 10,
        usageStatus: "reported",
        usage: { inputTokens: 5, outputTokens: 5 },
        totalTokens: 10,
      });

    writeFileSync(usageLogPath(), `${makeRow("s1")}\n${makeRow("s2")}\n`);
    const first = await readUsageSummaryForManagement("30d", now);
    expect(first.summary.requests).toBe(2);
    expect(managementReaderStateForTests()).toMatchObject({
      hasState: true,
      hasRetainedEntries: false,
    });

    appendFileSync(usageLogPath(), `${makeRow("s3")}\n`);
    const second = await readUsageSummaryForManagement("30d", now);
    expect(second.summary.requests).toBe(3);
    expect(managementReaderStateForTests()).toMatchObject({
      hasState: true,
      hasRetainedEntries: false,
    });

    // Snapshot reads must not populate or retain module-level entries either.
    resetUsageReadCacheForTests();
    const snapshot = await readUsageSnapshotForManagement();
    expect(snapshot.entries).toHaveLength(3);
    expect(managementReaderStateForTests()).toEqual({
      hasState: false,
      hasRetainedEntries: false,
      offset: null,
    });
  });

  test("management snapshot reports revision matching consumed bytes when a partial trailing line is present", async () => {
    const completeLine = `${persistedLine("complete-1")}\n`;
    const nextLine = `${persistedLine("complete-2")}\n`;
    const splitAt = Math.floor(nextLine.length / 2);

    writeFileSync(
      usageLogPath(),
      `${completeLine}${nextLine.slice(0, splitAt)}`,
    );
    const partialSnapshot = await readUsageSnapshotForManagement();
    expect(partialSnapshot.entries.map((entry) => entry.requestId)).toEqual([
      "complete-1",
    ]);
    expect(partialSnapshot.revision?.size).toBe(
      Buffer.byteLength(completeLine, "utf-8"),
    );

    appendFileSync(usageLogPath(), nextLine.slice(splitAt));
    const fullSnapshot = await readUsageSnapshotForManagement();
    expect(fullSnapshot.entries.map((entry) => entry.requestId)).toEqual([
      "complete-1",
      "complete-2",
    ]);
    expect(fullSnapshot.revision?.size).toBe(
      Buffer.byteLength(`${completeLine}${nextLine}`, "utf-8"),
    );
    expect(usageLogRevisionKey(fullSnapshot.revision)).not.toBe(
      usageLogRevisionKey(partialSnapshot.revision),
    );
  });

  test("ENOENT during an in-flight management read invalidates stale state commit", async () => {
    const now = Date.now();
    const rows = Array.from({ length: 2_100 }, (_, index) =>
      JSON.stringify({
        requestId: `stale-${index}`,
        timestamp: now,
        provider: "openai",
        model: "gpt-5.5",
        status: 200,
        durationMs: 5,
        usageStatus: "reported",
        usage: { inputTokens: 1, outputTokens: 1 },
        totalTokens: 2,
      }),
    ).join("\n");
    writeFileSync(usageLogPath(), `${rows}\n`);

    let markInFlight!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      markInFlight = resolve;
    });
    let releaseStaleRead!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStaleRead = resolve;
    });

    setUsageParseYieldHookForTests(async () => {
      setUsageParseYieldHookForTests(null);
      markInFlight();
      await staleGate;
    });

    const staleRead = readUsageSummaryForManagement("30d", now);
    await inFlight;

    // Delete the file while staleRead is still in-flight inside cooperative parsing.
    rmSync(usageLogPath());
    const missingSummary = await readUsageSummaryForManagement("30d", now);
    expect(missingSummary.summary.requests).toBe(0);

    // Let the older in-flight read finish: it must NOT commit stale state.
    releaseStaleRead();
    await staleRead;
    expect(managementReaderStateForTests()).toEqual({
      hasState: false,
      hasRetainedEntries: false,
      offset: null,
    });

    // A fresh single-row log must rebuild cleanly without inheriting stale rows.
    writeFileSync(
      usageLogPath(),
      `${JSON.stringify({
        requestId: "fresh-after-delete",
        timestamp: now,
        provider: "openai",
        model: "gpt-5.5",
        status: 200,
        durationMs: 5,
        usageStatus: "reported",
        usage: { inputTokens: 7, outputTokens: 3 },
        totalTokens: 10,
      })}\n`,
    );
    const freshSummary = await readUsageSummaryForManagement("30d", now);
    expect(freshSummary.summary.requests).toBe(1);
    expect(freshSummary.summary.totalTokens).toBe(10);
  });

  test("rebuilds when bytes beyond the first 4KB prefix are edited in place before an append", async () => {
    const now = Date.now();
    const makeRow = (requestId: string, tokens: number) =>
      JSON.stringify({
        requestId,
        timestamp: now,
        provider: "openai",
        model: "gpt-5.5",
        status: 200,
        durationMs: 5,
        usageStatus: "reported",
        usage: { inputTokens: tokens, outputTokens: 0 },
        totalTokens: tokens,
      });

    // Build a file > 8KB so the last row sits strictly beyond the first 4KB prefix.
    const prefixRows = Array.from({ length: 60 }, (_, idx) =>
      makeRow(`pad-${String(idx).padStart(4, "0")}`, 10),
    );
    const editableRowBefore = makeRow("edit-target", 100);
    const editableRowAfter = makeRow("edit-target", 999);
    expect(editableRowBefore.length).toBe(editableRowAfter.length);

    const initialPrefix = `${prefixRows.join("\n")}\n`;
    expect(Buffer.byteLength(initialPrefix, "utf-8")).toBeGreaterThan(4_096);
    const editOffset = Buffer.byteLength(initialPrefix, "utf-8");

    writeFileSync(usageLogPath(), `${initialPrefix}${editableRowBefore}\n`);
    const initial = await readUsageSummaryForManagement("30d", now);
    expect(initial.summary.requests).toBe(61);
    expect(initial.summary.totalTokens).toBe(60 * 10 + 100);
    expect(usageReadCacheStatsForTests().fullReads).toBe(1);

    // Modify bytes beyond 4KB in place (same byte length), then append a new row.
    const fd = openSync(usageLogPath(), "r+");
    try {
      const replacementBuf = Buffer.from(editableRowAfter, "utf-8");
      writeSync(fd, replacementBuf, 0, replacementBuf.length, editOffset);
    } finally {
      closeSync(fd);
    }
    appendFileSync(usageLogPath(), `${makeRow("appended-after-edit", 50)}\n`);

    const updated = await readUsageSummaryForManagement("30d", now);
    expect(updated.summary.requests).toBe(62);
    expect(updated.summary.totalTokens).toBe(60 * 10 + 999 + 50);
    expect(usageReadCacheStatsForTests().fullReads).toBe(2);
  });

  test("rebuilds when bytes in the head 4KB anchor window are edited in place before an append", async () => {
    const now = Date.now();
    const makeRow = (requestId: string, tokens: number) =>
      JSON.stringify({
        requestId,
        timestamp: now,
        provider: "openai",
        model: "gpt-5.5",
        status: 200,
        durationMs: 5,
        usageStatus: "reported",
        usage: { inputTokens: tokens, outputTokens: 0 },
        totalTokens: tokens,
      });

    // Build a > 16KB log so head (first 4KB) and tail (last 4KB) anchors are disjoint.
    const editableHeadBefore = makeRow("head-target", 100);
    const editableHeadAfter = makeRow("head-target", 777);
    expect(editableHeadBefore.length).toBe(editableHeadAfter.length);

    const trailingRows = Array.from({ length: 120 }, (_, idx) =>
      makeRow(`tail-${String(idx).padStart(4, "0")}`, 10),
    );
    const initialContent = `${editableHeadBefore}\n${trailingRows.join("\n")}\n`;
    expect(Buffer.byteLength(initialContent, "utf-8")).toBeGreaterThan(16_384);

    writeFileSync(usageLogPath(), initialContent);
    const initial = await readUsageSummaryForManagement("30d", now);
    expect(initial.summary.requests).toBe(121);
    expect(initial.summary.totalTokens).toBe(100 + 120 * 10);
    expect(usageReadCacheStatsForTests().fullReads).toBe(1);

    // Edit the first row in place inside the head 4KB window, then append a new row.
    const fd = openSync(usageLogPath(), "r+");
    try {
      const replacementBuf = Buffer.from(editableHeadAfter, "utf-8");
      writeSync(fd, replacementBuf, 0, replacementBuf.length, 0);
    } finally {
      closeSync(fd);
    }
    appendFileSync(
      usageLogPath(),
      `${makeRow("appended-after-head-edit", 25)}\n`,
    );

    const updated = await readUsageSummaryForManagement("30d", now);
    expect(updated.summary.requests).toBe(122);
    expect(updated.summary.totalTokens).toBe(777 + 120 * 10 + 25);
    expect(usageReadCacheStatsForTests().fullReads).toBe(2);
  });

  test("rebuilds when bytes in the tail 4KB anchor window are edited in place after incremental appends", async () => {
    const now = Date.now();
    const makeRow = (requestId: string, tokens: number) =>
      JSON.stringify({
        requestId,
        timestamp: now,
        provider: "openai",
        model: "gpt-5.5",
        status: 200,
        durationMs: 5,
        usageStatus: "reported",
        usage: { inputTokens: tokens, outputTokens: 0 },
        totalTokens: tokens,
      });

    // Start smaller than 4KB so headAnchor and tailAnchor both grow across incremental appends.
    const seedRows = Array.from({ length: 5 }, (_, idx) =>
      makeRow(`seed-${String(idx).padStart(4, "0")}`, 10),
    );
    writeFileSync(usageLogPath(), `${seedRows.join("\n")}\n`);
    expect(statSync(usageLogPath()).size).toBeLessThan(4_096);

    const first = await readUsageSummaryForManagement("30d", now);
    expect(first.summary.requests).toBe(5);
    expect(usageReadCacheStatsForTests().fullReads).toBe(1);

    // Append batch 1 (pushes past 4KB) and batch 2 (pushes past 16KB) incrementally.
    const batch1 = Array.from({ length: 40 }, (_, idx) =>
      makeRow(`b1-${String(idx).padStart(4, "0")}`, 10),
    );
    appendFileSync(usageLogPath(), `${batch1.join("\n")}\n`);
    const afterBatch1 = await readUsageSummaryForManagement("30d", now);
    expect(afterBatch1.summary.requests).toBe(45);
    expect(usageReadCacheStatsForTests().fullReads).toBe(1);
    expect(usageReadCacheStatsForTests().tailReads).toBe(1);

    const batch2 = Array.from({ length: 80 }, (_, idx) =>
      makeRow(`b2-${String(idx).padStart(4, "0")}`, 10),
    );
    const editableTailBefore = makeRow("tail-edit", 100);
    const editableTailAfter = makeRow("tail-edit", 888);
    expect(editableTailBefore.length).toBe(editableTailAfter.length);

    appendFileSync(usageLogPath(), `${batch2.join("\n")}\n`);
    const editOffset = statSync(usageLogPath()).size;
    appendFileSync(usageLogPath(), `${editableTailBefore}\n`);
    expect(statSync(usageLogPath()).size).toBeGreaterThan(16_384);

    const afterBatch2 = await readUsageSummaryForManagement("30d", now);
    expect(afterBatch2.summary.requests).toBe(126);
    expect(afterBatch2.summary.totalTokens).toBe(125 * 10 + 100);
    expect(usageReadCacheStatsForTests().fullReads).toBe(1);
    expect(usageReadCacheStatsForTests().tailReads).toBe(2);

    // Edit the last row in place inside the slid tail 4KB anchor, then append a new row.
    const fd = openSync(usageLogPath(), "r+");
    try {
      const replacementBuf = Buffer.from(editableTailAfter, "utf-8");
      writeSync(fd, replacementBuf, 0, replacementBuf.length, editOffset);
    } finally {
      closeSync(fd);
    }
    appendFileSync(usageLogPath(), `${makeRow("after-tail-edit", 30)}\n`);

    const rebuilt = await readUsageSummaryForManagement("30d", now);
    expect(rebuilt.summary.requests).toBe(127);
    expect(rebuilt.summary.totalTokens).toBe(125 * 10 + 888 + 30);
    expect(usageReadCacheStatsForTests().fullReads).toBe(2);
  });

  test("reads only bounded head and tail anchor windows during incremental appends on multi-megabyte logs", async () => {
    const now = Date.now();
    const makeRow = (requestId: string, tokens: number) =>
      JSON.stringify({
        requestId,
        timestamp: now,
        provider: "openai",
        model: "gpt-5.5",
        status: 200,
        durationMs: 5,
        usageStatus: "reported",
        usage: { inputTokens: tokens, outputTokens: 0 },
        totalTokens: tokens,
      });

    // Write > 2 MiB of usage rows (~12,000 rows).
    const rowCount = 12_000;
    const rows = Array.from({ length: rowCount }, (_, idx) =>
      makeRow(`bulk-${String(idx).padStart(6, "0")}`, 5),
    );
    writeFileSync(usageLogPath(), `${rows.join("\n")}\n`);
    expect(statSync(usageLogPath()).size).toBeGreaterThan(2 * 1024 * 1024);

    const initial = await readUsageSummaryForManagement("30d", now);
    expect(initial.summary.requests).toBe(rowCount);
    expect(initial.summary.totalTokens).toBe(rowCount * 5);
    expect(usageReadCacheStatsForTests().fullReads).toBe(1);
    expect(usagePrefixVerifyBytesReadForTests()).toBe(0);

    // First single-row append should verify only 2 x 4 KiB = 8 KiB of the > 2 MiB prefix.
    appendFileSync(usageLogPath(), `${makeRow("tail-1", 10)}\n`);
    const afterFirstAppend = await readUsageSummaryForManagement("30d", now);
    expect(afterFirstAppend.summary.requests).toBe(rowCount + 1);
    expect(afterFirstAppend.summary.totalTokens).toBe(rowCount * 5 + 10);
    expect(usageReadCacheStatsForTests()).toEqual({
      fullReads: 1,
      tailReads: 1,
      parsedLines: rowCount + 1,
    });
    expect(usagePrefixVerifyBytesReadForTests()).toBe(8 * 1024);

    // Second single-row append should again verify only 8 KiB.
    appendFileSync(usageLogPath(), `${makeRow("tail-2", 20)}\n`);
    const afterSecondAppend = await readUsageSummaryForManagement("30d", now);
    expect(afterSecondAppend.summary.requests).toBe(rowCount + 2);
    expect(afterSecondAppend.summary.totalTokens).toBe(rowCount * 5 + 30);
    expect(usageReadCacheStatsForTests()).toEqual({
      fullReads: 1,
      tailReads: 2,
      parsedLines: rowCount + 2,
    });
    expect(usagePrefixVerifyBytesReadForTests()).toBe(16 * 1024);
  });

  test("persists conversationId for Logs session correlation", () => {
    appendUsageEntry({
      requestId: "ocx-conversation",
      timestamp: 1,
      provider: "openai",
      model: "gpt-5.5",
      status: 200,
      durationMs: 1,
      usageStatus: "reported",
      conversationId: "thread-abc",
      usage: { inputTokens: 1, outputTokens: 1 },
      totalTokens: 2,
    });
    expect(readUsageEntries()).toEqual([
      expect.objectContaining({
        requestId: "ocx-conversation",
        conversationId: "thread-abc",
      }),
    ]);
  });

  test("persists adapter and bounded prompt-cache observations", () => {
    appendUsageEntry({
      requestId: "ocx-cache-observation",
      timestamp: 1,
      provider: "openai",
      model: "gpt-5.6-terra",
      adapter: "openai-responses",
      promptCache: {
        version: 1,
        keyPresent: true,
        mode: "implicit",
        ttl: "30m",
        prewarm: false,
        comparisonRequested: false,
        previousResponseIdPresent: false,
        breakpointCount: 0,
        inputItemCount: 2,
        toolCount: 1,
        toolsFingerprint: "0123456789abcdef01234567",
        stablePrefixFingerprint: "89abcdef0123456789abcdef",
      },
      status: 200,
      durationMs: 1,
      usageStatus: "reported",
      usage: { inputTokens: 100, outputTokens: 1, cacheReadInputTokens: 80 },
      totalTokens: 101,
    });
    expect(readUsageEntries()).toEqual([
      expect.objectContaining({
        adapter: "openai-responses",
        promptCache: expect.objectContaining({
          mode: "implicit",
          ttl: "30m",
          toolCount: 1,
          toolsFingerprint: "0123456789abcdef01234567",
        }),
      }),
    ]);
  });

  test("drops malformed prompt-cache observations from hand-edited logs", () => {
    writeFileSync(
      usageLogPath(),
      JSON.stringify({
        requestId: "bad-cache-shape",
        timestamp: 1,
        provider: "openai",
        model: "gpt-5.6-terra",
        adapter: "openai-responses",
        promptCache: { version: 1, mode: "implicit", keyPresent: true },
        status: 200,
        durationMs: 1,
        usageStatus: "reported",
        usage: { inputTokens: 1, outputTokens: 1 },
      }) + "\n",
    );
    expect(readUsageEntries()[0]).not.toHaveProperty("promptCache");
  });

  test("sanitizes prompt-cache fields before writing bytes and after reading hand-edited logs", () => {
    const core = observeOpenAiResponsesPromptCache({});
    const entry = {
      requestId: "cache-boundary",
      timestamp: 1,
      provider: "openai",
      model: "test-model",
      adapter: "  openai-responses  ",
      status: 200,
      durationMs: 1,
      usageStatus: "reported" as const,
      promptCache: {
        ...core!,
        toolsFingerprint: "private fingerprint",
        ttl: "30m" as const,
        prompt_cache_key: "private cache key",
        instructions: "private instructions",
      },
    };
    appendUsageEntry(entry);
    flushUsageLog();
    const expected = {
      ...entry,
      adapter: "openai-responses",
      promptCache: { ...core, ttl: "30m" },
    };
    expect(JSON.parse(readFileSync(usageLogPath(), "utf8"))).toEqual(expected);
    expect(readUsageEntries()).toEqual([expected]);

    writeFileSync(usageLogPath(), JSON.stringify(entry) + "\n");
    resetUsageReadCacheForTests();
    expect(readUsageEntries()).toEqual([expected]);
  });

  test.each(["", " \t", null, 42, "x".repeat(65)])(
    "bounds persisted adapter identity: %j",
    (adapter) => {
      writeFileSync(
        usageLogPath(),
        JSON.stringify({
          ...JSON.parse(persistedLine("adapter-boundary")),
          adapter,
        }) + "\n",
      );
      const entry = readUsageEntries()[0];
      if (typeof adapter === "string" && adapter.trim()) {
        expect(entry.adapter).toBe("x".repeat(64));
      } else {
        expect(entry).not.toHaveProperty("adapter");
      }
    },
  );

  test("persists providerAccountId separately from the display account label", () => {
    appendUsageEntry({
      requestId: "ocx-account-id",
      timestamp: 1,
      provider: "anthropic-pab12cd",
      model: "claude-opus-4",
      status: 200,
      durationMs: 1,
      usageStatus: "reported",
      account: "pab12cd",
      providerAccountId: "aaaa1111",
      attempts: [
        {
          ordinal: 1,
          provider: "anthropic",
          model: "claude-opus-4",
          adapter: "anthropic",
          status: 200,
          durationMs: 1,
          sendCount: 1,
          recoveryKinds: [],
          usageStatus: "reported",
          providerAccountId: "aaaa1111",
        },
      ],
    });
    expect(readUsageEntries()).toEqual([
      expect.objectContaining({
        requestId: "ocx-account-id",
        account: "pab12cd",
        providerAccountId: "aaaa1111",
        attempts: [expect.objectContaining({ providerAccountId: "aaaa1111" })],
      }),
    ]);
  });

  test("persists an absolute context checkpoint for stateful providers", () => {
    // Kiro reports per-attempt usage only, so contextTotalTokens is the sole carrier of the
    // cumulative context figure once the log stores raw adapter usage (usageFromBridge).
    // Dropping it here erased Kiro context growth from every persisted row.
    appendUsageEntry({
      requestId: "ocx-context-checkpoint",
      timestamp: 1,
      provider: "kiro",
      model: "claude-opus-5",
      status: 200,
      durationMs: 10,
      usageStatus: "estimated",
      usage: {
        inputTokens: 220,
        outputTokens: 252,
        contextTotalTokens: 127_000,
        estimated: true,
      },
      totalTokens: 472,
    });
    expect(readUsageEntries()).toEqual([
      expect.objectContaining({
        requestId: "ocx-context-checkpoint",
        usage: expect.objectContaining({
          inputTokens: 220,
          outputTokens: 252,
          contextTotalTokens: 127_000,
          estimated: true,
        }),
        // The checkpoint must NOT be folded into the per-request total.
        totalTokens: 472,
      }),
    ]);
  });

  test("never invents a context checkpoint when the adapter reported none", () => {
    appendUsageEntry({
      requestId: "ocx-no-checkpoint",
      timestamp: 1,
      provider: "kiro",
      model: "claude-opus-5",
      status: 200,
      durationMs: 10,
      usageStatus: "estimated",
      usage: { inputTokens: 61, outputTokens: 48, estimated: true },
      totalTokens: 109,
    });
    const [entry] = readUsageEntries();
    expect(entry?.usage).toBeDefined();
    expect(entry?.usage && "contextTotalTokens" in entry.usage).toBe(false);
  });

  test("persists only canonical ordered attempt fields", () => {
    appendUsageEntry({
      requestId: "ocx-attempts",
      timestamp: 1,
      provider: "combo",
      model: "combo/free",
      requestedModel: "combo/free",
      resolvedModel: "m2",
      status: 200,
      durationMs: 20,
      usageStatus: "estimated",
      usage: { inputTokens: 15, outputTokens: 2, estimated: true },
      totalTokens: 17,
      attempts: [
        {
          ordinal: 1,
          provider: "a",
          model: "m1",
          adapter: "openai-chat",
          status: 503,
          durationMs: 4,
          sendCount: 2,
          recoveryKinds: ["transient-5xx", "transient-5xx", "oauth-401"],
          usageStatus: "estimated",
          inputTokenEstimate: 5,
          usage: { inputTokens: 5, outputTokens: 0, estimated: true },
          totalTokens: 5,
          requestedEffort: "max",
          effectiveEffort: "high",
          reasoningWireField: "reasoning_effort",
          reasoningWireValue: "high",
          headers: { authorization: "Bearer attempt-token" },
          body: "attempt body secret",
          messages: ["attempt message secret"],
          accessToken: "attempt-access",
          refreshToken: "attempt-refresh",
          error: "raw attempt error",
        } as never,
      ],
      headers: { authorization: "Bearer parent-token" },
      body: "parent body secret",
      messages: ["parent message secret"],
    } as unknown as Parameters<typeof appendUsageEntry>[0]);
    flushUsageLog();

    const raw = readFileSync(usageLogPath(), "utf-8");
    for (const forbidden of [
      "attempt-token",
      "attempt body secret",
      "attempt message secret",
      "attempt-access",
      "attempt-refresh",
      "raw attempt error",
      "parent-token",
      "parent body secret",
      "parent message secret",
      "authorization",
      "headers",
      "messages",
      "refreshToken",
    ])
      expect(raw).not.toContain(forbidden);
    expect(readUsageEntries()[0]?.attempts).toEqual([
      {
        ordinal: 1,
        provider: "a",
        model: "m1",
        adapter: "openai-chat",
        status: 503,
        durationMs: 4,
        sendCount: 2,
        recoveryKinds: ["transient-5xx", "oauth-401"],
        usageStatus: "estimated",
        inputTokenEstimate: 5,
        usage: { inputTokens: 5, outputTokens: 0, estimated: true },
        totalTokens: 5,
        requestedEffort: "max",
        effectiveEffort: "high",
        reasoningWireField: "reasoning_effort",
        reasoningWireValue: "high",
      },
    ]);
  });

  test("omits malformed optional attempt reasoning metadata without dropping the attempt", () => {
    appendUsageEntry({
      requestId: "ocx-attempt-reasoning",
      timestamp: 1,
      provider: "combo",
      model: "combo/free",
      status: 200,
      durationMs: 4,
      usageStatus: "unreported",
      attempts: [
        {
          ordinal: 1,
          provider: "a",
          model: "m1",
          adapter: "openai-chat",
          status: 200,
          durationMs: 3,
          sendCount: 1,
          recoveryKinds: [],
          usageStatus: "unreported",
          requestedEffort: 123,
          effectiveEffort: null,
          reasoningWireField: {},
          reasoningWireValue: -1,
        } as never,
      ],
    });

    const attempt = readUsageEntries()[0]?.attempts?.[0];
    expect(attempt?.ordinal).toBe(1);
    expect(attempt).not.toHaveProperty("requestedEffort");
    expect(attempt).not.toHaveProperty("effectiveEffort");
    expect(attempt).not.toHaveProperty("reasoningWireField");
    expect(attempt).not.toHaveProperty("reasoningWireValue");
  });

  test("drops only malformed persisted attempts while preserving valid siblings", () => {
    const valid = (ordinal: number) => ({
      ordinal,
      provider: ordinal === 1 ? "a" : "c",
      model: `m${ordinal}`,
      adapter: "openai-chat",
      status: 200,
      durationMs: 1,
      sendCount: 1,
      recoveryKinds: [],
      usageStatus: "reported",
      usage: { inputTokens: ordinal, outputTokens: 1 },
      totalTokens: ordinal + 1,
    });
    const malformed: Array<Record<string, unknown>> = [
      { ...valid(2), status: 99 },
      { ...valid(2), status: 600 },
      { ...valid(2), status: 200.5 },
      { ...valid(2), inputTokenEstimate: -1 },
      { ...valid(2), totalTokens: -1 },
      { ...valid(2), firstOutputMs: -1 },
      { ...valid(2), firstOutputMs: null },
      { ...valid(2), firstOutputMs: "3" },
      { ...valid(2), usage: { inputTokens: "2", outputTokens: 1 } },
      { ...valid(2), usage: { inputTokens: 2, outputTokens: "1" } },
    ];
    for (const middle of malformed) {
      writeFileSync(
        usageLogPath(),
        `${JSON.stringify({
          requestId: "parent",
          timestamp: 1,
          provider: "combo",
          model: "combo/free",
          status: 200,
          durationMs: 3,
          usageStatus: "reported",
          usage: { inputTokens: 4, outputTokens: 2 },
          totalTokens: 6,
          attempts: [valid(1), middle, valid(3)],
        })}\n`,
      );
      const [entry] = readUsageEntries();
      expect(entry?.requestId).toBe("parent");
      expect(entry?.attempts?.map((attempt) => attempt.ordinal)).toEqual([
        1, 3,
      ]);
    }
  });

  test("persists parent and attempt firstOutputMs roundtrip (WP4 TTFT)", () => {
    appendUsageEntry({
      requestId: "ocx-ttft",
      timestamp: 1,
      provider: "a",
      model: "m1",
      status: 200,
      durationMs: 20,
      firstOutputMs: 7,
      usageStatus: "reported",
      usage: { inputTokens: 10, outputTokens: 5 },
      totalTokens: 15,
      attempts: [
        {
          ordinal: 1,
          provider: "a",
          model: "m1",
          adapter: "openai-chat",
          status: 200,
          durationMs: 18,
          firstOutputMs: 3,
          sendCount: 1,
          recoveryKinds: [],
          usageStatus: "reported",
          usage: { inputTokens: 10, outputTokens: 5 },
          totalTokens: 15,
        },
      ],
    });
    const [entry] = readUsageEntries();
    expect(entry?.firstOutputMs).toBe(7);
    expect(entry?.attempts?.[0]?.firstOutputMs).toBe(3);
  });

  test("omits malformed parent firstOutputMs without dropping the entry (direct input)", () => {
    // JSON.stringify turns Infinity/NaN into null, so exercise appendUsageEntry directly
    // (audit blocker #3): the normalizer must omit non-finite values at write time.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -5]) {
      rmSync(usageLogPath(), { force: true });
      appendUsageEntry({
        requestId: "ocx-ttft-bad",
        timestamp: 1,
        provider: "a",
        model: "m1",
        status: 200,
        durationMs: 20,
        firstOutputMs: bad,
        usageStatus: "reported",
        usage: { inputTokens: 10, outputTokens: 5 },
      });
      const [entry] = readUsageEntries();
      expect(entry?.requestId).toBe("ocx-ttft-bad");
      expect(entry).not.toHaveProperty("firstOutputMs");
    }
  });

  test("legacy lines without firstOutputMs stay readable and unset", () => {
    writeFileSync(
      usageLogPath(),
      `${JSON.stringify({
        requestId: "legacy",
        timestamp: 1,
        provider: "a",
        model: "m1",
        status: 200,
        durationMs: 5,
        usageStatus: "reported",
        usage: { inputTokens: 1, outputTokens: 1 },
      })}\n`,
    );
    const [entry] = readUsageEntries();
    expect(entry?.requestId).toBe("legacy");
    expect(entry).not.toHaveProperty("firstOutputMs");
  });

  test("ignores malformed attempt arrays and keeps legacy parents readable", () => {
    writeFileSync(
      usageLogPath(),
      [
        JSON.stringify({
          requestId: "bad-attempt-array",
          timestamp: 1,
          provider: "combo",
          model: "combo/free",
          status: 200,
          durationMs: 1,
          usageStatus: "unreported",
          attempts: { ordinal: 1 },
        }),
        JSON.stringify({
          requestId: "legacy",
          timestamp: 2,
          provider: "openai",
          model: "gpt-5.5",
          status: 200,
          durationMs: 1,
          usageStatus: "reported",
          usage: { inputTokens: 1, outputTokens: 2 },
          totalTokens: 3,
        }),
      ].join("\n"),
    );
    const entries = readUsageEntries();
    expect(entries).toHaveLength(2);
    expect(entries[0]).not.toHaveProperty("attempts");
    expect(entries[1]).toEqual({
      requestId: "legacy",
      timestamp: 2,
      provider: "openai",
      model: "gpt-5.5",
      status: 200,
      durationMs: 1,
      usageStatus: "reported",
      usage: { inputTokens: 1, outputTokens: 2 },
      totalTokens: 3,
    });
  });

  test("uses OPENCODEX_HOME for the append-only JSONL path", () => {
    expect(usageLogPath()).toBe(join(testDir, "usage.jsonl"));
  });

  test("appends secret-safe usage entries and reads them back", () => {
    appendUsageEntry({
      requestId: "ocx-1",
      timestamp: 1,
      provider: "openai",
      model: "gpt-5.5",
      surface: "claude",
      requestedModel: "openai-apikey/gpt-5.5",
      resolvedModel: "gpt-5.5",
      stream: true,
      status: 200,
      durationMs: 42,
      usageStatus: "reported",
      usage: { inputTokens: 10, outputTokens: 3, cachedInputTokens: 2 },
      totalTokens: 13,
    });

    flushUsageLog();
    expect(existsSync(usageLogPath())).toBe(true);
    const raw = readFileSync(usageLogPath(), "utf-8");
    expect(raw).toContain('"requestId":"ocx-1"');
    expect(raw).not.toContain("prompt");
    expect(raw).not.toContain("authorization");
    expect(readUsageEntries()).toEqual([
      {
        requestId: "ocx-1",
        timestamp: 1,
        provider: "openai",
        model: "gpt-5.5",
        surface: "claude",
        requestedModel: "openai-apikey/gpt-5.5",
        resolvedModel: "gpt-5.5",
        stream: true,
        status: 200,
        durationMs: 42,
        usageStatus: "reported",
        usage: { inputTokens: 10, outputTokens: 3, cachedInputTokens: 2 },
        totalTokens: 13,
      },
    ]);
    if (process.platform !== "win32") {
      expect((statSync(usageLogPath()).mode & 0o777).toString(8)).toBe("600");
    }
  });

  test("drops runtime extra fields before persisting usage JSONL", () => {
    appendUsageEntry({
      requestId: "ocx-extra",
      timestamp: 2,
      provider: "openai",
      model: "gpt-5.5",
      status: 200,
      durationMs: 12,
      usageStatus: "reported",
      usage: {
        inputTokens: 1,
        outputTokens: 2,
        estimated: true,
        prompt: "secret prompt text",
      },
      totalTokens: 3,
      prompt: "secret prompt text",
      messages: [{ role: "user", content: "secret message" }],
      headers: { authorization: "Bearer usage-log-token" },
      accessToken: "access-secret",
      refreshToken: "refresh-secret",
      profileArn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/demo",
      surface: "codex",
    } as unknown as Parameters<typeof appendUsageEntry>[0]);
    flushUsageLog();

    const raw = readFileSync(usageLogPath(), "utf-8");
    for (const leaked of [
      "secret prompt text",
      "secret message",
      "usage-log-token",
      "access-secret",
      "refresh-secret",
      "arn:aws:codewhisperer",
      "headers",
      "messages",
      "profileArn",
    ]) {
      expect(raw).not.toContain(leaked);
    }
    expect(readUsageEntries()).toEqual([
      {
        requestId: "ocx-extra",
        timestamp: 2,
        provider: "openai",
        model: "gpt-5.5",
        surface: "codex",
        status: 200,
        durationMs: 12,
        usageStatus: "reported",
        usage: { inputTokens: 1, outputTokens: 2, estimated: true },
        totalTokens: 3,
      },
    ]);
  });

  test("skips malformed JSONL lines while keeping valid entries", () => {
    writeFileSync(
      usageLogPath(),
      [
        '{"requestId":"a","timestamp":1,"provider":"p","model":"m","status":200,"durationMs":1,"usageStatus":"unreported"}',
        "{not-json",
        '{"requestId":"b","timestamp":2,"provider":"p","model":"m","status":200,"durationMs":1,"usageStatus":"reported","usage":{"inputTokens":1,"outputTokens":2},"totalTokens":3}',
      ].join("\n"),
    );

    expect(readUsageEntries().map((entry) => entry.requestId)).toEqual([
      "a",
      "b",
    ]);
  });

  test("keeps missing usage distinct from zero usage", () => {
    expect(usageStatusForFinalLog(undefined)).toBe("unreported");
    expect(usageStatusForFinalLog({ inputTokens: 0, outputTokens: 0 })).toBe(
      "reported",
    );
    expect(
      usageStatusForFinalLog({
        inputTokens: 0,
        outputTokens: 0,
        estimated: true,
      }),
    ).toBe("estimated");
    expect(usageTotalTokens(undefined)).toBeUndefined();
    expect(
      usageTotalTokens({
        inputTokens: 4,
        outputTokens: 6,
        cachedInputTokens: 2,
      }),
    ).toBe(10);
    // inputTokens is inclusive of cache detail — the total never re-adds it
    expect(
      usageTotalTokens({
        inputTokens: 4,
        outputTokens: 6,
        cachedInputTokens: 2,
        cacheReadInputTokens: 1,
        cacheCreationInputTokens: 1,
      }),
    ).toBe(10);
    expect(
      usageTotalTokens({
        inputTokens: 4,
        outputTokens: 6,
        totalTokens: 50_000,
      }),
    ).toBe(50_000);
  });

  test("marks Kiro final log usage as estimated without changing other providers", () => {
    const usage = { inputTokens: 4, outputTokens: 6 };
    expect(usageForFinalLog("kiro", usage)).toEqual({
      ...usage,
      estimated: true,
    });
    expect(usageForFinalLog("kiro-p9d8524", usage)).toEqual({
      ...usage,
      estimated: true,
    });
    // cursor: adapter name AND configured-provider-name prefixes both count (devlog 130 B2 —
    // "cursor-pb51d9b" rows previously logged as accurately "reported").
    expect(usageForFinalLog("cursor", usage)).toEqual({
      ...usage,
      estimated: true,
    });
    expect(usageForFinalLog("cursor-pb51d9b", usage)).toEqual({
      ...usage,
      estimated: true,
    });
    expect(usageForFinalLog("openai", usage)).toEqual(usage);
    expect(usageForFinalLog("openai", { ...usage, estimated: true })).toEqual({
      ...usage,
      estimated: true,
    });
  });

  test("preserves cached token counts alongside estimated status", () => {
    appendUsageEntry({
      requestId: "ocx-cache",
      timestamp: 3,
      provider: "kiro",
      model: "claude-opus-4.8",
      status: 200,
      durationMs: 21,
      usageStatus: "estimated",
      usage: {
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 80,
        cacheReadInputTokens: 60,
        cacheCreationInputTokens: 20,
        estimated: true,
      },
      totalTokens: 110,
    });

    expect(readUsageEntries()[0]).toEqual({
      requestId: "ocx-cache",
      timestamp: 3,
      provider: "kiro",
      model: "claude-opus-4.8",
      status: 200,
      durationMs: 21,
      usageStatus: "estimated",
      usage: {
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 80,
        cacheReadInputTokens: 60,
        cacheCreationInputTokens: 20,
        estimated: true,
      },
      totalTokens: 110,
    });
  });

  test("persists and reads back effort / service-tier GUI metadata", () => {
    appendUsageEntry({
      requestId: "ocx-effort",
      timestamp: 9,
      provider: "openai",
      model: "gpt-5.6-sol",
      requestedModel: "gpt-5.6-sol",
      requestedEffort: "xhigh",
      effectiveEffort: "high",
      reasoningWireField: "reasoning_effort",
      reasoningWireValue: "high",
      requestedServiceTier: "priority",
      requestedSpeedLabel: "fast",
      configuredServiceTier: "auto",
      modelSupportsServiceTier: true,
      responseServiceTier: "priority",
      status: 200,
      durationMs: 5,
      usageStatus: "unreported",
    });
    expect(readUsageEntries()[0]).toMatchObject({
      requestId: "ocx-effort",
      requestedEffort: "xhigh",
      effectiveEffort: "high",
      reasoningWireField: "reasoning_effort",
      reasoningWireValue: "high",
      requestedServiceTier: "priority",
      requestedSpeedLabel: "fast",
      configuredServiceTier: "auto",
      modelSupportsServiceTier: true,
      responseServiceTier: "priority",
    });
  });

  test("readRecentUsageEntries returns only the newest N rows", () => {
    for (let i = 0; i < 12; i++) {
      appendUsageEntry({
        requestId: `ocx-tail-${i}`,
        timestamp: i,
        provider: "openai",
        model: "gpt",
        status: 200,
        durationMs: 1,
        usageStatus: "unreported",
      });
    }
    expect(readRecentUsageEntries(5).map((e) => e.requestId)).toEqual([
      "ocx-tail-7",
      "ocx-tail-8",
      "ocx-tail-9",
      "ocx-tail-10",
      "ocx-tail-11",
    ]);
    expect(readRecentUsageEntries(0)).toEqual([]);
    expect(readRecentUsageEntries(-1)).toEqual([]);
  });
});
