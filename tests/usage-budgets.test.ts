import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
  spyOn,
} from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getDefaultConfig,
  loadConfig,
  readConfigDiagnostics,
  saveConfig,
  validateConfigCandidate,
} from "../src/config";
import { drainAndShutdown } from "../src/server/lifecycle";
import {
  addRequestLog,
  clearRequestLogsForTests,
} from "../src/server/request-log";
import * as posthogServer from "../src/telemetry/posthog-server";
import {
  BudgetTracker,
  getBudgetTracker,
  resetBudgetTracker,
} from "../src/usage/budgets";

/**
 * A long-lived tracker only loads persisted state once, at construction. These
 * cover the in-process rollover: a proxy left running past local midnight (or
 * past the Monday boundary) must not keep counting into — or reporting — the
 * previous window.
 */
describe("BudgetTracker window rollover", () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env["OPENCODEX_HOME"];
    home = mkdtempSync(join(tmpdir(), "ocx-budget-"));
    process.env["OPENCODEX_HOME"] = home;
  });

  afterEach(() => {
    resetBudgetTracker();
    setSystemTime();
    if (previousHome === undefined) delete process.env["OPENCODEX_HOME"];
    else process.env["OPENCODEX_HOME"] = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  /** Wednesday 12:00 local — mid-day, mid-week, so both boundaries are reachable. */
  const wednesday = new Date(2025, 0, 8, 12, 0, 0, 0);

  function newTracker(): BudgetTracker {
    setSystemTime(wednesday);
    const tracker = new BudgetTracker({
      tokenDaily: 1_000,
      tokenWeekly: 5_000,
    });
    tracker.recordUsage("openai", "gpt-4o", {
      inputTokens: 100,
      outputTokens: 20,
    });
    expect(tracker.getUsageSummary().todayTokens).toBe(120);
    return tracker;
  }

  it("clears the daily counters after local midnight while keeping the week", () => {
    const tracker = newTracker();
    const costBefore = tracker.getUsageSummary().todayCostEur;
    expect(costBefore).toBeGreaterThan(0);

    setSystemTime(new Date(2025, 0, 9, 0, 30, 0, 0)); // Thursday, same week

    const summary = tracker.getUsageSummary();
    expect(summary.todayTokens).toBe(0);
    expect(summary.todayCostEur).toBe(0);
    expect(summary.weekTokens).toBe(120);

    tracker.recordUsage("openai", "gpt-4o", {
      inputTokens: 5,
      outputTokens: 5,
    });
    const after = tracker.getUsageSummary();
    expect(after.todayTokens).toBe(10);
    expect(after.weekTokens).toBe(130);
    tracker.shutdown();
  });

  it("clears the weekly counter once the Monday boundary passes", () => {
    const tracker = newTracker();

    setSystemTime(new Date(2025, 0, 13, 9, 0, 0, 0)); // following Monday

    const summary = tracker.getUsageSummary();
    expect(summary.todayTokens).toBe(0);
    expect(summary.weekTokens).toBe(0);
    tracker.shutdown();
  });

  it("re-arms daily alerts in the new window instead of staying latched", () => {
    setSystemTime(wednesday);
    const tracker = new BudgetTracker({ tokenDaily: 100 });
    expect(
      tracker.recordUsage("openai", "gpt-4o", {
        inputTokens: 100,
        outputTokens: 50,
      }),
    ).toHaveLength(1);
    // Same window: deduped.
    expect(
      tracker.recordUsage("openai", "gpt-4o", {
        inputTokens: 100,
        outputTokens: 50,
      }),
    ).toHaveLength(0);

    setSystemTime(new Date(2025, 0, 9, 12, 0, 0, 0));
    expect(tracker.getUsageSummary().todayTokens).toBe(0);
    const alerts = tracker.recordUsage("openai", "gpt-4o", {
      inputTokens: 100,
      outputTokens: 50,
    });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.actual).toBe(150);
    tracker.shutdown();
  });
});

