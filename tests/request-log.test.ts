import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as capCooldown from "../src/providers/cap-cooldown";
import * as posthogTelemetry from "../src/telemetry/posthog-server";
import {
  filterRequestLogs,
  addFinalRequestLog,
  httpStatusFromTerminalError,
  nextRequestLogId,
  responseWithDeferredRequestLog,
  requestLogErrorCode,
  requestLogSpeedLabel,
  type RequestLogEntry,
} from "../src/server";
import {
  addRequestLog,
  aggregateAttemptUsage,
  beginRequestAttempt,
  captureClientAttribution,
  clearRequestLogsForTests,
  catalogModelSupportsServiceTier,
  readConfiguredCodexServiceTier,
  finishRequestAttempt,
  getRequestLogEntries,
  hydrateRequestLogsFromDisk,
  noteAttemptSend,
  recordAdapterRequestMetadata,
  recordFirstOutput,
  requestLogEntryFromPersistedUsage,
  sealRequestAttemptIdentity,
  bindLogFromSelectCandidate,
  bindLogProviderAccount,
  type RequestLogContext,
} from "../src/server/request-log";
import {
  clearProviderAccountRuntimeState,
  getProviderAccountOccupancy,
  releaseRequestProviderAccount,
} from "../src/providers/account-runtime-state";
import { findKeyPoolEntryId } from "../src/providers/api-keys";
import { fallbackCodexAccountLogLabel } from "../src/codex/account-label";
import { observeOpenAiResponsesPromptCache } from "../src/prompt-cache/observability";
import { bridgeToResponsesSSE } from "../src/bridge";
import type { AdapterEvent, OcxUsage } from "../src/types";
import {
  appendUsageEntry,
  flushUsageLog,
  listUsageLogFiles,
  readUsageEntries,
  resetUsageReadCacheForTests,
  type PersistedUsageEntry,
} from "../src/usage/log";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_CONFIG_PATH } from "../src/codex/paths";
import {
  installIsolatedCodexHome,
  type IsolatedCodexHome,
} from "./helpers/isolated-codex-home";

describe("request-log service-tier metadata cache", () => {
  let home: IsolatedCodexHome;
  let catalogPath: string;
  let now: number;
  let clock: ReturnType<typeof spyOn>;

  beforeEach(() => {
    home = installIsolatedCodexHome("ocx-request-log-catalog-");
    catalogPath = join(
      fs.realpathSync.native(home.path),
      "opencodex-catalog.json",
    );
    now = Date.now();
    clock = spyOn(Date, "now").mockImplementation(() => now);
  });

  afterEach(() => {
    clock.mockRestore();
    home.restore();
  });

  function writeModels(models: unknown[], path = catalogPath): void {
    fs.writeFileSync(path, JSON.stringify({ models }));
  }

  test("avoids filesystem calls within the TTL and reuses unchanged parsed catalogs after it", () => {
    writeModels([{ slug: "model", service_tiers: [{ id: "priority" }] }]);
    const reads = spyOn(fs, "readFileSync");
    const stats = spyOn(fs, "statSync");
    const exists = spyOn(fs, "existsSync");
    try {
      expect(catalogModelSupportsServiceTier("model", "fast")).toBe(true);
      const initialReads = reads.mock.calls.length;
      const initialStats = stats.mock.calls.length;
      const initialExists = exists.mock.calls.length;
      expect(initialReads).toBeGreaterThan(0);
      expect(initialStats).toBeGreaterThan(0);
      expect(catalogModelSupportsServiceTier("model", "priority")).toBe(true);
      expect(
        catalogModelSupportsServiceTier("missing", "priority"),
      ).toBeUndefined();
      expect(reads.mock.calls.length).toBe(initialReads);
      expect(stats.mock.calls.length).toBe(initialStats);
      expect(exists.mock.calls.length).toBe(initialExists);

      now += 1_001;
      expect(catalogModelSupportsServiceTier("model", "priority")).toBe(true);
      expect(
        reads.mock.calls.filter((call) => call[0] === catalogPath),
      ).toHaveLength(1);
      expect(stats.mock.calls.length).toBeGreaterThan(initialStats);
    } finally {
      reads.mockRestore();
      stats.mockRestore();
      exists.mockRestore();
    }
  });

  test("reloads same-size changes by mtime and size changes with an unchanged mtime", () => {
    writeModels([{ slug: "model", service_tiers: [{ id: "priority" }] }]);
    expect(catalogModelSupportsServiceTier("model", "priority")).toBe(true);
    const firstStat = fs.statSync(catalogPath);
    writeModels([{ slug: "model", service_tiers: [{ id: "standard" }] }]);
    expect(fs.statSync(catalogPath).size).toBe(firstStat.size);
    const changedTime = new Date(firstStat.mtimeMs + 5_000);
    fs.utimesSync(catalogPath, changedTime, changedTime);
    now += 1_001;
    expect(catalogModelSupportsServiceTier("model", "priority")).toBe(false);
    expect(catalogModelSupportsServiceTier("model", "standard")).toBe(true);

    const previousTime = fs.statSync(catalogPath).mtime;
    writeModels([
      {
        slug: "model",
        service_tiers: [{ id: "priority" }, { id: "standard" }],
      },
    ]);
    fs.utimesSync(catalogPath, previousTime, previousTime);
    now += 1_001;
    expect(catalogModelSupportsServiceTier("model", "priority")).toBe(true);
  });

  test("reloads an atomic catalog replacement with the same size and mtime", () => {
    const timestamp = new Date("2026-01-01T00:00:00Z");
    writeModels([{ slug: "model", service_tiers: [{ id: "priority" }] }]);
    fs.utimesSync(catalogPath, timestamp, timestamp);
    expect(catalogModelSupportsServiceTier("model", "priority")).toBe(true);
    const previous = fs.statSync(catalogPath);
    const replacement = join(home.path, "replacement.json");
    writeModels(
      [{ slug: "model", service_tiers: [{ id: "standard" }] }],
      replacement,
    );
    fs.utimesSync(replacement, timestamp, timestamp);
    fs.renameSync(replacement, catalogPath);
    expect(fs.statSync(catalogPath).mtimeMs).toBe(previous.mtimeMs);
    expect(fs.statSync(catalogPath).size).toBe(previous.size);
    now += 1_001;
    expect(catalogModelSupportsServiceTier("model", "priority")).toBe(false);
  });

  test("follows catalog path changes even when file metadata matches", () => {
    writeModels([{ slug: "model", service_tiers: [{ id: "priority" }] }]);
    const timestamp = new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(catalogPath, timestamp, timestamp);
    expect(catalogModelSupportsServiceTier("model", "priority")).toBe(true);
    const otherPath = join(home.path, "other.json");
    writeModels(
      [{ slug: "model", service_tiers: [{ id: "standard" }] }],
      otherPath,
    );
    fs.utimesSync(otherPath, timestamp, timestamp);
    expect(fs.statSync(otherPath).size).toBe(fs.statSync(catalogPath).size);
    fs.writeFileSync(
      join(home.path, "config.toml"),
      'model_catalog_json = "other.json"\n',
    );
    now += 1_001;
    expect(catalogModelSupportsServiceTier("model", "priority")).toBe(false);
  });

  test("keeps first-match slug/id and tier normalization semantics", () => {
    writeModels([
      null,
      "ignored",
      {
        slug: "first",
        id: "shared",
        service_tiers: [{ id: "priority" }, null, { id: 7 }],
      },
      { slug: "shared", id: "second", service_tiers: [{ id: "standard" }] },
      { slug: "unsupported", service_tiers: {} },
    ]);
    expect(catalogModelSupportsServiceTier("first", " FaSt ")).toBe(true);
    expect(catalogModelSupportsServiceTier("shared", "priority")).toBe(true);
    expect(catalogModelSupportsServiceTier("shared", "standard")).toBe(false);
    expect(catalogModelSupportsServiceTier("second", "standard")).toBe(true);
    expect(catalogModelSupportsServiceTier("first", "PRIORITY")).toBe(false);
    expect(catalogModelSupportsServiceTier("unsupported", "priority")).toBe(
      false,
    );
    expect(
      catalogModelSupportsServiceTier("missing", "priority"),
    ).toBeUndefined();
    expect(catalogModelSupportsServiceTier("first", undefined)).toBeUndefined();
    expect(catalogModelSupportsServiceTier("first", "")).toBeUndefined();
  });

  test("returns unknown for missing or unparsable files and recovers after repair", () => {
    expect(
      catalogModelSupportsServiceTier("model", "priority"),
    ).toBeUndefined();
    writeModels([{ slug: "model", service_tiers: [{ id: "priority" }] }]);
    now += 1_001;
    expect(catalogModelSupportsServiceTier("model", "priority")).toBe(true);
    fs.writeFileSync(catalogPath, "not json");
    now += 1_001;
    expect(
      catalogModelSupportsServiceTier("model", "priority"),
    ).toBeUndefined();
    writeModels([{ slug: "model" }]);
    now += 1_001;
    expect(catalogModelSupportsServiceTier("model", "priority")).toBe(false);
    fs.unlinkSync(catalogPath);
    now += 1_001;
    expect(
      catalogModelSupportsServiceTier("model", "priority"),
    ).toBeUndefined();
    for (const raw of ["null", "{}", '{"models":{}}']) {
      fs.writeFileSync(catalogPath, raw);
      now += 1_001;
      expect(
        catalogModelSupportsServiceTier("model", "priority"),
      ).toBeUndefined();
    }
  });

  test("caches the configured tier and reloads it when file metadata changes", () => {
    // The config-tier helper intentionally keeps its existing import-time config path.
    let source = 'service_tier = "fast"\n';
    let mtimeMs = 1;
    let ino = 1;
    const reads = spyOn(fs, "readFileSync").mockImplementation(
      (() => source) as typeof fs.readFileSync,
    );
    const stats = spyOn(fs, "statSync").mockImplementation((() => ({
      mtimeMs,
      size: source.length,
      ino,
    })) as typeof fs.statSync);
    try {
      expect(readConfiguredCodexServiceTier()).toBe("fast");
      expect(readConfiguredCodexServiceTier()).toBe("fast");
      expect(
        reads.mock.calls.filter((call) => call[0] === CODEX_CONFIG_PATH),
      ).toHaveLength(1);
      now += 1_001;
      expect(readConfiguredCodexServiceTier()).toBe("fast");
      expect(
        reads.mock.calls.filter((call) => call[0] === CODEX_CONFIG_PATH),
      ).toHaveLength(1);
      source = 'service_tier = "auto"\n';
      mtimeMs += 1;
      now += 1_001;
      expect(readConfiguredCodexServiceTier()).toBe("auto");
      source = 'service_tier = "fast"\n';
      ino += 1;
      now += 1_001;
      expect(readConfiguredCodexServiceTier()).toBe("fast");
      source = 'service_tier = ""\n';
      now += 1_001;
      expect(readConfiguredCodexServiceTier()).toBe("");
      source = "service_tier = [invalid\n";
      now += 1_001;
      expect(readConfiguredCodexServiceTier()).toBeUndefined();
      stats.mockImplementation(() => {
        throw new Error("missing config");
      });
      now += 1_001;
      expect(readConfiguredCodexServiceTier()).toBeUndefined();
      stats.mockImplementation((() => ({
        mtimeMs: 3,
        size: source.length,
      })) as typeof fs.statSync);
      reads.mockImplementation(() => {
        throw new Error("unreadable config");
      });
      now += 1_001;
      expect(readConfiguredCodexServiceTier()).toBeUndefined();
    } finally {
      reads.mockRestore();
      stats.mockRestore();
    }
  });
});

