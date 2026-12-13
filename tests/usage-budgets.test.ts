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
  BudgetTracker,
  ensureBudgetUsageObserver,
  getBudgetTracker,
  resetBudgetTracker,
} from "../src/usage/budgets";
import { flushUsageLog } from "../src/usage/log";
import { addRequestLog } from "../src/server/request-log";
import { drainAndShutdown } from "../src/server/lifecycle";
import {
  getDefaultConfig,
  loadConfig,
  readConfigDiagnostics,
  validateConfigCandidate,
} from "../src/config";
import {
  getServerPosthog,
  resetServerPosthog,
  TELEMETRY_EVENTS,
} from "../src/telemetry/posthog-server";
import { handleLogsUsageRoutes } from "../src/server/management/logs-usage-routes";
import type { ManagementContext } from "../src/server/management/context";
import type { OcxConfig } from "../src/types";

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
    resetBudgetTracker();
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

describe("BudgetTracker runtime observer, PostHog, and shutdown persistence", () => {
  let home: string;
  let previousHome: string | undefined;
  let previousPosthogKey: string | undefined;

  beforeEach(() => {
    previousHome = process.env["OPENCODEX_HOME"];
    previousPosthogKey = process.env["OCX_POSTHOG_KEY"];
    home = mkdtempSync(join(tmpdir(), "ocx-budget-runtime-"));
    process.env["OPENCODEX_HOME"] = home;
    resetBudgetTracker();
    resetServerPosthog();
  });

  afterEach(() => {
    flushUsageLog();
    resetBudgetTracker();
    resetServerPosthog();
    if (previousHome === undefined) delete process.env["OPENCODEX_HOME"];
    else process.env["OPENCODEX_HOME"] = previousHome;
    if (previousPosthogKey === undefined) delete process.env["OCX_POSTHOG_KEY"];
    else process.env["OCX_POSTHOG_KEY"] = previousPosthogKey;
    rmSync(home, { recursive: true, force: true });
  });

  it("flows completed proxy requests from addRequestLog through appendUsageEntry to BudgetTracker and PostHog", () => {
    process.env["OCX_POSTHOG_KEY"] = "phc_test_budget_key";
    const posthog = getServerPosthog();
    expect(posthog).not.toBeNull();
    const captureSpy = spyOn(posthog!, "capture").mockImplementation(() => {});

    ensureBudgetUsageObserver({
      tokenDaily: 100,
      alertActions: ["posthog"],
    });
    // Idempotent second call must not double-count.
    ensureBudgetUsageObserver({
      tokenDaily: 100,
      alertActions: ["posthog"],
    });

    addRequestLog({
      requestId: "req-budget-1",
      timestamp: Date.now(),
      provider: "openai",
      model: "gpt-4o",
      status: 200,
      durationMs: 120,
      usageStatus: "reported",
      usage: { inputTokens: 80, outputTokens: 40 },
      totalTokens: 120,
    });
    flushUsageLog();

    const summary = getBudgetTracker().getUsageSummary();
    expect(summary.todayTokens).toBe(120);
    expect(summary.weekTokens).toBe(120);
    expect(summary.todayCostEur).toBeGreaterThan(0);
    expect(getBudgetTracker().getFiredAlerts()).toEqual(["token-daily"]);

    expect(captureSpy).toHaveBeenCalledWith(TELEMETRY_EVENTS.BUDGET_EXCEEDED, {
      type: "token-daily",
      threshold: 100,
      actual: 120,
    });
    captureSpy.mockRestore();
  });

  it("persists dirty budget counters to budget-state.json during drainAndShutdown after flushUsageLog", async () => {
    ensureBudgetUsageObserver({ tokenDaily: 10_000, alertActions: ["log"] });

    addRequestLog({
      requestId: "req-shutdown-1",
      timestamp: Date.now(),
      provider: "openai",
      model: "gpt-4o",
      status: 200,
      durationMs: 95,
      usageStatus: "reported",
      usage: { inputTokens: 250, outputTokens: 50 },
      totalTokens: 300,
    });

    const statePath = join(home, "budget-state.json");
    expect(existsSync(statePath)).toBe(false);

    await drainAndShutdown(undefined, 500);

    expect(existsSync(statePath)).toBe(true);
    const persisted = JSON.parse(readFileSync(statePath, "utf-8")) as {
      todayTokens: number;
      weekTokens: number;
      todayCostEur: number;
    };
    expect(persisted.todayTokens).toBe(300);
    expect(persisted.weekTokens).toBe(300);
    expect(persisted.todayCostEur).toBeGreaterThan(0);
  });

  it("applies live config edits via updateConfig without restarting", () => {
    const tracker = getBudgetTracker({
      tokenDaily: 100,
      alertActions: ["log"],
    });
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    expect(
      tracker.recordUsage("openai", "gpt-4o", {
        inputTokens: 60,
        outputTokens: 60,
      }),
    ).toHaveLength(1);
    expect(tracker.getFiredAlerts()).toEqual(["token-daily"]);

    // Update limit live to 500; fired dedup resets for changed threshold.
    tracker.updateConfig({ tokenDaily: 500, alertActions: ["log"] });
    expect(tracker.getUsageSummary().limits.tokenDaily).toBe(500);
    expect(tracker.getFiredAlerts()).toEqual([]);

    // Crossing the new 500 limit fires again.
    expect(
      tracker.recordUsage("openai", "gpt-4o", {
        inputTokens: 400,
        outputTokens: 0,
      }),
    ).toHaveLength(1);
    expect(tracker.getFiredAlerts()).toEqual(["token-daily"]);

    warnSpy.mockRestore();
  });
});

