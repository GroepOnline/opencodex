import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n";
import Usage from "../src/pages/Usage";

let win: Window;
let prevFetch: typeof fetch;
let prevWindow: unknown;
let prevDocument: unknown;
let prevNavigator: unknown;
let prevLocalStorage: unknown;
let prevActEnv: unknown;

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

beforeEach(() => {
  prevFetch = globalThis.fetch;
  prevWindow = globalThis.window;
  prevDocument = globalThis.document;
  prevNavigator = globalThis.navigator;
  prevLocalStorage = globalThis.localStorage;
  prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;

  win = new Window({ url: "http://localhost:10100/" });
  (globalThis as unknown as { window: Window }).window = win;
  (globalThis as unknown as { document: Document }).document =
    win.document as unknown as Document;
  (globalThis as unknown as { navigator: unknown }).navigator = {
    language: "en-US",
    userAgent: "happy-dom",
  };
  (globalThis as unknown as { localStorage: Storage }).localStorage =
    win.localStorage;
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  globalThis.fetch = prevFetch;
  (globalThis as unknown as { window: unknown }).window = prevWindow;
  (globalThis as unknown as { document: unknown }).document = prevDocument;
  (globalThis as unknown as { navigator: unknown }).navigator = prevNavigator;
  (globalThis as unknown as { localStorage: unknown }).localStorage =
    prevLocalStorage;
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }
  ).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  win.close();
});

test("Usage renders budget utilization, saves updated limits, and tests webhook delivery", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);

  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  let budgetPayload = {
    summary: {
      todayTokens: 12000,
      weekTokens: 45000,
      todayCostEur: 1.25,
      limits: {
        tokenDaily: 50000,
        tokenWeekly: 200000,
        costDailyEur: 5,
      },
    },
    config: {
      tokenDaily: 50000,
      tokenWeekly: 200000,
      costDailyEur: 5,
      alertActions: ["log", "webhook"],
      webhookUrl: "https://hooks.example.com/budget",
      hasWebhookUrl: true,
      webhookUrlRedacted: false,
    },
    firedAlerts: [],
    lastWebhookDelivery: null as null | {
      ok: boolean;
      timestamp: number;
      statusCode?: number;
      url: string;
    },
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const parsedBody =
      typeof init?.body === "string" && init.body
        ? JSON.parse(init.body)
        : undefined;
    calls.push({ method, url, body: parsedBody });

    if (url.includes("/api/usage")) {
      return Response.json({
        range: "30d",
        surface: "all",
        since: null,
        generatedAt: Date.now(),
        summary: {
          requests: 0,
          measuredRequests: 0,
          reportedRequests: 0,
          unreportedRequests: 0,
          unsupportedRequests: 0,
          estimatedRequests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: 0,
          coverageRatio: 1,
        },
        days: [],
        models: [],
        providers: [],
      });
    }

    if (url.endsWith("/api/budgets") && method === "GET") {
      return Response.json(budgetPayload);
    }

    if (url.endsWith("/api/budgets") && method === "PUT") {
      budgetPayload = {
        ...budgetPayload,
        summary: {
          ...budgetPayload.summary,
          limits: {
            ...budgetPayload.summary.limits,
            ...(parsedBody as Record<string, number>),
          },
        },
        config: {
          ...budgetPayload.config,
          ...(parsedBody as Record<string, unknown>),
        },
      };
      return Response.json(budgetPayload);
    }

    if (url.endsWith("/api/budgets/test-webhook") && method === "POST") {
      const delivery = {
        ok: true,
        timestamp: Date.now(),
        statusCode: 200,
        url: "https://hooks.example.com/budget",
      };
      budgetPayload = { ...budgetPayload, lastWebhookDelivery: delivery };
      return Response.json({ ok: true, delivery });
    }

    return new Response(null, { status: 404 });
  }) as typeof fetch;

  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(
      <LanguageProvider>
        <Usage apiBase="http://test" />
      </LanguageProvider>,
    );
  });
  await settle();

  expect(container.textContent).toContain("Budgets & alerts");
  expect(container.textContent).toContain("Daily tokens");
  expect(container.textContent).toContain("Weekly tokens");
  expect(container.textContent).toContain("Daily cost (EUR)");
  expect(container.textContent).toContain("Under budget");

  const form = container.querySelector("form");
  expect(form).toBeTruthy();

  await act(async () => {
    form!.dispatchEvent(
      new win.Event("submit", { bubbles: true, cancelable: true }),
    );
  });
  await settle();

  expect(
    calls.some((c) => c.method === "PUT" && c.url.endsWith("/api/budgets")),
  ).toBe(true);
  expect(container.textContent).toContain(
    "Budget settings saved and applied live.",
  );

  const testBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("Test webhook"),
  );
  expect(testBtn).toBeTruthy();

  await act(async () => {
    testBtn!.click();
  });
  await settle();

  expect(
    calls.some(
      (c) => c.method === "POST" && c.url.endsWith("/api/budgets/test-webhook"),
    ),
  ).toBe(true);
  expect(container.textContent).toContain(
    "Test webhook delivered successfully.",
  );
  expect(container.textContent).toContain("HTTP 200");

  await act(async () => {
    root.unmount();
  });
  container.remove();
});

test("Usage surfaces structured error and delivery details on non-2xx webhook test response", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);

  const budgetPayload = {
    summary: {
      todayTokens: 0,
      weekTokens: 0,
      todayCostEur: 0,
      limits: { tokenDaily: 50000 },
    },
    config: {
      tokenDaily: 50000,
      alertActions: ["log", "webhook"],
      webhookUrl: "https://hooks.example.com/budget",
      hasWebhookUrl: true,
      webhookUrlRedacted: false,
    },
    firedAlerts: [],
    lastWebhookDelivery: null,
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";

    if (url.includes("/api/usage")) {
      return Response.json({
        range: "30d",
        surface: "all",
        since: null,
        generatedAt: Date.now(),
        summary: {
          requests: 0,
          measuredRequests: 0,
          reportedRequests: 0,
          unreportedRequests: 0,
          unsupportedRequests: 0,
          estimatedRequests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: 0,
          coverageRatio: 1,
        },
        days: [],
        models: [],
        providers: [],
      });
    }

    if (url.endsWith("/api/budgets") && method === "GET") {
      return Response.json(budgetPayload);
    }

    if (url.endsWith("/api/budgets/test-webhook") && method === "POST") {
      return Response.json(
        {
          ok: false,
          error: "Upstream webhook returned 503",
          delivery: {
            ok: false,
            timestamp: Date.now(),
            statusCode: 503,
            error: "Upstream webhook returned 503",
            url: "https://hooks.example.com/budget",
          },
        },
        { status: 502 },
      );
    }

    return new Response(null, { status: 404 });
  }) as typeof fetch;

  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(
      <LanguageProvider>
        <Usage apiBase="http://test" />
      </LanguageProvider>,
    );
  });
  await settle();

  const testBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("Test webhook"),
  );
  expect(testBtn).toBeTruthy();

  await act(async () => {
    testBtn!.click();
  });
  await settle();

  expect(container.textContent).toContain("Upstream webhook returned 503");
  expect(container.textContent).toContain("HTTP 503");

  await act(async () => {
    root.unmount();
  });
  container.remove();
});
