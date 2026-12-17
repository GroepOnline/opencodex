import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
} from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getDefaultConfig,
  saveConfig,
  validateConfigCandidate,
} from "../src/config";
import { safeConfigDTO } from "../src/server/auth-cors";
import { configuredAdminToken } from "../src/lib/admin-secrets";
import { startServer } from "../src/server/index";
import { drainAndShutdown } from "../src/server/lifecycle";
import {
  clearRequestLogsForTests,
  getRequestLogEntries,
} from "../src/server/request-log";
import {
  BudgetTracker,
  ensureBudgetUsageObserver,
  resetBudgetTracker,
} from "../src/usage/budgets";
import {
  appendUsageEntry,
  flushUsageLog,
  resetUsageReadCacheForTests,
} from "../src/usage/log";
import { estimateCostEur } from "../src/usage/pricing";
import {
  BudgetWebhookDispatcher,
  signWebhookPayload,
} from "../src/usage/webhook";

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
    resetUsageReadCacheForTests();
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

describe("BudgetTracker usage.jsonl rehydration and live subscription", () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env["OPENCODEX_HOME"];
    home = mkdtempSync(join(tmpdir(), "ocx-budget-rehydrate-"));
    process.env["OPENCODEX_HOME"] = home;
    resetBudgetTracker();
  });

  afterEach(() => {
    resetBudgetTracker();
    resetUsageReadCacheForTests();
    setSystemTime();
    if (previousHome === undefined) delete process.env["OPENCODEX_HOME"];
    else process.env["OPENCODEX_HOME"] = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("rehydrates exact daily and weekly token and EUR cost totals from usage.jsonl after a simulated crash", () => {
    const wednesday = new Date(2025, 0, 8, 14, 0, 0, 0);
    const tuesday = new Date(2025, 0, 7, 10, 0, 0, 0);
    const previousSunday = new Date(2025, 0, 5, 22, 0, 0, 0);
    setSystemTime(wednesday);

    // Previous week row — must be excluded from both daily and weekly totals.
    appendUsageEntry({
      requestId: "req-prev-week",
      timestamp: previousSunday.getTime(),
      provider: "openai",
      model: "gpt-4o",
      status: 200,
      durationMs: 100,
      usageStatus: "reported",
      usage: { inputTokens: 9_000, outputTokens: 1_000 },
    });
    // Earlier this week (Tuesday) — included in weekTokens only.
    appendUsageEntry({
      requestId: "req-tuesday",
      timestamp: tuesday.getTime(),
      provider: "openai",
      model: "gpt-4o",
      status: 200,
      durationMs: 100,
      usageStatus: "reported",
      usage: { inputTokens: 1_000, outputTokens: 500 },
    });
    // Today (Wednesday) — included in todayTokens, todayCostEur, and weekTokens.
    appendUsageEntry({
      requestId: "req-today-1",
      timestamp: wednesday.getTime() - 60_000,
      provider: "openai",
      model: "gpt-4o",
      status: 200,
      durationMs: 120,
      usageStatus: "reported",
      usage: { inputTokens: 2_000, outputTokens: 1_000 },
    });
    appendUsageEntry({
      requestId: "req-today-2",
      timestamp: wednesday.getTime() - 10_000,
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      status: 200,
      durationMs: 150,
      usageStatus: "reported",
      usage: { inputTokens: 500, outputTokens: 500 },
    });
    flushUsageLog();

    // Simulate process restart after crash: fresh BudgetTracker with no budget-state.json.
    expect(existsSync(join(home, "budget-state.json"))).toBe(false);
    const tracker = new BudgetTracker({
      tokenDaily: 10_000,
      tokenWeekly: 50_000,
      costDailyEur: 5,
    });

    const summary = tracker.getUsageSummary();
    const expectedTodayCost =
      estimateCostEur("openai", "gpt-4o", 2_000, 1_000) +
      estimateCostEur("anthropic", "claude-sonnet-4-5", 500, 500);

    expect(summary.todayTokens).toBe(4_000);
    expect(summary.weekTokens).toBe(5_500);
    expect(summary.todayCostEur).toBeCloseTo(expectedTodayCost, 8);
    expect(existsSync(join(home, "budget-state.json"))).toBe(false);
    tracker.shutdown();
  });

  it("updates counters automatically when subscribed to usage.jsonl appends", () => {
    const wednesday = new Date(2025, 0, 8, 15, 0, 0, 0);
    setSystemTime(wednesday);

    const tracker = ensureBudgetUsageObserver({ tokenDaily: 1_000 });
    expect(tracker.getUsageSummary().todayTokens).toBe(0);

    appendUsageEntry({
      requestId: "req-live-1",
      timestamp: wednesday.getTime(),
      provider: "openai",
      model: "gpt-4o",
      status: 200,
      durationMs: 90,
      usageStatus: "reported",
      usage: { inputTokens: 300, outputTokens: 200 },
    });
    flushUsageLog();

    const summary = tracker.getUsageSummary();
    expect(summary.todayTokens).toBe(500);
    expect(summary.weekTokens).toBe(500);
    expect(summary.todayCostEur).toBeCloseTo(
      estimateCostEur("openai", "gpt-4o", 300, 200),
      8,
    );
  });
});