async function* replayAdapterEvents(
  events: AdapterEvent[],
): AsyncGenerator<AdapterEvent> {
  for (const event of events) yield event;
}

function log(overrides: Partial<RequestLogEntry>): RequestLogEntry {
  return {
    requestId: "ocx-test",
    timestamp: 1,
    model: "gpt-test",
    provider: "openai",
    status: 200,
    durationMs: 10,
    usageStatus: "unreported",
    ...overrides,
  };
}

describe("request telemetry privacy", () => {
  test("strips account-scoped provider labels before external telemetry", () => {
    const telemetry = spyOn(
      posthogTelemetry,
      "captureRequestTelemetry",
    ).mockImplementation(() => {});
    clearRequestLogsForTests();

    const entry = log({ provider: "openai-pabcdef" });
    addRequestLog(entry);

    expect(telemetry).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai" }),
    );
    expect(getRequestLogEntries()[0]?.provider).toBe("openai-pabcdef");
    telemetry.mockRestore();
    clearRequestLogsForTests();
  });

  test("forwards only pricing-safe combo attempt fields to external generation telemetry", () => {
    const telemetry = spyOn(
      posthogTelemetry,
      "captureRequestTelemetry",
    ).mockImplementation(() => {});
    clearRequestLogsForTests();

    addRequestLog(
      log({
        provider: "combo",
        attempts: [
          {
            ordinal: 1,
            provider: "openai-pabcdef",
            model: "gpt-5.6-sol",
            adapter: "openai-chat",
            status: 200,
            durationMs: 10,
            sendCount: 1,
            recoveryKinds: [],
            usageStatus: "reported",
            usage: { inputTokens: 10, outputTokens: 2 },
            providerAccountId: "must-not-leave-local-log",
          },
        ],
      }),
    );

    expect(telemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        attempts: [
          {
            ordinal: 1,
            provider: "openai",
            model: "gpt-5.6-sol",
            usageStatus: "reported",
            usage: { inputTokens: 10, outputTokens: 2 },
          },
        ],
      }),
    );
    telemetry.mockRestore();
    clearRequestLogsForTests();
  });

  test("forwards client streaming state to external generation telemetry", () => {
    const telemetry = spyOn(
      posthogTelemetry,
      "captureRequestTelemetry",
    ).mockImplementation(() => {});
    clearRequestLogsForTests();

    addRequestLog(log({ stream: true }));

    expect(telemetry).toHaveBeenCalledWith(
      expect.objectContaining({ stream: true }),
    );
    telemetry.mockRestore();
    clearRequestLogsForTests();
  });
});