describe("Budget webhook SSRF hardening and delivery logging", () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env["OPENCODEX_HOME"];
    home = mkdtempSync(join(tmpdir(), "ocx-budget-webhook-"));
    process.env["OPENCODEX_HOME"] = home;
    resetBudgetTracker();
  });

  afterEach(() => {
    resetBudgetTracker();
    if (previousHome === undefined) delete process.env["OPENCODEX_HOME"];
    else process.env["OPENCODEX_HOME"] = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("blocks DNS-resolved private/metadata IPs before fetch and logs structured warnings", async () => {
    const fetchCalls: string[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    const tracker = new BudgetTracker(
      {
        tokenDaily: 10,
        alertActions: ["webhook"],
        webhookUrl: "https://rebind.example.com/hook?token=supersecret",
      },
      {
        resolvePublicAddresses: async () => {
          throw new Error(
            "budget webhook URL hostname rebind.example.com resolves to a cloud metadata endpoint (169.254.169.254)",
          );
        },
        fetchFn: (async (url: string | URL | Request) => {
          fetchCalls.push(String(url));
          return new Response("ok", { status: 200 });
        }) as typeof fetch,
      },
    );

    tracker.recordUsage("openai", "gpt-4o", {
      inputTokens: 20,
      outputTokens: 0,
    });
    await tracker.flushPendingWebhooks();

    expect(fetchCalls).toHaveLength(0);
    const delivery = tracker.getLastWebhookDelivery();
    expect(delivery).not.toBeNull();
    expect(delivery?.ok).toBe(false);
    expect(delivery?.blocked).toBe(true);
    expect(delivery?.error).toContain("169.254.169.254");
    expect(delivery?.url).toBe("https://rebind.example.com/hook");
    expect(delivery?.url).not.toContain("supersecret");
    expect(warnSpy).toHaveBeenCalled();

    tracker.shutdown();
    warnSpy.mockRestore();
  });

  it("logs delivery failures instead of swallowing errors silently", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    const tracker = new BudgetTracker(
      {
        tokenDaily: 10,
        alertActions: ["webhook"],
        webhookUrl: "https://hooks.example.com/budget",
      },
      {
        resolvePublicAddresses: async () => ({
          hostname: "hooks.example.com",
          addresses: [{ address: "93.184.216.34", family: 4 }],
          privateNetwork: false,
        }),
        fetchFn: (async () =>
          new Response("server error", {
            status: 500,
            statusText: "Internal Server Error",
          })) as typeof fetch,
      },
    );

    tracker.recordUsage("openai", "gpt-4o", {
      inputTokens: 20,
      outputTokens: 0,
    });
    await tracker.flushPendingWebhooks();

    const delivery = tracker.getLastWebhookDelivery();
    expect(delivery?.ok).toBe(false);
    expect(delivery?.statusCode).toBe(500);
    expect(delivery?.error).toContain("500");
    expect(warnSpy).toHaveBeenCalled();

    tracker.shutdown();
    warnSpy.mockRestore();
  });
});