describe("BudgetTracker config reload, webhook hardening, and runtime wiring", () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env["OPENCODEX_HOME"];
    home = mkdtempSync(join(tmpdir(), "ocx-budget-wired-"));
    process.env["OPENCODEX_HOME"] = home;
    resetBudgetTracker();
    clearRequestLogsForTests();
  });

  afterEach(() => {
    resetBudgetTracker();
    clearRequestLogsForTests();
    if (previousHome === undefined) delete process.env["OPENCODEX_HOME"];
    else process.env["OPENCODEX_HOME"] = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  async function flushMicrotasks(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  it("refreshes thresholds via getBudgetTracker without losing counters or breaking dedupe", () => {
    const first = getBudgetTracker({ tokenDaily: 100, alertActions: [] });
    expect(
      first.recordUsage("openai", "gpt-4o", {
        inputTokens: 60,
        outputTokens: 60,
      }),
    ).toHaveLength(1);
    // Same threshold passed again keeps dedupe latched.
    const same = getBudgetTracker({ tokenDaily: 100, alertActions: [] });
    expect(same).toBe(first);
    expect(
      same.recordUsage("openai", "gpt-4o", {
        inputTokens: 10,
        outputTokens: 10,
      }),
    ).toHaveLength(0);
    expect(same.getUsageSummary().todayTokens).toBe(140);

    // Updating threshold preserves counters and re-arms for the new threshold.
    const updated = getBudgetTracker({ tokenDaily: 200, alertActions: [] });
    expect(updated).toBe(first);
    expect(updated.getUsageSummary().todayTokens).toBe(140);
    expect(updated.getUsageSummary().limits.tokenDaily).toBe(200);
    expect(
      updated.recordUsage("openai", "gpt-4o", {
        inputTokens: 50,
        outputTokens: 20,
      }),
    ).toHaveLength(1);
    expect(updated.getUsageSummary().todayTokens).toBe(210);
  });

  it("blocks http:, loopback, RFC 1918, and metadata webhook URLs before calling fetch", async () => {
    const blockedUrls = [
      "http://93.184.216.34/webhook",
      "https://127.0.0.1/webhook",
      "https://localhost/webhook",
      "https://[::1]/webhook",
      "https://10.0.0.5/webhook",
      "https://172.16.0.10/webhook",
      "https://192.168.1.20/webhook",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/computeMetadata/v1/",
    ];

    const fetchSpy = spyOn(globalThis, "fetch");
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const webhookUrl of blockedUrls) {
        fetchSpy.mockClear();
        warnSpy.mockClear();
        const tracker = new BudgetTracker({
          tokenDaily: 10,
          alertActions: ["webhook"],
          webhookUrl,
        });
        tracker.recordUsage("openai", "gpt-4o", {
          inputTokens: 20,
          outputTokens: 0,
        });
        await flushMicrotasks();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalled();
        expect(String(warnSpy.mock.calls[0]?.[0])).toContain(
          "Webhook alert blocked",
        );
        tracker.shutdown();
      }
    } finally {
      fetchSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("logs warnings on DNS failure, non-2xx status, and network errors, and delivers valid HTTPS webhooks", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // 1. Non-2xx status logs warning
      fetchSpy.mockResolvedValueOnce(new Response("error", { status: 502 }));
      const t502 = new BudgetTracker({
        tokenDaily: 10,
        alertActions: ["webhook"],
        webhookUrl: "https://93.184.216.34/hooks/budget",
      });
      t502.recordUsage("openai", "gpt-4o", {
        inputTokens: 15,
        outputTokens: 0,
      });
      await flushMicrotasks();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(
        warnSpy.mock.calls.some((c) => String(c[0]).includes("HTTP 502")),
      ).toBe(true);
      t502.shutdown();

      // 2. Network error logs warning
      fetchSpy.mockClear();
      warnSpy.mockClear();
      fetchSpy.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
      const tErr = new BudgetTracker({
        tokenDaily: 10,
        alertActions: ["webhook"],
        webhookUrl: "https://93.184.216.34/hooks/budget",
      });
      tErr.recordUsage("openai", "gpt-4o", {
        inputTokens: 15,
        outputTokens: 0,
      });
      await flushMicrotasks();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(
        warnSpy.mock.calls.some((c) => String(c[0]).includes("ECONNREFUSED")),
      ).toBe(true);
      tErr.shutdown();

      // 3. Valid 200 delivery succeeds with redirect: "error" and no error warning
      fetchSpy.mockClear();
      warnSpy.mockClear();
      fetchSpy.mockResolvedValueOnce(new Response("ok", { status: 200 }));
      const tOk = new BudgetTracker({
        tokenDaily: 10,
        alertActions: ["webhook"],
        webhookUrl: "https://93.184.216.34/hooks/budget",
      });
      tOk.recordUsage("openai", "gpt-4o", { inputTokens: 15, outputTokens: 0 });
      await flushMicrotasks();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(warnSpy).not.toHaveBeenCalled();
      tOk.shutdown();

      // 4. Unresolvable DNS fails closed before fetch
      fetchSpy.mockClear();
      warnSpy.mockClear();
      const tDns = new BudgetTracker({
        tokenDaily: 10,
        alertActions: ["webhook"],
        webhookUrl: "https://nonexistent.invalid/hooks/budget",
      });
      tDns.recordUsage("openai", "gpt-4o", {
        inputTokens: 15,
        outputTokens: 0,
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(
        warnSpy.mock.calls.some((c) =>
          String(c[0]).includes("Webhook alert blocked"),
        ),
      ).toBe(true);
      tDns.shutdown();
    } finally {
      fetchSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("updates BudgetTracker and emits TELEMETRY_EVENTS.BUDGET_EXCEEDED from addRequestLog", () => {
    const cfg = getDefaultConfig();
    cfg.budgets = {
      tokenDaily: 100,
      alertActions: ["posthog"],
    };
    saveConfig(cfg);

    const captured: Array<{ event: string; props?: Record<string, unknown> }> =
      [];
    const posthogSpy = spyOn(posthogServer, "getServerPosthog").mockReturnValue(
      {
        capture(event: string, props?: Record<string, unknown>) {
          captured.push({ event, props });
        },
      } as ReturnType<typeof posthogServer.getServerPosthog>,
    );

    try {
      addRequestLog({
        requestId: "req-budget-1",
        timestamp: Date.now(),
        provider: "openai",
        model: "gpt-4o",
        status: 200,
        durationMs: 42,
        usageStatus: "reported",
        usage: { inputTokens: 80, outputTokens: 40 },
        totalTokens: 120,
      });

      expect(getBudgetTracker().getUsageSummary().todayTokens).toBe(120);
      expect(captured).toContainEqual({
        event: posthogServer.TELEMETRY_EVENTS.BUDGET_EXCEEDED,
        props: {
          type: "token-daily",
          threshold: 100,
          actual: 120,
        },
      });
    } finally {
      posthogSpy.mockRestore();
    }
  });

  it("flushes dirty budget-state.json counters during drainAndShutdown", async () => {
    const tracker = getBudgetTracker({ tokenDaily: 10_000, alertActions: [] });
    tracker.recordUsage("openai", "gpt-4o", {
      inputTokens: 250,
      outputTokens: 50,
    });

    const statePath = join(home, "budget-state.json");
    expect(existsSync(statePath)).toBe(false);

    await drainAndShutdown(undefined, 0);

    expect(existsSync(statePath)).toBe(true);
    const persisted = JSON.parse(readFileSync(statePath, "utf-8")) as {
      todayTokens: number;
      weekTokens: number;
    };
    expect(persisted.todayTokens).toBe(300);
    expect(persisted.weekTokens).toBe(300);
  });

  it("rejects invalid budgets in validateConfigCandidate and degrades hand-edited disk configs with a warning", () => {
    const base = getDefaultConfig();

    const valid = validateConfigCandidate({
      ...base,
      budgets: {
        tokenDaily: 50_000,
        tokenWeekly: 250_000,
        costDailyEur: 12.5,
        alertActions: ["log", "posthog", "webhook"],
        webhookUrl: "https://hooks.example.com/budget",
      },
    });
    expect(valid.ok).toBe(true);

    const invalidCases = [
      { tokenDaily: -1 },
      { tokenDaily: 0 },
      { tokenDaily: 1.5 },
      { tokenWeekly: -100 },
      { costDailyEur: -0.5 },
      { costDailyEur: 0 },
      { alertActions: ["sms"] },
      { webhookUrl: "http://hooks.example.com/budget" },
      { webhookUrl: "https://127.0.0.1/budget" },
      { webhookUrl: "https://localhost/budget" },
      { webhookUrl: "https://10.0.0.1/budget" },
      { webhookUrl: "https://169.254.169.254/latest/meta-data" },
      { unknownField: true },
    ];
    for (const budgets of invalidCases) {
      const res = validateConfigCandidate({ ...base, budgets });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain("schema_invalid: budgets");
    }

    // Hand-edited invalid budgets on disk degrades safely with a warning and keeps providers/port.
    const diskConfig = {
      ...base,
      port: 12345,
      budgets: { tokenDaily: -50, webhookUrl: "http://127.0.0.1/bad" },
    };
    writeFileSync(join(home, "config.json"), JSON.stringify(diskConfig), {
      mode: 0o600,
    });

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const loaded = loadConfig();
      expect(loaded.port).toBe(12345);
      expect(loaded.budgets).toBeUndefined();
      expect(
        warnSpy.mock.calls.some((c) => String(c[0]).includes("budgets")),
      ).toBe(true);

      const diag = readConfigDiagnostics();
      expect(diag.source).toBe("file");
      expect(diag.error).toBeNull();
      expect(diag.config.budgets).toBeUndefined();
      expect(diag.warnings?.some((w) => w.includes("budgets"))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