describe("request log metadata", () => {
  test("records the adapter's exact outbound reasoning parameter", () => {
    const attempt = beginRequestAttempt(1, "xai", "grok-4.5", "openai-chat");
    const logCtx: RequestLogContext = {
      model: "grok-4.5",
      provider: "xai",
      requestedEffort: "max",
      activeAttempt: attempt,
    };

    recordAdapterRequestMetadata(logCtx, {
      url: "https://api.x.ai/v1/chat/completions",
      method: "POST",
      headers: {},
      body: "{}",
      reasoningLog: {
        effectiveEffort: "high",
        wireField: "reasoning_effort",
        wireValue: "high",
      },
    });

    expect(logCtx).toMatchObject({
      requestedEffort: "max",
      effectiveEffort: "high",
      reasoningWireField: "reasoning_effort",
      reasoningWireValue: "high",
    });
    expect(attempt).toMatchObject({
      requestedEffort: "max",
      effectiveEffort: "high",
      reasoningWireField: "reasoning_effort",
      reasoningWireValue: "high",
    });

    const sensitiveAlias = ["sk", "proj", "redaction-fixture"].join("-");
    recordAdapterRequestMetadata(logCtx, {
      url: "https://provider.test/v1/chat/completions",
      method: "POST",
      headers: {},
      body: "{}",
      reasoningLog: {
        effectiveEffort: sensitiveAlias,
        wireField: "reasoning_effort",
        wireValue: sensitiveAlias,
      },
    });
    expect(logCtx.effectiveEffort).not.toContain("redaction-fixture");
    expect(logCtx.reasoningWireValue).not.toContain("redaction-fixture");
    expect(attempt.effectiveEffort).not.toContain("redaction-fixture");
    expect(attempt.reasoningWireValue).not.toContain("redaction-fixture");
  });

  test("records and replaces outbound prompt-cache metadata at the adapter seam", () => {
    const logCtx: RequestLogContext = {
      model: "gpt-5.6-terra",
      provider: "openai",
      promptCache: {
        version: 1,
        keyPresent: false,
        mode: "default",
        prewarm: false,
        comparisonRequested: false,
        previousResponseIdPresent: false,
        breakpointCount: 0,
        inputItemCount: 0,
        toolCount: 0,
      },
    };

    recordAdapterRequestMetadata(logCtx, {
      url: "https://api.openai.com/v1/responses",
      method: "POST",
      headers: {},
      body: "{}",
      promptCacheLog: {
        version: 1,
        keyPresent: true,
        mode: "implicit",
        ttl: "30m",
        prewarm: false,
        comparisonRequested: false,
        previousResponseIdPresent: true,
        breakpointCount: 1,
        inputItemCount: 3,
        toolCount: 2,
        toolsFingerprint: "0123456789abcdef01234567",
      },
    });
    expect(logCtx.promptCache).toMatchObject({
      keyPresent: true,
      mode: "implicit",
      previousResponseIdPresent: true,
      breakpointCount: 1,
      toolCount: 2,
    });

    recordAdapterRequestMetadata(logCtx, {
      url: "https://strict-provider.test/v1/responses",
      method: "POST",
      headers: {},
      body: "{}",
    });
    expect(logCtx.promptCache).toBeUndefined();
  });

  test("malformed adapter reasoning metadata never interrupts request logging", () => {
    const malformed = [
      { effectiveEffort: 123, wireField: "reasoning_effort", wireValue: 123 },
      {
        effectiveEffort: null,
        wireField: "reasoning_effort",
        wireValue: "high",
      },
      { effectiveEffort: {}, wireField: "reasoning_effort", wireValue: "high" },
      { effectiveEffort: "high", wireField: "unknown", wireValue: "high" },
      { effectiveEffort: "high", wireField: "reasoning_effort", wireValue: "" },
      {
        effectiveEffort: "high",
        wireField: "thinking_budget",
        wireValue: null,
      },
      { effectiveEffort: "high", wireField: "thinking_budget", wireValue: {} },
      {
        effectiveEffort: "high",
        wireField: "thinking_budget",
        wireValue: Number.NaN,
      },
      { effectiveEffort: "high", wireField: "thinking_budget", wireValue: -1 },
    ];

    for (const reasoningLog of malformed) {
      const attempt = beginRequestAttempt(1, "xai", "grok-4.5", "openai-chat");
      const logCtx: RequestLogContext = {
        model: "grok-4.5",
        provider: "xai",
        requestedEffort: "max",
        effectiveEffort: "stale",
        reasoningWireField: "reasoning_effort",
        reasoningWireValue: "stale",
        activeAttempt: attempt,
      };
      Object.assign(attempt, {
        effectiveEffort: "stale",
        reasoningWireField: "reasoning_effort",
        reasoningWireValue: "stale",
      });

      expect(() =>
        recordAdapterRequestMetadata(logCtx, {
          url: "https://provider.test/v1/chat/completions",
          method: "POST",
          headers: {},
          body: "{}",
          reasoningLog: reasoningLog as never,
        }),
      ).not.toThrow();
      expect(logCtx.effectiveEffort).toBeUndefined();
      expect(logCtx.reasoningWireField).toBeUndefined();
      expect(logCtx.reasoningWireValue).toBeUndefined();
      expect(attempt.requestedEffort).toBe("max");
      expect(attempt.effectiveEffort).toBeUndefined();
      expect(attempt.reasoningWireField).toBeUndefined();
      expect(attempt.reasoningWireValue).toBeUndefined();
    }
  });

  test("recordFirstOutput is one-shot for request and active attempt (WP4 TTFT)", () => {
    const attempt = beginRequestAttempt(1, "a", "m1", "openai-chat");
    const logCtx: RequestLogContext = {
      model: "m1",
      provider: "a",
      activeAttempt: attempt,
      activeAttemptStartedAt: 1_000,
    };
    recordFirstOutput(logCtx, 500, 1_250);
    expect(logCtx.firstOutputMs).toBe(750); // request-relative
    expect(attempt.firstOutputMs).toBe(250); // attempt-relative
    // second call is a no-op
    recordFirstOutput(logCtx, 500, 9_999);
    expect(logCtx.firstOutputMs).toBe(750);
    expect(attempt.firstOutputMs).toBe(250);
    // invalid clock inputs never record
    const fresh: RequestLogContext = { model: "m", provider: "p" };
    recordFirstOutput(fresh, Number.NaN, 100);
    expect(fresh.firstOutputMs).toBeUndefined();
  });

  test("addFinalRequestLog preserves client stream state", () => {
    const entries: RequestLogEntry[] = [];
    addFinalRequestLog(
      "ocx-stream",
      0,
      { model: "m", provider: "p", stream: true },
      200,
      undefined,
      (entry) => entries.push(entry),
    );
    expect(entries[0]?.stream).toBe(true);
  });

  test("addFinalRequestLog preserves firstOutputMs; unset stays absent", () => {
    const captured: RequestLogEntry[] = [];
    addFinalRequestLog(
      "ocx-ttft",
      0,
      { model: "m", provider: "p", firstOutputMs: 12 },
      200,
      undefined,
      (entry) => captured.push(entry),
    );
    expect(captured[0]?.firstOutputMs).toBe(12);
    const captured2: RequestLogEntry[] = [];
    addFinalRequestLog(
      "ocx-nostream",
      0,
      { model: "m", provider: "p" },
      200,
      undefined,
      (entry) => captured2.push(entry),
    );
    expect(captured2[0]).not.toHaveProperty("firstOutputMs");
  });

  test("captureClientAttribution captures peer address and user-agent", () => {
    const req = new Request("http://localhost/v1/chat/completions", {
      headers: { "user-agent": "droid/1.2.3" },
    });
    const server = { requestIP: () => ({ address: " 100.65.83.86 " }) };
    // The peer address is truncated to its /24 prefix at capture — Logs and
    // usage.jsonl never see the exact client host.
    expect(captureClientAttribution(req, server)).toEqual({
      clientAddress: "100.65.83.0",
      clientUserAgent: "droid/1.2.3",
    });
    const v6 = { requestIP: () => ({ address: "2001:db8:abcd:1234:5678::9" }) };
    expect(captureClientAttribution(req, v6).clientAddress).toBe(
      "2001:db8:abcd::",
    );
    const mapped = { requestIP: () => ({ address: "::ffff:100.65.83.86" }) };
    expect(captureClientAttribution(req, mapped).clientAddress).toBe(
      "::ffff:100.65.83.0",
    );
  });

  test("captureClientAttribution degrades on synthetic requests and caps field lengths", () => {
    const req = new Request("http://localhost/v1/chat/completions", {
      headers: { "user-agent": `u/1.2.3 ${"x".repeat(400)}` },
    });
    const throwing = {
      requestIP: (): { address: string } | null => {
        throw new Error("no socket");
      },
    };
    const captured = captureClientAttribution(req, throwing);
    expect(captured.clientAddress).toBeUndefined();
    expect(captured.clientUserAgent).toBe("u/1.2.3");
    const bare = new Request("http://localhost/v1/chat/completions");
    expect(captureClientAttribution(bare, null)).toEqual({});
  });

  test("captureClientAttribution keeps only a safe CLI fingerprint", () => {
    const secret = ["sk", "fixture", "value", "1234567890"].join("-");
    const tokenBearing = new Headers({
      "user-agent": `mystery-cli/9.9 Bearer ${secret}; token=other-fixture`,
    });
    const captured = captureClientAttribution(tokenBearing);
    expect(captured).toEqual({ clientUserAgent: "mystery-cli/9.9" });
    expect(JSON.stringify(captured)).not.toContain(secret);
    expect(JSON.stringify(captured)).not.toContain("other-fixture");
    expect(
      captureClientAttribution(
        new Headers({ "user-agent": `Bearer ${secret}` }),
      ),
    ).toEqual({});
    expect(
      captureClientAttribution(
        new Headers({ "user-agent": "unversioned-private-metadata" }),
      ),
    ).toEqual({});
    const fakeProductKey = ["sk", "fixture", "somecredential", "1234567"].join(
      "-",
    );
    const fakeGithubKey = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ123456"].join("_");
    expect(
      captureClientAttribution(
        new Headers({ "user-agent": `${fakeProductKey}/1.2` }),
      ),
    ).toEqual({});
    expect(
      captureClientAttribution(
        new Headers({ "user-agent": `${fakeGithubKey}/1.2` }),
      ),
    ).toEqual({});
    expect(
      captureClientAttribution(
        new Headers({ "user-agent": "codex_cli_rs/0.74.0 token=fixture" }),
      ),
    ).toEqual({ clientUserAgent: "codex_cli_rs/0.74.0" });
    expect(
      captureClientAttribution(
        new Headers({
          "user-agent": "@anthropic-ai/sdk/0.74.0; token=fixture",
        }),
      ),
    ).toEqual({ clientUserAgent: "@anthropic-ai/sdk/0.74.0" });
    expect(captureClientAttribution(new Headers())).toEqual({});
  });

  test("addFinalRequestLog persists client attribution and hydrates it back", () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-req-log-client-"));
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = home;
    clearRequestLogsForTests();
    resetUsageReadCacheForTests();
    try {
      const secret = "fixture-credential-not-for-storage";
      const rawUserAgent = `droid/1.2.3 token=${secret}`;
      const logCtx: RequestLogContext = {
        model: "deepseek-v4-1-flash",
        provider: "neon",
        clientAddress: "100.65.83.86",
        clientUserAgent: rawUserAgent,
      };
      addFinalRequestLog("ocx-client", 1, logCtx, 200);
      const [logged] = getRequestLogEntries();
      // A caller that bypasses the capture boundary with a raw address still gets the
      // masked prefix everywhere — in-memory ring, usage.jsonl, and rehydrated reads.
      expect(logged?.clientAddress).toBe("100.65.83.0");
      expect(logged?.clientUserAgent).toBe("droid/1.2.3");
      const [persisted] = readUsageEntries();
      const persistedRaw = listUsageLogFiles()
        .map((file) => readFileSync(file.path, "utf8"))
        .join("\n");
      expect(persistedRaw).not.toContain(secret);
      expect(persistedRaw).not.toContain("100.65.83.86");
      expect(persisted?.clientAddress).toBe("100.65.83.0");
      expect(persisted?.clientUserAgent).toBe("droid/1.2.3");
      const roundTripped = requestLogEntryFromPersistedUsage(persisted!);
      expect(roundTripped.clientAddress).toBe("100.65.83.0");
      expect(roundTripped.clientUserAgent).toBe("droid/1.2.3");
      const legacy = requestLogEntryFromPersistedUsage({
        ...persisted!,
        clientUserAgent: rawUserAgent,
      });
      expect(legacy.clientUserAgent).toBe("droid/1.2.3");
      expect(JSON.stringify(legacy)).not.toContain(secret);
      // Rows written before masking shipped rehydrate through the same boundary.
      const legacyAddress = requestLogEntryFromPersistedUsage({
        ...persisted!,
        clientAddress: "100.65.83.86",
      });
      expect(legacyAddress.clientAddress).toBe("100.65.83.0");

      // A credential disguised as a conventional product/version name must never
      // survive even if a caller bypasses the capture boundary with a raw logCtx.
      for (const credentialProduct of [
        ["sk", "abcDEF1234567890"].join("-"),
        ["ghp", "AbcDEF123456789012345"].join("_"),
      ]) {
        addFinalRequestLog(
          `ocx-credential-product-${credentialProduct.length}`,
          3,
          {
            model: "m",
            provider: "p",
            clientUserAgent: `${credentialProduct}/1.0`,
          },
          200,
        );
        expect(getRequestLogEntries().at(-1)?.clientUserAgent).toBeUndefined();
        expect(readUsageEntries().at(-1)?.clientUserAgent).toBeUndefined();
        const persistedCredRaw = listUsageLogFiles()
          .map((file) => readFileSync(file.path, "utf8"))
          .join("\n");
        expect(persistedCredRaw).not.toContain(credentialProduct);
      }
    } finally {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      resetUsageReadCacheForTests();
      clearRequestLogsForTests();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("records ordered attempts with sealed identity, fresh estimates, and deduplicated recoveries", () => {
    const a = beginRequestAttempt(1, "provisional-a", "model-a", "openai-chat");
    noteAttemptSend(a, 100);
    noteAttemptSend(a, 120, "transient-5xx");
    noteAttemptSend(a, 120, "transient-5xx");
    sealRequestAttemptIdentity(a, "chatgpt-pabcdef", "openai-responses");
    finishRequestAttempt(a, 503, 12);

    const b = beginRequestAttempt(2, "prov-b", "model-b", "openai-chat");
    noteAttemptSend(b, undefined);
    finishRequestAttempt(b, 200, 8, {
      inputTokens: 10,
      outputTokens: 2,
      cachedInputTokens: 4,
      cacheReadInputTokens: 4,
    });

    expect(a).toMatchObject({
      ordinal: 1,
      provider: "chatgpt-pabcdef",
      adapter: "openai-responses",
      status: 503,
      sendCount: 3,
      inputTokenEstimate: 120,
      recoveryKinds: ["transient-5xx"],
      usageStatus: "estimated",
      usage: { inputTokens: 120, outputTokens: 0, estimated: true },
      totalTokens: 120,
      errorCode: "server_is_overloaded",
    });
    expect(b).toMatchObject({
      status: 200,
      sendCount: 1,
      usageStatus: "reported",
      totalTokens: 12,
    });

    expect(aggregateAttemptUsage([a, b])).toEqual({
      status: "estimated",
      totalTokens: 132,
      usage: {
        inputTokens: 130,
        outputTokens: 2,
        totalTokens: 132,
        cachedInputTokens: 4,
        cacheReadInputTokens: 4,
        estimated: true,
      },
    });
  });

  test("folds partial and unsupported attempt measurement honestly", () => {
    const reported = finishRequestAttempt(
      beginRequestAttempt(1, "a", "m1", "openai-chat"),
      200,
      1,
      { inputTokens: 4, outputTokens: 1 },
    );
    const unreported = finishRequestAttempt(
      beginRequestAttempt(2, "b", "m2", "openai-chat"),
      503,
      1,
    );
    expect(aggregateAttemptUsage([reported, unreported])).toMatchObject({
      status: "unreported",
      usage: { inputTokens: 4, outputTokens: 1 },
      totalTokens: 5,
    });
    const unsupportedA = { ...unreported, usageStatus: "unsupported" as const };
    const unsupportedB = {
      ...unreported,
      ordinal: 3,
      usageStatus: "unsupported" as const,
    };
    expect(aggregateAttemptUsage([unsupportedA, unsupportedB])).toEqual({
      status: "unsupported",
    });
  });

  test("final combo logging keeps one logical row and finalizes its active attempt", () => {
    const entries: RequestLogEntry[] = [];
    const a = beginRequestAttempt(1, "a", "model-a", "openai-chat");
    recordAdapterRequestMetadata(
      {
        model: "model-a",
        provider: "a",
        requestedEffort: "minimal",
        activeAttempt: a,
      },
      {
        url: "https://provider-a.test/v1/chat/completions",
        method: "POST",
        headers: {},
        body: "{}",
        reasoningLog: {
          effectiveEffort: "low",
          wireField: "thinking_budget",
          wireValue: 0,
        },
      },
    );
    finishRequestAttempt(a, 503, 3, { inputTokens: 4, outputTokens: 1 });
    const b = beginRequestAttempt(2, "b", "model-b", "openai-chat");
    noteAttemptSend(b, undefined);
    const start = Date.now();
    const logCtx: RequestLogContext = {
      model: "combo/free",
      provider: "combo",
      requestedModel: "combo/free",
      requestedEffort: "max",
      comboId: "free",
      resolvedModel: "model-b",
      providerAdapter: "openai-chat",
      usage: { inputTokens: 10, outputTokens: 2 },
      attempts: [a, b],
      activeAttempt: b,
      activeAttemptStartedAt: start,
    };
    recordAdapterRequestMetadata(logCtx, {
      url: "https://provider.test/v1/chat/completions",
      method: "POST",
      headers: {},
      body: "{}",
      reasoningLog: {
        effectiveEffort: "high",
        wireField: "reasoning_effort",
        wireValue: "high",
      },
    });
    addFinalRequestLog("combo-parent", start, logCtx, 200, undefined, (entry) =>
      entries.push(entry),
    );

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      provider: "combo",
      model: "combo/free",
      requestedModel: "combo/free",
      resolvedModel: "model-b",
      usageStatus: "reported",
      usage: { inputTokens: 14, outputTokens: 3, totalTokens: 17 },
      totalTokens: 17,
      attempts: [
        {
          provider: "a",
          status: 503,
          requestedEffort: "minimal",
          effectiveEffort: "low",
          reasoningWireField: "thinking_budget",
          reasoningWireValue: 0,
        },
        {
          provider: "b",
          status: 200,
          usage: { inputTokens: 10, outputTokens: 2 },
          requestedEffort: "max",
          effectiveEffort: "high",
          reasoningWireField: "reasoning_effort",
          reasoningWireValue: "high",
        },
      ],
    });
  });

  test("combo finalization does not backfill winner account id onto other providers", () => {
    const entries: RequestLogEntry[] = [];
    const openaiAttempt = beginRequestAttempt(
      1,
      "openai",
      "gpt",
      "openai-chat",
    );
    const anthropicAttempt = beginRequestAttempt(
      2,
      "anthropic",
      "claude",
      "anthropic",
    );
    finishRequestAttempt(openaiAttempt, 503, 1);
    finishRequestAttempt(anthropicAttempt, 200, 2, {
      inputTokens: 1,
      outputTokens: 1,
    });
    const logCtx: RequestLogContext = {
      model: "combo/free",
      provider: "anthropic",
      requestedModel: "combo/free",
      comboId: "free",
      providerAccountId: "anthropic-seat-x",
      attempts: [openaiAttempt, anthropicAttempt],
      activeAttempt: anthropicAttempt,
    };
    addFinalRequestLog(
      "combo-xprov",
      Date.now(),
      logCtx,
      200,
      undefined,
      (entry) => entries.push(entry),
    );
    expect(entries[0]?.providerAccountId).toBe("anthropic-seat-x");
    expect(entries[0]?.attempts?.[0]?.providerAccountId).toBeUndefined();
    expect(entries[0]?.attempts?.[1]?.providerAccountId).toBe(
      "anthropic-seat-x",
    );
  });

  test("streaming terminal usage updates only the committed final attempt", async () => {
    const entries: RequestLogEntry[] = [];
    const attempt = beginRequestAttempt(1, "b", "model-b", "openai-chat");
    noteAttemptSend(attempt, undefined);
    const payload = JSON.stringify({
      type: "response.completed",
      response: {
        status: "completed",
        model: "model-b",
        usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 },
      },
    });
    const response = responseWithDeferredRequestLog(
      new Response(`data: ${payload}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      }),
      "combo-stream",
      Date.now(),
      {
        model: "combo/free",
        provider: "combo",
        requestedModel: "combo/free",
        attempts: [attempt],
        activeAttempt: attempt,
        activeAttemptStartedAt: Date.now(),
      },
      (entry) => entries.push(entry),
    );
    await response.text();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.attempts).toEqual([
      expect.objectContaining({
        ordinal: 1,
        status: 200,
        usageStatus: "reported",
        usage: { inputTokens: 9, outputTokens: 3, totalTokens: 12 },
      }),
    ]);
  });

  test("provider filtering matches attempts while status filtering remains parent-only", () => {
    const combo = log({
      provider: "combo",
      model: "combo/free",
      status: 200,
      attempts: [
        {
          ordinal: 1,
          provider: "a",
          model: "m1",
          adapter: "openai-chat",
          status: 503,
          durationMs: 2,
          sendCount: 1,
          recoveryKinds: [],
          usageStatus: "unreported",
        },
      ],
    });
    expect(
      filterRequestLogs([combo], new URLSearchParams("provider=a")),
    ).toEqual([combo]);
    expect(
      filterRequestLogs([combo], new URLSearchParams("provider=a&status=503")),
    ).toEqual([]);
  });

  test("records the Claude surface on the final log entry", () => {
    const entries: RequestLogEntry[] = [];
    addFinalRequestLog(
      "ocx-test-claude",
      Date.now(),
      { model: "claude-sonnet-4-5", provider: "openai", surface: "claude" },
      200,
      { closeReason: "non_stream" },
      (entry) => entries.push(entry),
    );

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ surface: "claude" });
  });

  test("cursor rows: adapter drives estimated status and the input estimate fills in:0 (devlog 130 B2)", () => {
    const entries: RequestLogEntry[] = [];
    addFinalRequestLog(
      "ocx-test-cursor",
      Date.now(),
      {
        model: "gpt-5.6-luna",
        provider: "cursor-pb51d9b",
        providerAdapter: "cursor",
        surface: "claude",
        usage: { inputTokens: 0, outputTokens: 98 },
        usageLogInputTokens: 44000,
      },
      200,
      { closeReason: "terminal" },
      (entry) => entries.push(entry),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.usageStatus).toBe("estimated");
    expect(entries[0]!.usage).toMatchObject({
      inputTokens: 44000,
      outputTokens: 98,
      estimated: true,
    });
  });

  test("accurate providers stay untouched when no input estimate is stashed", () => {
    const entries: RequestLogEntry[] = [];
    addFinalRequestLog(
      "ocx-test-anthropic",
      Date.now(),
      {
        model: "claude-fable-5",
        provider: "anthropic-pb51d9b",
        providerAdapter: "anthropic",
        surface: "claude",
        usage: {
          inputTokens: 353000,
          outputTokens: 2033,
          cachedInputTokens: 350000,
          cacheReadInputTokens: 350000,
          cacheCreationInputTokens: 1200,
        },
      },
      200,
      { closeReason: "terminal" },
      (entry) => entries.push(entry),
    );
    expect(entries[0]!.usageStatus).toBe("reported");
    expect(entries[0]!.usage).toMatchObject({
      inputTokens: 353000,
      cacheReadInputTokens: 350000,
    });
    expect(entries[0]!.usage!.estimated).toBeUndefined();
  });

  test("generates compact request ids", () => {
    expect(nextRequestLogId(1_700_000_000_000)).toMatch(
      /^ocx-[a-z0-9]+-[a-z0-9]+$/,
    );
    expect(nextRequestLogId(1_700_000_000_000)).not.toBe(
      nextRequestLogId(1_700_000_000_000),
    );
  });

  test("classifies status codes with optional upstream error context", () => {
    expect(requestLogErrorCode(200)).toBeUndefined();
    expect(requestLogErrorCode(400)).toBe("invalid_request_error");
    expect(requestLogErrorCode(401)).toBe("invalid_api_key");
    expect(requestLogErrorCode(403)).toBe("permission_denied");
    expect(requestLogErrorCode(403, "Provider error 403")).toBe(
      "permission_denied",
    );
    expect(
      requestLogErrorCode(
        403,
        "Provider error 403: this model requires a subscription, upgrade for access: https://ollama.com/upgrade",
      ),
    ).toBe("subscription_required");
    expect(
      requestLogErrorCode(
        401,
        "Provider error 401: this model requires a subscription, upgrade for access",
      ),
    ).toBe("invalid_api_key");
    expect(requestLogErrorCode(429)).toBe("rate_limit_exceeded");
    expect(requestLogErrorCode(499)).toBe("client_closed_request");
    expect(
      requestLogErrorCode(502, "client closed request during web-search"),
    ).toBe("client_closed_request");
    expect(requestLogErrorCode(503)).toBe("server_is_overloaded");
    expect(requestLogErrorCode(502)).toBe("upstream_server_error");
    expect(requestLogErrorCode(404)).toBe("http_404");
    expect(requestLogErrorCode(418)).toBe("http_418");
  });

  test("final 403 logs use permission/subscription codes instead of invalid_api_key", () => {
    const entries: RequestLogEntry[] = [];
    addFinalRequestLog(
      "ocx-test-403-perm",
      Date.now(),
      {
        model: "kimi-k2.7-code",
        provider: "ollama-cloud",
        upstreamError: "Provider error 403",
      },
      403,
      { closeReason: "non_stream" },
      (entry) => entries.push(entry),
    );
    expect(entries[0]).toMatchObject({
      status: 403,
      errorCode: "permission_denied",
      upstreamError: "Provider error 403",
    });

    const subEntries: RequestLogEntry[] = [];
    addFinalRequestLog(
      "ocx-test-403-sub",
      Date.now(),
      {
        model: "kimi-k2.7-code",
        provider: "ollama-cloud",
        upstreamError:
          "Provider error 403: this model requires a subscription, upgrade for access: https://ollama.com/upgrade",
      },
      403,
      { closeReason: "non_stream" },
      (entry) => subEntries.push(entry),
    );
    expect(subEntries[0]).toMatchObject({
      status: 403,
      errorCode: "subscription_required",
    });
  });

  test("maps Codex fast service tier spellings to a display speed label", () => {
    expect(requestLogSpeedLabel("priority")).toBe("fast");
    expect(requestLogSpeedLabel("fast")).toBe("fast");
    expect(requestLogSpeedLabel(" PRIORITY ")).toBe("fast");
    expect(requestLogSpeedLabel("auto")).toBeUndefined();
    expect(requestLogSpeedLabel(undefined)).toBeUndefined();
  });

  test("filters logs by provider, status, and tail", () => {
    const logs = [
      log({ requestId: "a", provider: "openai", status: 200 }),
      log({ requestId: "b", provider: "umans", status: 429 }),
      log({
        requestId: "c",
        provider: "umans",
        status: 502,
        requestedServiceTier: "priority",
        requestedSpeedLabel: "fast",
      }),
      log({ requestId: "d", provider: "opencode-go", status: 500 }),
    ];

    expect(
      filterRequestLogs(logs, new URLSearchParams("provider=umans")).map(
        (entry) => entry.requestId,
      ),
    ).toEqual(["b", "c"]);
    expect(
      filterRequestLogs(logs, new URLSearchParams("status=5xx")).map(
        (entry) => entry.requestId,
      ),
    ).toEqual(["c", "d"]);
    expect(
      filterRequestLogs(logs, new URLSearchParams("status=429")).map(
        (entry) => entry.requestId,
      ),
    ).toEqual(["b"]);
    expect(
      filterRequestLogs(logs, new URLSearchParams("tail=2")).map(
        (entry) => entry.requestId,
      ),
    ).toEqual(["c", "d"]);

    const combined = filterRequestLogs(
      logs,
      new URLSearchParams("provider=umans&status=5xx&tail=1"),
    );
    expect(combined.map((entry) => entry.requestId)).toEqual(["c"]);
  });

  test("deferred JSON logging preserves response service tier before final log", async () => {
    const entries: RequestLogEntry[] = [];
    const logCtx = {
      model: "gpt-5.5",
      provider: "chatgpt-p000001",
      requestedModel: "gpt-5.5",
      requestedEffort: "xhigh",
      effectiveEffort: "high",
      reasoningWireField: "reasoning_effort",
      reasoningWireValue: "high",
      requestedServiceTier: "priority",
      requestedSpeedLabel: requestLogSpeedLabel("priority"),
      configuredServiceTier: "fast",
      configuredSpeedLabel: requestLogSpeedLabel("fast"),
      modelSupportsServiceTier: true,
    };
    const response = responseWithDeferredRequestLog(
      new Response(
        JSON.stringify({
          model: "gpt-5.5",
          service_tier: "auto",
          status: "completed",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      "ocx-test-json",
      Date.now(),
      logCtx,
      (entry) => entries.push(entry),
    );

    expect(await response.json()).toMatchObject({
      model: "gpt-5.5",
      service_tier: "auto",
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      requestedModel: "gpt-5.5",
      requestedEffort: "xhigh",
      effectiveEffort: "high",
      reasoningWireField: "reasoning_effort",
      reasoningWireValue: "high",
      requestedServiceTier: "priority",
      requestedSpeedLabel: "fast",
      configuredServiceTier: "fast",
      configuredSpeedLabel: "fast",
      modelSupportsServiceTier: true,
      responseServiceTier: "auto",
      resolvedModel: "gpt-5.5",
      usageStatus: "unreported",
    });
  });

  test("deferred JSON logging captures reported usage", async () => {
    const entries: RequestLogEntry[] = [];
    const response = responseWithDeferredRequestLog(
      new Response(
        JSON.stringify({
          model: "gpt-5.5",
          status: "completed",
          usage: {
            input_tokens: 100,
            output_tokens: 23,
            input_tokens_details: { cached_tokens: 7, cache_write_tokens: 3 },
            output_tokens_details: { reasoning_tokens: 5 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      "ocx-test-json-usage",
      Date.now(),
      { model: "gpt-5.5", provider: "openai" },
      (entry) => entries.push(entry),
    );

    await response.text();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      usageStatus: "reported",
      // input_tokens is inclusive of cache detail; total is input+output, never re-added
      totalTokens: 123,
      usage: {
        inputTokens: 100,
        outputTokens: 23,
        cachedInputTokens: 7,
        cacheReadInputTokens: 7,
        cacheCreationInputTokens: 3,
        reasoningOutputTokens: 5,
      },
    });
  });

  test("deferred JSON logging accepts ChatCompletions-shape usage", async () => {
    const entries: RequestLogEntry[] = [];
    const response = responseWithDeferredRequestLog(
      new Response(
        JSON.stringify({
          model: "gpt-5.5",
          usage: { prompt_tokens: 42, completion_tokens: 7 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      "ocx-test-json-chat-completions",
      Date.now(),
      { model: "gpt-5.5", provider: "chatgpt" },
      (entry) => entries.push(entry),
    );
    await response.text();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      usageStatus: "reported",
      totalTokens: 49,
      usage: { inputTokens: 42, outputTokens: 7 },
    });
  });

  test("deferred SSE logging captures terminal reported usage", async () => {
    const entries: RequestLogEntry[] = [];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"type":"response.completed","response":{"status":"completed","model":"gpt-5.5","usage":{"input_tokens":9,"output_tokens":4}}}\n\n',
          ),
        );
        controller.close();
      },
    });
    const response = responseWithDeferredRequestLog(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      "ocx-test-sse-usage",
      Date.now(),
      { model: "gpt-5.5", provider: "openai" },
      (entry) => entries.push(entry),
    );

    await response.text();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      terminalStatus: "completed",
      usageStatus: "reported",
      totalTokens: 13,
      usage: { inputTokens: 9, outputTokens: 4 },
    });
  });

  test("deferred SSE logging marks Kiro usage as estimated without changing SSE payload", async () => {
    const entries: RequestLogEntry[] = [];
    const payload =
      '{"type":"response.completed","response":{"status":"completed","model":"kiro/claude-sonnet-4.5","usage":{"input_tokens":9,"output_tokens":4}}}';
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${payload}\n\n`));
        controller.close();
      },
    });
    const response = responseWithDeferredRequestLog(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      "ocx-test-kiro-sse-usage",
      Date.now(),
      { model: "kiro/claude-sonnet-4.5", provider: "kiro-p9d8524" },
      (entry) => entries.push(entry),
    );

    const text = await response.text();
    expect(text).toContain('"usage":{"input_tokens":9,"output_tokens":4}');
    expect(text).not.toContain("estimated");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      terminalStatus: "completed",
      usageStatus: "estimated",
      totalTokens: 13,
      usage: { inputTokens: 9, outputTokens: 4, estimated: true },
    });
  });

  test("deferred SSE logging captures the granular upstream reason from response.failed", async () => {
    const entries: RequestLogEntry[] = [];
    const cursorMessage =
      "Cursor rate limit exceeded: Cursor Connect error resource_exhausted: too many requests";
    const failedPayload = JSON.stringify({
      type: "response.failed",
      response: {
        error: {
          type: "rate_limit_error",
          code: "rate_limit_exceeded",
          message: cursorMessage,
        },
        last_error: {
          type: "rate_limit_error",
          code: "rate_limit_exceeded",
          message: cursorMessage,
        },
      },
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(`data: ${failedPayload}\n\n`),
        );
        controller.close();
      },
    });
    const response = responseWithDeferredRequestLog(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      "ocx-test-cursor-rate-limit",
      Date.now(),
      { model: "cursor/gpt-5", provider: "cursor" },
      (entry) => entries.push(entry),
    );

    await response.text();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      terminalStatus: "failed",
      upstreamError: cursorMessage,
      status: 429,
      errorCode: "rate_limit_exceeded",
    });
  });

  test("deferred SSE logging maps web-search client closes to 499 client_cancel", async () => {
    const entries: RequestLogEntry[] = [];
    const message = "client closed request during web-search";
    const failedPayload = JSON.stringify({
      type: "response.failed",
      response: {
        error: {
          type: "invalid_request_error",
          code: "client_closed_request",
          message,
        },
        last_error: {
          type: "invalid_request_error",
          code: "client_closed_request",
          message,
        },
      },
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(`data: ${failedPayload}\n\n`),
        );
        controller.close();
      },
    });
    const response = responseWithDeferredRequestLog(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      "ocx-test-web-search-client-close",
      Date.now(),
      { model: "k3", provider: "kimi" },
      (entry) => entries.push(entry),
    );

    await response.text();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      terminalStatus: "failed",
      upstreamError: message,
      status: 499,
      errorCode: "client_closed_request",
      closeReason: "client_cancel",
    });
  });

  test("addFinalRequestLog does not record provider cap-cooldowns", () => {
    const spy = spyOn(capCooldown, "recordProviderCapCooldown");
    addFinalRequestLog(
      "ocx-test-no-cap",
      Date.now(),
      {
        model: "cline-sonnet",
        provider: "cline-pass",
        providerConfigKey: "cline-pass",
        upstreamError:
          'Error 429: {"code":"INFERENCE_CAP_ERROR","message":"weekly Clinepass limit. The limit resets in 1d 22h"}',
      },
      429,
      { closeReason: "non_stream" },
      () => {},
    );
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test("addFinalRequestLog remaps legacy 502 client-close messages to 499", () => {
    const entries: RequestLogEntry[] = [];
    addFinalRequestLog(
      "ocx-test-legacy-client-close",
      Date.now(),
      {
        model: "k3",
        provider: "kimi",
        upstreamError: "client closed request during web-search",
      },
      502,
      { terminalStatus: "failed", closeReason: "terminal" },
      (entry) => entries.push(entry),
    );
    expect(entries[0]).toMatchObject({
      status: 499,
      errorCode: "client_closed_request",
      closeReason: "client_cancel",
      upstreamError: "client closed request during web-search",
    });
  });

  test("addFinalRequestLog keeps requested model and routed provider on early failures", () => {
    const entries: RequestLogEntry[] = [];
    addFinalRequestLog(
      "ocx-test-early-fail",
      Date.now(),
      {
        model: "unknown",
        provider: "unknown",
        requestedModel: "tencent/hy3:free",
        providerConfigKey: "kilo",
      },
      400,
      { closeReason: "non_stream" },
      (entry) => entries.push(entry),
    );
    expect(entries[0]).toMatchObject({
      model: "tencent/hy3:free",
      provider: "kilo",
      status: 400,
    });
  });

  test("addFinalRequestLog extracts account suffix from provider display labels", () => {
    const entries: RequestLogEntry[] = [];
    addFinalRequestLog(
      "ocx-test-account",
      Date.now(),
      { model: "gpt-5.6-sol", provider: "openai-p104398" },
      200,
      undefined,
      (entry) => entries.push(entry),
    );
    expect(entries[0]).toMatchObject({
      provider: "openai-p104398",
      account: "p104398",
    });
  });

  test("key-pool bind stamps providerAccountId in usage JSONL without the secret", () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-req-log-keypool-"));
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = home;
    clearRequestLogsForTests();
    resetUsageReadCacheForTests();
    // Placeholder token shape is constrained by scripts/privacy-scan.ts's tests/ allowlist.
    const secret = "sk-test-000111222333444";
    try {
      const attempt = beginRequestAttempt(
        1,
        "openai",
        "gpt-5.5",
        "openai-chat",
      );
      const logCtx: RequestLogContext = {
        model: "gpt-5.5",
        provider: "openai",
        activeAttempt: attempt,
        attempts: [attempt],
      };
      const resolvedId = findKeyPoolEntryId(
        { apiKey: secret, apiKeyPool: [{ id: "k1a2b3c4", key: secret }] },
        secret,
      );
      expect(resolvedId).toBe("k1a2b3c4");
      bindLogFromSelectCandidate(logCtx, {
        keyPool: { provider: "openai", accountId: resolvedId! },
      });
      bindLogProviderAccount(logCtx, "key-pool", "openai", "k2b3c4d5");
      expect(
        getProviderAccountOccupancy("key-pool", "openai", "k2b3c4d5").inFlight,
      ).toBe(1);
      addFinalRequestLog("ocx-key-pool", 1, logCtx, 200);
      expect(
        getProviderAccountOccupancy("key-pool", "openai", "k2b3c4d5").inFlight,
      ).toBe(0);
      expect(logCtx.providerAccountId).toBeUndefined();
      flushUsageLog();
      const raw = listUsageLogFiles()
        .map((file) => readFileSync(file.path, "utf-8"))
        .join("\n");
      expect(raw).not.toContain(secret);
      expect(raw).not.toContain("sk-test-000111");
      const [entry] = readUsageEntries();
      expect(entry?.providerAccountId).toBe("k2b3c4d5");
      expect(entry?.attempts?.[0]?.providerAccountId).toBe("k2b3c4d5");
      expect(entry).not.toHaveProperty("account");
    } finally {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      resetUsageReadCacheForTests();
      clearRequestLogsForTests();
      clearProviderAccountRuntimeState();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("codex bind without config hashes providerAccountId for usage", () => {
    const logCtx: RequestLogContext = { model: "gpt-5", provider: "codex" };
    bindLogFromSelectCandidate(logCtx, {
      authCtx: { kind: "pool", accountId: "raw-store-id-12345" },
    });
    expect(logCtx.providerAccountId).toBe(
      fallbackCodexAccountLogLabel("raw-store-id-12345"),
    );
    expect(logCtx.providerAccountId).not.toBe("raw-store-id-12345");
    releaseRequestProviderAccount(logCtx);
  });

  test("addFinalRequestLog releases inFlight when addLog throws", () => {
    clearProviderAccountRuntimeState();
    const logCtx: RequestLogContext = {
      model: "gpt-5",
      provider: "anthropic",
      activeAttempt: beginRequestAttempt(1, "anthropic", "claude", "anthropic"),
    };
    bindLogProviderAccount(logCtx, "oauth", "anthropic", "aaaa1111");
    expect(
      getProviderAccountOccupancy("oauth", "anthropic", "aaaa1111").inFlight,
    ).toBe(1);
    expect(() =>
      addFinalRequestLog(
        "throw-log",
        Date.now(),
        logCtx,
        500,
        undefined,
        () => {
          throw new Error("persist failed");
        },
      ),
    ).toThrow("persist failed");
    expect(
      getProviderAccountOccupancy("oauth", "anthropic", "aaaa1111").inFlight,
    ).toBe(0);
  });

  test("httpStatusFromTerminalError maps Cursor tool catalog limits to 400", () => {
    expect(
      httpStatusFromTerminalError({
        type: "invalid_request_error",
        code: "tool_catalog_too_large",
        message: "Cursor resource limit exceeded: tool catalog too large",
      }),
    ).toBe(400);
  });

  test("httpStatusFromTerminalError maps Cursor quota-style resource exhaustion to 429", () => {
    expect(
      httpStatusFromTerminalError({
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
        message:
          "Cursor rate limit exceeded: Cursor Connect error resource limit exceeded: Error",
      }),
    ).toBe(429);
  });

  test("httpStatusFromTerminalError maps client-closed web-search aborts to 499", () => {
    expect(
      httpStatusFromTerminalError({
        type: "invalid_request_error",
        code: "client_closed_request",
        message: "client closed request during web-search",
      }),
    ).toBe(499);
    expect(
      httpStatusFromTerminalError({
        message: "client closed request during web-search",
      }),
    ).toBe(499);
  });

  test("httpStatusFromTerminalError preserves auth precedence and permission status", () => {
    expect(
      httpStatusFromTerminalError({
        type: "authentication_error",
        code: "invalid_api_key",
        message: "upgrade your subscription",
      }),
    ).toBe(401);
    expect(
      httpStatusFromTerminalError({
        type: "permission_error",
        code: "permission_denied",
        message: "Access denied",
      }),
    ).toBe(403);
    expect(
      httpStatusFromTerminalError({
        type: "permission_error",
        code: "subscription_required",
        message: "this model requires a subscription",
      }),
    ).toBe(403);
  });

  test("upstream reason capture redacts secret-shaped error messages", async () => {
    const entries: RequestLogEntry[] = [];
    const failedPayload = JSON.stringify({
      type: "response.failed",
      error: { message: "unauthorized: Bearer secret-leak-abc123" },
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(`data: ${failedPayload}\n\n`),
        );
        controller.close();
      },
    });
    const response = responseWithDeferredRequestLog(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      "ocx-test-cursor-redact",
      Date.now(),
      { model: "cursor/gpt-5", provider: "cursor" },
      (entry) => entries.push(entry),
    );

    const text = await response.text();
    expect(text).toContain(
      '"message":"unauthorized: Bearer secret-leak-abc123"',
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].upstreamError).not.toContain("secret-leak-abc123");
    expect(entries[0].upstreamError).toContain("[REDACTED]");
  });

  test("plain-text upstream errors are captured in deferred logging", async () => {
    const entries: RequestLogEntry[] = [];
    const response = responseWithDeferredRequestLog(
      new Response("provider says nope", {
        status: 400,
        headers: { "content-type": "text/plain" },
      }),
      "ocx-test-plain-upstream-error",
      Date.now(),
      {
        model: "opencode-free/deepseek-v4-flash-free",
        provider: "opencode-free",
      },
      (entry) => entries.push(entry),
    );

    const text = await response.text();
    expect(text).toBe("provider says nope");
    expect(entries).toHaveLength(1);
    expect(entries[0].upstreamError).toBe("provider says nope");
  });

  test("deferred SSE logging uses adapter-provided Kiro log input tokens", async () => {
    const entries: RequestLogEntry[] = [];
    const payload =
      '{"type":"response.completed","response":{"status":"completed","model":"kiro/claude-sonnet-4.5","usage":{"input_tokens":9,"output_tokens":4}}}';
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${payload}\n\n`));
        controller.close();
      },
    });
    const response = responseWithDeferredRequestLog(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      "ocx-test-kiro-sse-log-usage",
      Date.now(),
      {
        model: "kiro/claude-sonnet-4.5",
        provider: "kiro-p9d8524",
        usageLogInputTokens: 240_000,
      },
      (entry) => entries.push(entry),
    );

    const text = await response.text();
    expect(text).toContain('"input_tokens":9');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      usageStatus: "estimated",
      totalTokens: 240_004,
      usage: { inputTokens: 240_000, outputTokens: 4, estimated: true },
    });
  });

  test("deferred logging preserves a bridged Kiro absolute context checkpoint", async () => {
    const entries: RequestLogEntry[] = [];
    const body = bridgeToResponsesSSE(
      replayAdapterEvents([
        {
          type: "done",
          usage: {
            inputTokens: 58,
            outputTokens: 100,
            contextTotalTokens: 50_000,
            estimated: true,
          },
        },
      ]),
      "kiro/claude-opus-5",
    );
    const response = responseWithDeferredRequestLog(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      "ocx-test-kiro-context-checkpoint",
      Date.now(),
      {
        model: "kiro/claude-opus-5",
        provider: "kiro-p9d8524",
        usageLogInputTokens: 200,
      },
      (entry) => entries.push(entry),
    );

    const text = await response.text();
    expect(text).toContain('"input_tokens":49900');
    expect(text).toContain('"total_tokens":50000');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      usageStatus: "estimated",
      totalTokens: 50_000,
      usage: {
        inputTokens: 49_900,
        outputTokens: 100,
        totalTokens: 50_000,
        estimated: true,
      },
    });
  });

  test("deferred logging keeps the checkpoint when the bridge reports raw usage (production path)", async () => {
    // Regression guard for the composition that shipped the bug. The test above exercises the
    // OLD source of logged usage: re-parsing the bridged wire, where responsesUsage() folds
    // contextTotalTokens into input_tokens/total_tokens. Production no longer does that —
    // responses/core.ts wires bridgeToResponsesSSE's onUsage callback, stores the RAW adapter
    // usage and sets usageFromBridge, which suppresses wire re-parsing. In that shape the
    // cumulative figure exists ONLY as contextTotalTokens, so usage-log normalization has to
    // carry the field or Kiro context growth vanishes from every persisted row.
    const entries: RequestLogEntry[] = [];
    let reportedRaw: OcxUsage | undefined;
    const logCtx: Partial<RequestLogContext> = {
      model: "kiro/claude-opus-5",
      provider: "kiro-p9d8524",
      usageLogInputTokens: 200,
    };
    const body = bridgeToResponsesSSE(
      replayAdapterEvents([
        {
          type: "done",
          usage: {
            inputTokens: 58,
            outputTokens: 100,
            contextTotalTokens: 50_000,
            estimated: true,
          },
        },
      ]),
      "kiro/claude-opus-5",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        onUsage: (usage) => {
          // Mirror responses/core.ts: store RAW adapter usage and mark provenance so the
          // deferred logger does not re-parse the wire.
          reportedRaw = usage;
          logCtx.usageFromBridge = true;
          if (usage) logCtx.usage = usage;
        },
      },
    );
    const response = responseWithDeferredRequestLog(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      "ocx-test-kiro-raw-usage-checkpoint",
      Date.now(),
      logCtx,
      (entry) => entries.push(entry),
    );
    await response.text();

    // The bridge hands the logger the RAW adapter usage, not the projected wire shape.
    expect(reportedRaw).toMatchObject({
      inputTokens: 58,
      contextTotalTokens: 50_000,
    });
    expect(entries).toHaveLength(1);
    const logged = entries[0]?.usage;
    expect(logged?.contextTotalTokens).toBe(50_000);
    // Cache detail stays absent so cost estimation still reports cache_detail_missing —
    // the provenance behavior that the raw-usage change was introduced to protect.
    expect(logged && "cacheReadInputTokens" in logged).toBe(false);
    expect(logged && "cacheCreationInputTokens" in logged).toBe(false);

    // End-to-end: the checkpoint must also survive serialization to usage.jsonl. Asserting
    // only the in-memory entry would pass even while persistence silently drops the field,
    // which is exactly how the original regression escaped review.
    const home = mkdtempSync(join(tmpdir(), "ocx-req-log-usage-"));
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = home;
    try {
      resetUsageReadCacheForTests();
      appendUsageEntry({
        requestId: entries[0]!.requestId,
        timestamp: entries[0]!.timestamp,
        provider: entries[0]!.provider,
        model: entries[0]!.model,
        status: entries[0]!.status,
        durationMs: entries[0]!.durationMs,
        usageStatus: entries[0]!.usageStatus,
        ...(logged ? { usage: logged } : {}),
      });
      const [persisted] = readUsageEntries();
      expect(persisted?.usage?.contextTotalTokens).toBe(50_000);
    } finally {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      resetUsageReadCacheForTests();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("final logging shows numeric Kiro estimates even when SSE usage is absent", async () => {
    const entries: RequestLogEntry[] = [];
    const response = responseWithDeferredRequestLog(
      new Response(null, { status: 200 }),
      "ocx-test-kiro-fallback-log-usage",
      Date.now(),
      {
        model: "kiro/claude-opus-4.8",
        provider: "kiro-p442fff",
        usageLogInputTokens: 133_900,
      },
      (entry) => entries.push(entry),
    );

    await response.text();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      usageStatus: "estimated",
      totalTokens: 133_900,
      usage: { inputTokens: 133_900, outputTokens: 0, estimated: true },
    });
  });

  test("deferred SSE logging surfaces upstream_stall_timeout reason as upstreamError", async () => {
    const entries: RequestLogEntry[] = [];
    const incompletePayload = JSON.stringify({
      type: "response.incomplete",
      response: {
        status: "incomplete",
        incomplete_details: { reason: "upstream_stall_timeout" },
      },
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(`data: ${incompletePayload}\n\n`),
        );
        controller.close();
      },
    });
    const response = responseWithDeferredRequestLog(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      "ocx-test-stall-timeout",
      Date.now(),
      { model: "cursor/kimi-k2.7-code", provider: "cursor" },
      (entry) => entries.push(entry),
    );

    await response.text();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      terminalStatus: "incomplete",
      status: 502,
      errorCode: "upstream_server_error",
    });
    expect(entries[0].upstreamError).toContain("upstream_stall_timeout");
    expect(entries[0].upstreamError).toContain("Upstream stalled");
  });

  test("deferred SSE logging treats the requested output limit as a successful terminal", async () => {
    const entries: RequestLogEntry[] = [];
    const incompletePayload = JSON.stringify({
      type: "response.incomplete",
      response: {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        usage: { input_tokens: 9, output_tokens: 64 },
      },
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(`data: ${incompletePayload}\n\n`),
        );
        controller.close();
      },
    });
    const response = responseWithDeferredRequestLog(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      "ocx-test-requested-output-limit",
      Date.now(),
      { model: "anthropic/claude-sonnet-5", provider: "anthropic" },
      (entry) => entries.push(entry),
    );

    await response.text();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      terminalStatus: "incomplete",
      status: 200,
      usageStatus: "reported",
      usage: { inputTokens: 9, outputTokens: 64 },
      upstreamError:
        "Output reached the requested token limit (max_output_tokens)",
    });
    expect(entries[0]).not.toHaveProperty("errorCode");
  });

  test("deferred SSE logging surfaces adapter_eof reason as upstreamError", async () => {
    const entries: RequestLogEntry[] = [];
    const incompletePayload = JSON.stringify({
      type: "response.incomplete",
      response: {
        status: "incomplete",
        incomplete_details: { reason: "adapter_eof" },
      },
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(`data: ${incompletePayload}\n\n`),
        );
        controller.close();
      },
    });
    const response = responseWithDeferredRequestLog(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      "ocx-test-adapter-eof",
      Date.now(),
      { model: "cursor/kimi-k2.7-code", provider: "cursor" },
      (entry) => entries.push(entry),
    );

    await response.text();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      terminalStatus: "incomplete",
      status: 502,
      errorCode: "upstream_server_error",
    });
    expect(entries[0].upstreamError).toContain("adapter_eof");
    expect(entries[0].upstreamError).toContain("ended unexpectedly");
  });
});

describe("request log restart hydrate", () => {
  test("projects persisted usage rows into /api/logs entries", () => {
    const persisted: PersistedUsageEntry = {
      requestId: "ocx-revive",
      timestamp: 1_800_000_000_000,
      provider: "chatgpt-pabcdef",
      model: "gpt-5.6-sol",
      requestedModel: "gpt-5.6-sol",
      requestedEffort: "high",
      effectiveEffort: "high",
      reasoningWireField: "reasoning_effort",
      reasoningWireValue: "high",
      requestedServiceTier: "priority",
      requestedSpeedLabel: "fast",
      configuredServiceTier: "auto",
      modelSupportsServiceTier: true,
      stream: true,
      status: 502,
      durationMs: 42,
      usageStatus: "unreported",
      errorCode: "upstream_server_error",
      terminalStatus: "failed",
      closeReason: "terminal",
      upstreamError: "socket connection was closed unexpectedly",
      traceId: "ocx-revive",
      trace: {
        mode: "redacted",
        stored: true,
        requestBytes: 42,
        requestHash: "a".repeat(32),
      },
    };
    expect(requestLogEntryFromPersistedUsage(persisted)).toEqual({
      requestId: "ocx-revive",
      timestamp: 1_800_000_000_000,
      provider: "chatgpt-pabcdef",
      model: "gpt-5.6-sol",
      requestedModel: "gpt-5.6-sol",
      requestedEffort: "high",
      effectiveEffort: "high",
      reasoningWireField: "reasoning_effort",
      reasoningWireValue: "high",
      requestedServiceTier: "priority",
      requestedSpeedLabel: "fast",
      configuredServiceTier: "auto",
      modelSupportsServiceTier: true,
      stream: true,
      status: 502,
      durationMs: 42,
      usageStatus: "unreported",
      errorCode: "upstream_server_error",
      terminalStatus: "failed",
      closeReason: "terminal",
      upstreamError: "socket connection was closed unexpectedly",
      traceId: "ocx-revive",
      trace: {
        mode: "redacted",
        stored: true,
        requestBytes: 42,
        requestHash: "a".repeat(32),
      },
    });
  });

  test("hydrateRequestLogsFromDisk restores the last ring of usage.jsonl after a process wipe", () => {
    clearRequestLogsForTests();
    expect(getRequestLogEntries()).toHaveLength(0);

    const persisted: PersistedUsageEntry[] = [
      {
        requestId: "ocx-old",
        timestamp: 1,
        provider: "openai",
        model: "gpt-a",
        status: 200,
        durationMs: 1,
        usageStatus: "reported",
        usage: { inputTokens: 1, outputTokens: 1 },
        totalTokens: 2,
      },
      {
        requestId: "ocx-sticky-502",
        timestamp: 2,
        provider: "openai",
        model: "gpt-b",
        requestedEffort: "xhigh",
        status: 502,
        durationMs: 9,
        usageStatus: "unreported",
        errorCode: "upstream_server_error",
        terminalStatus: "failed",
        closeReason: "terminal",
        upstreamError: "Provider unreachable",
      },
    ];

    expect(hydrateRequestLogsFromDisk(() => persisted)).toBe(2);
    expect(getRequestLogEntries().map((e) => e.requestId)).toEqual([
      "ocx-old",
      "ocx-sticky-502",
    ]);
    expect(getRequestLogEntries()[1]).toMatchObject({
      requestId: "ocx-sticky-502",
      status: 502,
      errorCode: "upstream_server_error",
      upstreamError: "Provider unreachable",
      requestedEffort: "xhigh",
    });

    // Idempotent: a second start in the same process must not duplicate.
    expect(hydrateRequestLogsFromDisk(() => persisted)).toBe(0);
    expect(getRequestLogEntries()).toHaveLength(2);
  });

  test("hydrate keeps only the newest MAX_LOG_SIZE rows from a long usage.jsonl", () => {
    clearRequestLogsForTests();
    const persisted: PersistedUsageEntry[] = Array.from(
      { length: 205 },
      (_, i) => ({
        requestId: `ocx-${i}`,
        timestamp: i,
        provider: "openai",
        model: "gpt",
        status: 200,
        durationMs: 1,
        usageStatus: "unreported" as const,
      }),
    );
    expect(hydrateRequestLogsFromDisk(() => persisted)).toBe(200);
    const ids = getRequestLogEntries().map((e) => e.requestId);
    expect(ids[0]).toBe("ocx-5");
    expect(ids.at(-1)).toBe("ocx-204");
  });

  test("hydrate swallows usage.jsonl read failures instead of crashing startup", () => {
    clearRequestLogsForTests();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        hydrateRequestLogsFromDisk(() => {
          throw new Error("EISDIR: illegal operation on a directory");
        }),
      ).toBe(0);
      expect(getRequestLogEntries()).toHaveLength(0);
      expect(warn).toHaveBeenCalled();
      // Still idempotent after the failed attempt.
      expect(
        hydrateRequestLogsFromDisk(() => {
          throw new Error("should not run");
        }),
      ).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("prompt-cache request log lifecycle", () => {
  test("snapshots adapter metadata at recording, finalization, and hydration", () => {
    const observation = observeOpenAiResponsesPromptCache({
      tools: [{ type: "function", name: "lookup" }],
    })!;
    const context: RequestLogContext = {
      provider: "openai",
      model: "test-model",
      providerAdapter: "openai-responses",
    };
    recordAdapterRequestMetadata(context, {
      url: "https://provider.test/v1/responses",
      method: "POST",
      headers: {},
      body: "{}",
      promptCacheLog: observation,
    });
    expect(context.promptCache).toEqual(observation);
    expect(context.promptCache).not.toBe(observation);
    observation.toolCount = 99;
    expect(context.promptCache?.toolCount).toBe(1);

    const entries: RequestLogEntry[] = [];
    addFinalRequestLog(
      "cache-snapshot",
      Date.now(),
      context,
      200,
      undefined,
      (entry) => entries.push(entry),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      adapter: "openai-responses",
      promptCache: { toolCount: 1 },
    });
    expect(entries[0].promptCache).not.toBe(context.promptCache);
    context.promptCache!.toolCount = 50;
    expect(entries[0].promptCache?.toolCount).toBe(1);

    const restored = requestLogEntryFromPersistedUsage(entries[0]);
    expect(restored.adapter).toBe("openai-responses");
    expect(restored.promptCache).toEqual(entries[0].promptCache);
    expect(restored.promptCache).not.toBe(entries[0].promptCache);
    restored.promptCache!.toolCount = 25;
    expect(entries[0].promptCache?.toolCount).toBe(1);
  });

  test.each([true, false])(
    "combo winner determines adapter and cache metadata (observed=%s)",
    (observed) => {
      const context: RequestLogContext = {
        provider: "winner",
        model: "combo/test",
        comboId: "test",
        providerAdapter: "openai-responses",
        attempts: [
          finishRequestAttempt(
            beginRequestAttempt(1, "first", "a", "openai-responses"),
            503,
            1,
          ),
          finishRequestAttempt(
            beginRequestAttempt(2, "winner", "b", "openai-chat"),
            200,
            1,
          ),
        ],
      };
      const request = {
        url: "https://provider.test/v1/responses",
        method: "POST" as const,
        headers: {},
        body: "{}",
      };
      recordAdapterRequestMetadata(context, {
        ...request,
        promptCacheLog: observeOpenAiResponsesPromptCache({
          prompt_cache_key: "initial",
        }),
      });
      const finalObservation = observed
        ? observeOpenAiResponsesPromptCache({
            prompt_cache_options: { mode: "explicit" },
          })
        : undefined;
      recordAdapterRequestMetadata(context, {
        ...request,
        promptCacheLog: finalObservation,
      });
      const entries: RequestLogEntry[] = [];
      addFinalRequestLog(
        "cache-failover",
        Date.now(),
        context,
        200,
        undefined,
        (entry) => entries.push(entry),
      );
      expect(entries).toHaveLength(1);
      expect(entries[0].adapter).toBe("openai-chat");
      if (observed) expect(entries[0].promptCache).toEqual(finalObservation);
      else expect(entries[0]).not.toHaveProperty("promptCache");
    },
  );

  test("historical usage rows hydrate without inventing adapter or cache metadata", () => {
    const restored = requestLogEntryFromPersistedUsage(log({}));
    expect(restored).not.toHaveProperty("adapter");
    expect(restored).not.toHaveProperty("promptCache");
  });
});