describe("Budgets config validation and graceful load degradation", () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env["OPENCODEX_HOME"];
    home = mkdtempSync(join(tmpdir(), "ocx-budget-config-"));
    process.env["OPENCODEX_HOME"] = home;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env["OPENCODEX_HOME"];
    else process.env["OPENCODEX_HOME"] = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("validateConfigCandidate rejects negative limits, unknown alertActions, non-HTTPS URLs, and private/metadata webhooks", () => {
    const base = getDefaultConfig();

    expect(
      validateConfigCandidate({ ...base, budgets: { tokenDaily: -100 } }).ok,
    ).toBe(false);
    expect(
      validateConfigCandidate({ ...base, budgets: { costDailyEur: 0 } }).ok,
    ).toBe(false);
    expect(
      validateConfigCandidate({ ...base, budgets: { alertActions: ["sms"] } })
        .ok,
    ).toBe(false);
    expect(
      validateConfigCandidate({
        ...base,
        budgets: { webhookUrl: "http://hooks.example.com/budget" },
      }).ok,
    ).toBe(false);
    expect(
      validateConfigCandidate({
        ...base,
        budgets: { webhookUrl: "https://127.0.0.1/hook" },
      }).ok,
    ).toBe(false);
    expect(
      validateConfigCandidate({
        ...base,
        budgets: { webhookUrl: "https://169.254.169.254/latest/meta-data/" },
      }).ok,
    ).toBe(false);
    expect(
      validateConfigCandidate({
        ...base,
        budgets: { webhookUrl: "https://10.0.0.5/internal" },
      }).ok,
    ).toBe(false);

    const valid = validateConfigCandidate({
      ...base,
      budgets: {
        tokenDaily: 50_000,
        tokenWeekly: 250_000,
        costDailyEur: 2.5,
        alertActions: ["log", "posthog", "webhook"],
        webhookUrl: "https://hooks.example.com/budget",
      },
    });
    expect(valid.ok).toBe(true);
  });

  it("loadConfig degrades malformed hand-edited budgets to disabled with a warning while preserving providers", () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const configPath = join(home, "config.json");
    const customConfig = {
      ...getDefaultConfig(),
      providers: {
        ...getDefaultConfig().providers,
        customkeep: {
          adapter: "openai-chat",
          baseUrl: "https://api.example.com/v1",
          defaultModel: "gpt-4o",
        },
      },
      budgets: {
        tokenDaily: -50,
        webhookUrl: "http://127.0.0.1:9999/bad",
      },
    };
    writeFileSync(configPath, JSON.stringify(customConfig, null, 2));

    const loaded = loadConfig();
    expect(loaded.budgets).toBeUndefined();
    expect(loaded.providers.customkeep).toBeDefined();
    expect(warnSpy).toHaveBeenCalled();

    const diagnostics = readConfigDiagnostics();
    expect(diagnostics.source).toBe("file");
    expect(diagnostics.warnings?.some((w) => w.includes("budgets"))).toBe(true);

    warnSpy.mockRestore();
  });
});