describe("BudgetWebhookDispatcher security, signing, retries, and shutdown", () => {
  const samplePayload = {
    event: "budget.exceeded" as const,
    timestamp: "2025-01-08T12:00:00.000Z",
    alert: {
      type: "cost-daily" as const,
      threshold: 10,
      actual: 12.5,
      message: "Daily cost budget reached: €12.50 / €10.00",
    },
  };

  it("rejects non-HTTPS and private/SSRF destinations via resolvePublicAddresses", async () => {
    let fetchCalled = false;
    const dispatcher = new BudgetWebhookDispatcher({
      fetchFn: (async () => {
        fetchCalled = true;
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch,
    });

    const httpResult = await dispatcher.dispatch(samplePayload, {
      webhookUrl: "http://hooks.example.com/budget",
    });
    expect(httpResult.status).toBe("rejected");
    expect(httpResult.attempts).toBe(0);
    expect(httpResult.error).toContain("https://");

    const loopbackResult = await dispatcher.dispatch(samplePayload, {
      webhookUrl: "https://127.0.0.1/budget",
    });
    expect(loopbackResult.status).toBe("rejected");
    expect(loopbackResult.attempts).toBe(0);

    const metadataResult = await dispatcher.dispatch(samplePayload, {
      webhookUrl: "https://169.254.169.254/latest/meta-data",
    });
    expect(metadataResult.status).toBe("rejected");
    expect(metadataResult.attempts).toBe(0);

    expect(fetchCalled).toBe(false);
    expect(dispatcher.getDeliveries()).toHaveLength(3);
    dispatcher.shutdown();
  });

  it("attaches valid HMAC-SHA256 signatures and retries transient 5xx failures up to 3 times", async () => {
    const receivedHeaders: Array<Record<string, string>> = [];
    const receivedBodies: string[] = [];
    let attemptCount = 0;

    const dispatcher = new BudgetWebhookDispatcher({
      backoffBaseMs: 1,
      maxBackoffMs: 5,
      resolveAddresses: async () => ({
        hostname: "hooks.example.com",
        addresses: [{ address: "93.184.216.34", family: 4 }],
        privateNetwork: false,
      }),
      fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
        attemptCount += 1;
        receivedHeaders.push((init?.headers ?? {}) as Record<string, string>);
        receivedBodies.push(String(init?.body ?? ""));
        if (attemptCount < 3) {
          return new Response("upstream error", { status: 503 });
        }
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch,
    });

    const secret = "example-hmac-signing-value";
    const result = await dispatcher.dispatch(samplePayload, {
      webhookUrl: "https://hooks.example.com/budget",
      webhookSecret: secret,
    });

    expect(result.status).toBe("delivered");
    expect(result.httpStatus).toBe(200);
    expect(result.attempts).toBe(3);
    expect(result.isSigned).toBe(true);

    const expectedSig = `sha256=${createHmac("sha256", secret)
      .update(receivedBodies[0]!, "utf8")
      .digest("hex")}`;
    expect(receivedHeaders[0]?.["X-OpenCodex-Signature-256"]).toBe(expectedSig);
    expect(signWebhookPayload(receivedBodies[0]!, secret)).toBe(expectedSig);
    dispatcher.shutdown();
  });

  it("stops after 3 retries (4 total attempts) on persistent 5xx and aborts cleanly on shutdown", async () => {
    let attempts = 0;
    const dispatcher = new BudgetWebhookDispatcher({
      backoffBaseMs: 1,
      maxBackoffMs: 5,
      resolveAddresses: async () => ({
        hostname: "hooks.example.com",
        addresses: [{ address: "93.184.216.34", family: 4 }],
        privateNetwork: false,
      }),
      fetchFn: (async () => {
        attempts += 1;
        return new Response("fail", { status: 502 });
      }) as unknown as typeof fetch,
    });

    const failed = await dispatcher.dispatch(samplePayload, {
      webhookUrl: "https://hooks.example.com/budget",
    });
    expect(failed.status).toBe("failed");
    expect(failed.httpStatus).toBe(502);
    expect(failed.attempts).toBe(4);
    expect(attempts).toBe(4);

    // Shutdown cleanly aborts in-flight backoff timer without hanging.
    const slowDispatcher = new BudgetWebhookDispatcher({
      backoffBaseMs: 60_000,
      maxBackoffMs: 60_000,
      resolveAddresses: async () => ({
        hostname: "hooks.example.com",
        addresses: [{ address: "93.184.216.34", family: 4 }],
        privateNetwork: false,
      }),
      fetchFn: (async () =>
        new Response("fail", { status: 503 })) as unknown as typeof fetch,
    });
    const pendingPromise = slowDispatcher.dispatch(samplePayload, {
      webhookUrl: "https://hooks.example.com/budget",
    });
    await Bun.sleep(10);
    slowDispatcher.shutdown();
    const aborted = await pendingPromise;
    expect(aborted.status).toBe("failed");
    expect(slowDispatcher.getPendingCount()).toBe(0);
  });
});

describe("Budget config validation, secret redaction, management API, and HTTP 429 enforcement", () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env["OPENCODEX_HOME"];
    home = mkdtempSync(join(tmpdir(), "ocx-budget-server-"));
    process.env["OPENCODEX_HOME"] = home;
    resetBudgetTracker();
  });

  afterEach(() => {
    resetBudgetTracker();
    resetUsageReadCacheForTests();
    if (previousHome === undefined) delete process.env["OPENCODEX_HOME"];
    else process.env["OPENCODEX_HOME"] = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("validates budgets in validateConfigCandidate and redacts webhookSecret in safeConfigDTO", () => {
    const base = getDefaultConfig();

    const valid = validateConfigCandidate({
      ...base,
      budgets: {
        tokenDaily: 50_000,
        tokenWeekly: 250_000,
        costDailyEur: 12.5,
        alertActions: ["log", "webhook"],
        webhookUrl: "https://hooks.example.com/budget",
        webhookSecret: "example-hmac-secret-value",
        enforcementMode: "block",
      },
    });
    expect(valid.ok).toBe(true);

    const badUrl = validateConfigCandidate({
      ...base,
      budgets: { webhookUrl: "http://insecure.example.com/hook" },
    });
    expect(badUrl.ok).toBe(false);

    const badLimit = validateConfigCandidate({
      ...base,
      budgets: { tokenDaily: -10 },
    });
    expect(badLimit.ok).toBe(false);

    const badMode = validateConfigCandidate({
      ...base,
      budgets: { enforcementMode: "throttle" },
    });
    expect(badMode.ok).toBe(false);

    const dto = safeConfigDTO({
      ...base,
      budgets: {
        tokenDaily: 50_000,
        webhookUrl: "https://hooks.example.com/budget",
        webhookSecret: "example-never-echo-secret",
        enforcementMode: "alert",
      },
    }) as { budgets?: Record<string, unknown> };

    expect(dto.budgets?.hasWebhookSecret).toBe(true);
    expect(dto.budgets?.webhookSecret).toBeUndefined();
    expect(JSON.stringify(dto)).not.toContain("example-never-echo-secret");
  });

  it("enforces HTTP 429 on inference routes in block mode while keeping management endpoints reachable", async () => {
    const cfg = getDefaultConfig();
    cfg.budgets = {
      tokenDaily: 1_000,
      costDailyEur: 5,
      alertActions: ["log"],
      webhookUrl: "https://127.0.0.1/blocked-ssrf",
      webhookSecret: "example-hidden-webhook-secret",
      enforcementMode: "block",
    };
    saveConfig(cfg);

    // Seed usage.jsonl past the daily token limit before server startup.
    appendUsageEntry({
      requestId: "req-exceed",
      timestamp: Date.now(),
      provider: "openai",
      model: "gpt-4o",
      status: 200,
      durationMs: 100,
      usageStatus: "reported",
      usage: { inputTokens: 800, outputTokens: 400 },
    });
    flushUsageLog();

    const server = await startServer(0);
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const adminToken = configuredAdminToken();
    const mgmtHeaders = (extra?: Record<string, string>) => ({
      ...(adminToken ? { "x-opencodex-api-key": adminToken } : {}),
      ...extra,
    });

    try {
      // Inference endpoints return structured JSON HTTP 429 with Retry-After.
      const respRes = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o", input: "hello" }),
      });
      expect(respRes.status).toBe(429);
      expect(Number(respRes.headers.get("Retry-After"))).toBeGreaterThan(0);
      const respJson = (await respRes.json()) as {
        error?: { code?: string; budget_type?: string };
      };
      expect(respJson.error?.code).toBe("budget_exceeded");
      expect(respJson.error?.budget_type).toBe("token-daily");

      const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gpt-4o",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(chatRes.status).toBe(429);

      const msgRes = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-5",
          max_tokens: 16,
          messages: [],
        }),
      });
      expect(msgRes.status).toBe(429);

      // Management endpoints remain reachable and never leak webhookSecret.
      const budgetGet = await fetch(`${baseUrl}/api/budgets`, {
        headers: mgmtHeaders(),
      });
      expect(budgetGet.status).toBe(200);
      const budgetBody = await budgetGet.text();
      expect(budgetBody).not.toContain("example-hidden-webhook-secret");
      const budgetJson = JSON.parse(budgetBody) as {
        todayTokens: number;
        enforcementMode: string;
        exceeded: string[];
        config: { hasWebhookSecret: boolean };
      };
      expect(budgetJson.todayTokens).toBe(1_200);
      expect(budgetJson.enforcementMode).toBe("block");
      expect(budgetJson.exceeded).toContain("token-daily");
      expect(budgetJson.config.hasWebhookSecret).toBe(true);

      // Test webhook rejects SSRF target and records delivery outcome in /api/budgets/deliveries.
      const testHookRes = await fetch(`${baseUrl}/api/budgets/test-webhook`, {
        method: "POST",
        headers: mgmtHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({}),
      });
      expect(testHookRes.status).toBe(400);
      const testHookJson = (await testHookRes.json()) as {
        ok: boolean;
        delivery: { status: string; isSigned: boolean };
      };
      expect(testHookJson.ok).toBe(false);
      expect(testHookJson.delivery.status).toBe("rejected");
      expect(testHookJson.delivery.isSigned).toBe(true);

      const unsignedTestHookRes = await fetch(
        `${baseUrl}/api/budgets/test-webhook`,
        {
          method: "POST",
          headers: mgmtHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ clearWebhookSecret: true }),
        },
      );
      expect(unsignedTestHookRes.status).toBe(400);
      const unsignedTestHookJson = (await unsignedTestHookRes.json()) as {
        delivery: { status: string; isSigned: boolean };
      };
      expect(unsignedTestHookJson.delivery.status).toBe("rejected");
      expect(unsignedTestHookJson.delivery.isSigned).toBe(false);

      const deliveriesRes = await fetch(`${baseUrl}/api/budgets/deliveries`, {
        headers: mgmtHeaders(),
      });
      expect(deliveriesRes.status).toBe(200);
      const deliveriesJson = (await deliveriesRes.json()) as {
        deliveries: Array<{ status: string; eventType: string }>;
      };
      expect(deliveriesJson.deliveries.length).toBeGreaterThanOrEqual(1);
      expect(deliveriesJson.deliveries[0]?.eventType).toBe("test");
      expect(deliveriesJson.deliveries[0]?.status).toBe("rejected");

      // PUT /api/budgets switches back to alert mode while preserving webhookSecret when omitted.
      const putRes = await fetch(`${baseUrl}/api/budgets`, {
        method: "PUT",
        headers: mgmtHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          tokenDaily: 1_000,
          enforcementMode: "alert",
          alertActions: ["log"],
        }),
      });
      expect(putRes.status).toBe(200);
      const putText = await putRes.text();
      expect(putText).not.toContain("example-hidden-webhook-secret");
      const putJson = JSON.parse(putText) as {
        enforcementMode: string;
        config: { hasWebhookSecret: boolean };
      };
      expect(putJson.enforcementMode).toBe("alert");
      expect(putJson.config.hasWebhookSecret).toBe(true);
    } finally {
      await drainAndShutdown(server, 1_000);
    }
  });

  it("enforces HTTP 429 on non-chat billable routes and live sideband upgrades in block mode", async () => {
    const cfg = getDefaultConfig();
    cfg.budgets = {
      tokenDaily: 1_000,
      alertActions: ["log"],
      enforcementMode: "block",
    };
    saveConfig(cfg);

    appendUsageEntry({
      requestId: "req-exceed-nonchat",
      timestamp: Date.now(),
      provider: "openai",
      model: "gpt-4o",
      status: 200,
      durationMs: 100,
      usageStatus: "reported",
      usage: { inputTokens: 800, outputTokens: 400 },
    });
    flushUsageLog();

    const server = await startServer(0);
    const baseUrl = `http://127.0.0.1:${server.port}`;

    try {
      const assertBudgetBlocked = async (res: Response) => {
        expect(res.status).toBe(429);
        expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
        const body = (await res.json()) as {
          error?: {
            type?: string;
            code?: string;
            budget_type?: string;
            threshold?: number;
            actual?: number;
          };
        };
        expect(body.error?.type).toBe("rate_limit_error");
        expect(body.error?.code).toBe("budget_exceeded");
        expect(body.error?.budget_type).toBe("token-daily");
        expect(body.error?.threshold).toBe(1_000);
        expect(body.error?.actual).toBe(1_200);
      };

      await assertBudgetBlocked(
        await fetch(`${baseUrl}/v1/images/generations`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "a cat" }),
        }),
      );

      await assertBudgetBlocked(
        await fetch(`${baseUrl}/v1/images/edits`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "edit cat" }),
        }),
      );

      await assertBudgetBlocked(
        await fetch(`${baseUrl}/v1/alpha/search`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: "opencodex" }),
        }),
      );

      await assertBudgetBlocked(
        await fetch(`${baseUrl}/v1/live`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sdp: "v=0" }),
        }),
      );

      await assertBudgetBlocked(
        await fetch(`${baseUrl}/v1/realtime/calls`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sdp: "v=0" }),
        }),
      );

      await assertBudgetBlocked(
        await fetch(`${baseUrl}/v1/live/rtc_budget_upgrade`, {
          method: "GET",
          headers: {
            Upgrade: "websocket",
            Connection: "Upgrade",
          },
        }),
      );

      await assertBudgetBlocked(
        await fetch(`${baseUrl}/v1/realtime?call_id=rtc_budget_upgrade`, {
          method: "GET",
          headers: {
            Upgrade: "websocket",
            Connection: "Upgrade",
          },
        }),
      );

      // Non-billable health and model discovery routes stay reachable.
      const healthz = await fetch(`${baseUrl}/healthz`);
      expect(healthz.status).toBe(200);
      const models = await fetch(`${baseUrl}/v1/models`);
      expect(models.status).toBe(200);
    } finally {
      await drainAndShutdown(server, 1_000);
    }
  });

  it("does not consume request-rate budget when budget enforcement rejects data-plane routes", async () => {
    const cfg = getDefaultConfig();
    cfg.rateLimit = {
      enabled: true,
      loopbackBypass: false,
      surfaces: {
        images: { requestsPerMinute: 1, burst: 1 },
        "responses-http": { requestsPerMinute: 1, burst: 1 },
      },
    };
    cfg.budgets = {
      tokenDaily: 1_000,
      alertActions: ["log"],
      enforcementMode: "block",
    };
    saveConfig(cfg);

    appendUsageEntry({
      requestId: "req-exceed-rate-order",
      timestamp: Date.now(),
      provider: "openai",
      model: "gpt-4o",
      status: 200,
      durationMs: 100,
      usageStatus: "reported",
      usage: { inputTokens: 800, outputTokens: 400 },
    });
    flushUsageLog();

    const server = await startServer(0);
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const adminToken = configuredAdminToken();
    const postImage = () =>
      fetch(`${baseUrl}/v1/images/generations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "a cat" }),
      });
    const postResponse = () =>
      fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

    try {
      for (const postDataPlaneRequest of [postImage, postResponse]) {
        const blocked = await postDataPlaneRequest();
        expect(blocked.status).toBe(429);
        expect(blocked.headers.get("Access-Control-Allow-Origin")).toBeTruthy();
        const blockedBody = (await blocked.json()) as {
          error?: { code?: string; budget_type?: string };
        };
        expect(blockedBody.error?.code).toBe("budget_exceeded");
        expect(blockedBody.error?.budget_type).toBe("token-daily");
      }

      const alertPut = await fetch(`${baseUrl}/api/budgets`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(adminToken ? { "x-opencodex-api-key": adminToken } : {}),
        },
        body: JSON.stringify({
          tokenDaily: 1_000,
          enforcementMode: "alert",
          alertActions: ["log"],
        }),
      });
      expect(alertPut.status).toBe(200);

      for (const postDataPlaneRequest of [postImage, postResponse]) {
        const admitted = await postDataPlaneRequest();
        expect(admitted.status).not.toBe(429);
      }
    } finally {
      await drainAndShutdown(server, 1_000);
    }
  });

  it("enforces budget caps per turn on open /v1/responses WebSockets and recovers in alert mode", async () => {
    clearRequestLogsForTests();
    let upstreamHits = 0;
    const upstream = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/v1/responses") {
          upstreamHits += 1;
          const sse = [
            'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_ok","status":"in_progress"}}\n\n',
            'event: response.completed\ndata: {"type":"response.completed","sequence_number":1,"response":{"id":"resp_ok","status":"completed","output":[]}}\n\n',
          ].join("");
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const cfg = getDefaultConfig();
    cfg.websockets = true;
    cfg.defaultProvider = "openai-budget-test";
    cfg.providers = {
      "openai-budget-test": {
        adapter: "openai-responses",
        baseUrl: `${upstream.url.origin}/v1`,
        apiKey: "sk-test-budget",
        allowPrivateNetwork: true,
        models: ["gpt-4o"],
      },
    };
    cfg.budgets = {
      tokenDaily: 1_000,
      alertActions: ["log"],
      enforcementMode: "alert",
    };
    saveConfig(cfg);

    appendUsageEntry({
      requestId: "req-exceed-ws",
      timestamp: Date.now(),
      provider: "openai",
      model: "gpt-4o",
      status: 200,
      durationMs: 100,
      usageStatus: "reported",
      usage: { inputTokens: 800, outputTokens: 400 },
    });
    flushUsageLog();

    const server = await startServer(0);
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const adminToken = configuredAdminToken();
    const mgmtHeaders = (extra?: Record<string, string>) => ({
      ...(adminToken ? { "x-opencodex-api-key": adminToken } : {}),
      ...extra,
    });

    let ws: WebSocket | undefined;
    try {
      const wsUrl = new URL("/v1/responses", server.url);
      wsUrl.protocol = "ws:";
      ws = new WebSocket(wsUrl.toString());

      const received: Record<string, unknown>[] = [];
      const waiters: (() => void)[] = [];
      const notify = () => {
        while (waiters.length > 0) waiters.shift()?.();
      };
      const nextFrame = async (): Promise<Record<string, unknown>> => {
        if (received.length > 0) return received.shift()!;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("timed out waiting for WS frame")),
            5_000,
          );
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
        return received.shift()!;
      };

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("timed out opening /v1/responses WS")),
          5_000,
        );
        ws!.addEventListener("open", () => {
          clearTimeout(timer);
          resolve();
        });
        ws!.addEventListener("message", (event) => {
          received.push(
            JSON.parse(String(event.data)) as Record<string, unknown>,
          );
          notify();
        });
        ws!.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("WS open error"));
        });
      });

      // Switch to block mode while the WebSocket stays open.
      const blockPut = await fetch(`${baseUrl}/api/budgets`, {
        method: "PUT",
        headers: mgmtHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          tokenDaily: 1_000,
          enforcementMode: "block",
          alertActions: ["log"],
        }),
      });
      expect(blockPut.status).toBe(200);

      // Warmup frames (generate: false) stay non-billable even in block mode.
      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "gpt-4o",
          generate: false,
        }),
      );
      const warmupCreated = await nextFrame();
      const warmupCompleted = await nextFrame();
      expect(warmupCreated.type).toBe("response.created");
      expect(warmupCompleted.type).toBe("response.completed");
      expect(upstreamHits).toBe(0);

      // Billable response.create turn is rejected with structured 429 error frame while socket stays open.
      clearRequestLogsForTests();
      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "gpt-4o",
          input: "hello",
        }),
      );
      const errFrame = (await nextFrame()) as {
        type?: string;
        status?: number;
        error?: {
          type?: string;
          code?: string;
          budget_type?: string;
          threshold?: number;
          actual?: number;
        };
        headers?: Record<string, string>;
      };
      expect(errFrame.type).toBe("error");
      expect(errFrame.status).toBe(429);
      expect(errFrame.error?.type).toBe("rate_limit_error");
      expect(errFrame.error?.code).toBe("budget_exceeded");
      expect(errFrame.error?.budget_type).toBe("token-daily");
      expect(errFrame.error?.threshold).toBe(1_000);
      expect(errFrame.error?.actual).toBe(1_200);
      expect(Number(errFrame.headers?.["retry-after"])).toBeGreaterThan(0);
      expect(upstreamHits).toBe(0);
      expect(ws.readyState).toBe(WebSocket.OPEN);

      const blockedLog = getRequestLogEntries().at(-1);
      expect(blockedLog?.status).toBe(429);
      expect(blockedLog?.model).toBe("gpt-4o");

      // Switch back to alert mode and verify the same open socket recovers.
      const alertPut = await fetch(`${baseUrl}/api/budgets`, {
        method: "PUT",
        headers: mgmtHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          tokenDaily: 1_000,
          enforcementMode: "alert",
          alertActions: ["log"],
        }),
      });
      expect(alertPut.status).toBe(200);

      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "openai-budget-test/gpt-4o",
          input: "recovered",
        }),
      );
      const created = await nextFrame();
      expect(created).toMatchObject({ type: "response.created" });
      const completed = await nextFrame();
      expect(completed.type).toBe("response.completed");
      expect(upstreamHits).toBe(1);
    } finally {
      ws?.close();
      await drainAndShutdown(server, 1_000);
      await upstream.stop(true);
    }
  });

  it("does not cancel an in-flight WebSocket turn when budget rejects its replacement", async () => {
    let upstreamHits = 0;
    let releaseFirstResponse: (() => void) | undefined;
    const upstream = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/v1/responses") {
          upstreamHits += 1;
          const stream = new ReadableStream<string>({
            start(controller) {
              controller.enqueue(
                'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_first","status":"in_progress"}}\n\n',
              );
              releaseFirstResponse = () => {
                controller.enqueue(
                  'event: response.completed\ndata: {"type":"response.completed","sequence_number":1,"response":{"id":"resp_first","status":"completed","output":[]}}\n\n',
                );
                controller.close();
              };
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const cfg = getDefaultConfig();
    cfg.websockets = true;
    cfg.defaultProvider = "openai-budget-test";
    cfg.providers = {
      "openai-budget-test": {
        adapter: "openai-responses",
        baseUrl: `${upstream.url.origin}/v1`,
        apiKey: "sk-test-budget",
        allowPrivateNetwork: true,
        models: ["gpt-4o"],
      },
    };
    cfg.budgets = {
      tokenDaily: 1_000,
      alertActions: ["log"],
      enforcementMode: "alert",
    };
    saveConfig(cfg);

    appendUsageEntry({
      requestId: "req-exceed-ws-replacement",
      timestamp: Date.now(),
      provider: "openai",
      model: "gpt-4o",
      status: 200,
      durationMs: 100,
      usageStatus: "reported",
      usage: { inputTokens: 800, outputTokens: 400 },
    });
    flushUsageLog();

    const server = await startServer(0);
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const adminToken = configuredAdminToken();
    const mgmtHeaders = (extra?: Record<string, string>) => ({
      ...(adminToken ? { "x-opencodex-api-key": adminToken } : {}),
      ...extra,
    });

    let ws: WebSocket | undefined;
    try {
      const wsUrl = new URL("/v1/responses", server.url);
      wsUrl.protocol = "ws:";
      ws = new WebSocket(wsUrl.toString());

      const received: Record<string, unknown>[] = [];
      const waiters: (() => void)[] = [];
      const notify = () => {
        while (waiters.length > 0) waiters.shift()?.();
      };
      const nextFrame = async (): Promise<Record<string, unknown>> => {
        if (received.length > 0) return received.shift()!;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("timed out waiting for WS frame")),
            5_000,
          );
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
        return received.shift()!;
      };
      const nextFrameMatching = async (
        predicate: (frame: Record<string, unknown>) => boolean,
      ): Promise<Record<string, unknown>> => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const frame = await nextFrame();
          if (predicate(frame)) return frame;
        }
        throw new Error("timed out waiting for matching WS frame");
      };

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("timed out opening /v1/responses WS")),
          5_000,
        );
        ws!.addEventListener("open", () => {
          clearTimeout(timer);
          resolve();
        });
        ws!.addEventListener("message", (event) => {
          received.push(
            JSON.parse(String(event.data)) as Record<string, unknown>,
          );
          notify();
        });
        ws!.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("WS open error"));
        });
      });

      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "openai-budget-test/gpt-4o",
          input: "first",
        }),
      );
      const firstCreated = await nextFrameMatching(
        (frame) => frame.type === "response.created",
      );
      expect(firstCreated.type).toBe("response.created");
      expect(upstreamHits).toBe(1);

      const blockPut = await fetch(`${baseUrl}/api/budgets`, {
        method: "PUT",
        headers: mgmtHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          tokenDaily: 1_000,
          enforcementMode: "block",
          alertActions: ["log"],
        }),
      });
      expect(blockPut.status).toBe(200);

      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "gpt-4o",
          input: "budget-rejected replacement",
        }),
      );
      const budgetError = (await nextFrameMatching((frame) => {
        const error = frame.error as { code?: string } | undefined;
        return frame.type === "error" && error?.code === "budget_exceeded";
      })) as { status?: number };
      expect(budgetError.status).toBe(429);

      let releaseError: unknown;
      try {
        releaseFirstResponse?.();
      } catch (error) {
        releaseError = error;
      }
      expect(releaseError).toBeUndefined();
      const firstCompleted = await nextFrameMatching(
        (frame) => frame.type === "response.completed",
      );
      expect(firstCompleted.type).toBe("response.completed");
      expect(upstreamHits).toBe(1);
    } finally {
      ws?.close();
      await drainAndShutdown(server, 1_000);
      await upstream.stop(true);
    }
  });

  it("closes active live sideband WebSockets with 1008 budget_exceeded and recovers in alert mode", async () => {
    const upstreamMessages: string[] = [];
    const upstream = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          if (srv.upgrade(req, { data: {} })) {
            return undefined as unknown as Response;
          }
          return new Response("upgrade failed", { status: 500 });
        }
        return new Response("Not found", { status: 404 });
      },
      websocket: {
        message(ws, message) {
          const text =
            typeof message === "string" ? message : message.toString();
          upstreamMessages.push(text);
          ws.send(`echo:${text}`);
        },
      },
    });

    const cfg = getDefaultConfig();
    cfg.defaultProvider = "openai-apikey";
    cfg.providers = {
      "openai-apikey": {
        adapter: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test-live-budget",
      },
    };
    cfg.budgets = {
      tokenDaily: 1_000,
      alertActions: ["log"],
      enforcementMode: "alert",
    };
    saveConfig(cfg);

    appendUsageEntry({
      requestId: "req-exceed-sideband",
      timestamp: Date.now(),
      provider: "openai",
      model: "gpt-4o",
      status: 200,
      durationMs: 100,
      usageStatus: "reported",
      usage: { inputTokens: 800, outputTokens: 400 },
    });
    flushUsageLog();

    const RealWebSocket = globalThis.WebSocket;
    const upstreamPort = upstream.port;
    globalThis.WebSocket = class extends RealWebSocket {
      constructor(
        url: string | URL,
        protocols?: string | string[] | Record<string, unknown>,
      ) {
        const parsed = new URL(String(url));
        const target =
          parsed.hostname === "api.openai.com" &&
          parsed.pathname.startsWith("/v1/live/")
            ? `ws://127.0.0.1:${upstreamPort}${parsed.pathname}${parsed.search}`
            : String(url);
        super(target, protocols as string[]);
      }
    } as typeof WebSocket;

    const server = await startServer(0);
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const adminToken = configuredAdminToken();
    const mgmtHeaders = (extra?: Record<string, string>) => ({
      ...(adminToken ? { "x-opencodex-api-key": adminToken } : {}),
      ...extra,
    });

    try {
      const wsUrl = new URL("/v1/live/rtc_budget_active", server.url);
      wsUrl.protocol = "ws:";
      const client = new RealWebSocket(wsUrl.toString());

      // In alert mode, active sideband relay forwards frames normally.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("sideband echo timeout")),
          5_000,
        );
        client.addEventListener("open", () => {
          client.send("ping-allowed");
        });
        const onMsg = (event: MessageEvent) => {
          if (String(event.data) === "echo:ping-allowed") {
            clearTimeout(timer);
            client.removeEventListener("message", onMsg);
            resolve();
          }
        };
        client.addEventListener("message", onMsg);
        client.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("sideband client error"));
        });
      });

      // Switch to block mode while the sideband socket is open.
      const blockPut = await fetch(`${baseUrl}/api/budgets`, {
        method: "PUT",
        headers: mgmtHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          tokenDaily: 1_000,
          enforcementMode: "block",
          alertActions: ["log"],
        }),
      });
      expect(blockPut.status).toBe(200);

      // Sending a frame in block mode closes the socket with 1008 budget_exceeded without forwarding.
      const closeEvent = await new Promise<{ code: number; reason: string }>(
        (resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("sideband close timeout")),
            5_000,
          );
          client.addEventListener("close", (event) => {
            clearTimeout(timer);
            resolve({ code: event.code, reason: event.reason });
          });
          client.send("ping-blocked");
        },
      );
      expect(closeEvent.code).toBe(1008);
      expect(closeEvent.reason).toBe("budget_exceeded");
      expect(upstreamMessages).toEqual(["ping-allowed"]);

      // Switching back to alert mode allows new sideband connections again.
      const alertPut = await fetch(`${baseUrl}/api/budgets`, {
        method: "PUT",
        headers: mgmtHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          tokenDaily: 1_000,
          enforcementMode: "alert",
          alertActions: ["log"],
        }),
      });
      expect(alertPut.status).toBe(200);

      const recoveredUrl = new URL("/v1/live/rtc_budget_recovered", server.url);
      recoveredUrl.protocol = "ws:";
      const recoveredClient = new RealWebSocket(recoveredUrl.toString());
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("sideband recovery timeout")),
            5_000,
          );
          recoveredClient.addEventListener("open", () => {
            recoveredClient.send("ping-recovered");
          });
          recoveredClient.addEventListener("message", (event) => {
            if (String(event.data) === "echo:ping-recovered") {
              clearTimeout(timer);
              resolve();
            }
          });
          recoveredClient.addEventListener("error", () => {
            clearTimeout(timer);
            reject(new Error("sideband recovery error"));
          });
        });
      } finally {
        recoveredClient.close();
      }
    } finally {
      globalThis.WebSocket = RealWebSocket;
      await drainAndShutdown(server, 1_000);
      await upstream.stop(true);
    }
  });
});