describe("Budget management API routes", () => {
  let home: string;
  let previousHome: string | undefined;
  let config: OcxConfig;

  function makeCtx(path: string, init?: RequestInit): ManagementContext {
    const url = new URL(`http://127.0.0.1:10100${path}`);
    return {
      req: new Request(url.toString(), init),
      url,
      config,
      deps: {},
      refreshCodexCatalogBestEffort: async () => {},
      syncClaudeAgentDefsBestEffort: async () => {},
    };
  }

  beforeEach(() => {
    previousHome = process.env["OPENCODEX_HOME"];
    home = mkdtempSync(join(tmpdir(), "ocx-budget-api-"));
    process.env["OPENCODEX_HOME"] = home;
    resetBudgetTracker();
    config = getDefaultConfig();
  });

  afterEach(() => {
    resetBudgetTracker();
    if (previousHome === undefined) delete process.env["OPENCODEX_HOME"];
    else process.env["OPENCODEX_HOME"] = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("GET/PUT /api/budgets updates live config, redacts webhookUrl credentials/query, and rejects invalid input", async () => {
    const secretWebhookUrl = [
      "https://",
      "user:pass",
      "@",
      "hooks.example.com/notify?token=secret123#frag",
    ].join("");
    const putRes = await handleLogsUsageRoutes(
      makeCtx("/api/budgets", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tokenDaily: 50_000,
          costDailyEur: 3.5,
          alertActions: ["log", "webhook"],
          webhookUrl: secretWebhookUrl,
        }),
      }),
    );
    expect(putRes?.status).toBe(200);
    const putJson = (await putRes!.json()) as {
      summary: { limits: { tokenDaily?: number; costDailyEur?: number } };
      config: {
        webhookUrl?: string;
        hasWebhookUrl: boolean;
        webhookUrlRedacted: boolean;
      };
    };
    expect(putJson.summary.limits.tokenDaily).toBe(50_000);
    expect(putJson.summary.limits.costDailyEur).toBe(3.5);
    expect(putJson.config.webhookUrl).toBe("https://hooks.example.com/notify");
    expect(putJson.config.webhookUrl).not.toContain("secret123");
    expect(putJson.config.webhookUrl).not.toContain("pass");
    expect(putJson.config.hasWebhookUrl).toBe(true);
    expect(putJson.config.webhookUrlRedacted).toBe(true);

    // Live tracker updated immediately without restart.
    expect(getBudgetTracker().getUsageSummary().limits.tokenDaily).toBe(50_000);

    // Omitting webhookUrl in a follow-up PUT preserves the stored secret URL.
    const putKeepUrl = await handleLogsUsageRoutes(
      makeCtx("/api/budgets", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tokenDaily: 75_000 }),
      }),
    );
    expect(putKeepUrl?.status).toBe(200);
    expect(config.budgets?.webhookUrl).toBe(secretWebhookUrl);

    // Invalid PUT returns 400.
    const badRes = await handleLogsUsageRoutes(
      makeCtx("/api/budgets", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ webhookUrl: "http://127.0.0.1/bad" }),
      }),
    );
    expect(badRes?.status).toBe(400);

    // GET /api/budgets reflects latest state and redacts webhookUrl.
    const getRes = await handleLogsUsageRoutes(
      makeCtx("/api/budgets", { method: "GET" }),
    );
    expect(getRes?.status).toBe(200);
    const getJson = (await getRes!.json()) as {
      summary: { limits: { tokenDaily?: number } };
      config: { webhookUrl?: string };
      firedAlerts: string[];
    };
    expect(getJson.summary.limits.tokenDaily).toBe(75_000);
    expect(getJson.config.webhookUrl).toBe("https://hooks.example.com/notify");
    expect(Array.isArray(getJson.firedAlerts)).toBe(true);
  });

  it("POST /api/budgets/test-webhook rejects unconfigured or unsafe webhook URLs clearly", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    const noUrlRes = await handleLogsUsageRoutes(
      makeCtx("/api/budgets/test-webhook", { method: "POST" }),
    );
    expect(noUrlRes?.status).toBe(400);
    const noUrlJson = (await noUrlRes!.json()) as {
      ok: boolean;
      error: string;
    };
    expect(noUrlJson.ok).toBe(false);
    expect(noUrlJson.error).toContain("No webhook URL");

    const ssrfRes = await handleLogsUsageRoutes(
      makeCtx("/api/budgets/test-webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          webhookUrl: "https://169.254.169.254/latest/meta-data",
        }),
      }),
    );
    expect(ssrfRes?.status).toBe(400);
    const ssrfJson = (await ssrfRes!.json()) as {
      ok: boolean;
      error: string;
      delivery: { blocked?: boolean };
    };
    expect(ssrfJson.ok).toBe(false);
    expect(ssrfJson.delivery.blocked).toBe(true);

    warnSpy.mockRestore();
  });
});
