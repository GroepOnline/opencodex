import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { useI18n } from "../src/i18n/shared";
import UsageBudgetsPanel from "../src/features/usage/components/UsageBudgetsPanel";
import { seedDicts } from "./helpers/locales";

await seedDicts();

function PanelHarness({ apiBase }: { apiBase: string }) {
  const { t, locale } = useI18n();
  return <UsageBudgetsPanel apiBase={apiBase} locale={locale} t={t} />;
}

async function setReactInputValue(
  happyWindow: Window,
  input: HTMLInputElement,
  value: string,
) {
  Object.getOwnPropertyDescriptor(
    happyWindow.HTMLInputElement.prototype,
    "value",
  )!.set!.call(input, value);
  const reactPropsKey = Object.keys(input).find((key) =>
    key.startsWith("__reactProps$"),
  );
  expect(reactPropsKey).toBeDefined();
  const reactProps = (
    input as unknown as Record<
      string,
      { onChange?: (event: { target: HTMLInputElement }) => void }
    >
  )[reactPropsKey!];
  await act(async () => {
    reactProps.onChange?.({ target: input });
  });
}

function budgetStatusPayload(overrides?: Record<string, unknown>) {
  return {
    todayTokens: 5_000,
    weekTokens: 15_000,
    todayCostEur: 0.5,
    dayStart: Date.now(),
    weekStart: Date.now(),
    enforcementMode: "alert",
    exceeded: [],
    limits: {},
    config: {
      alertActions: ["log"],
      webhookUrl: "https://hooks.example.com/budget",
      hasWebhookSecret: false,
      enforcementMode: "alert",
    },
    ...overrides,
  };
}

describe("UsageBudgetsPanel", () => {
  let happyWindow: Window;
  let container: HTMLDivElement;
  let root: Root;
  let originalFetch: typeof globalThis.fetch;
  let previousGlobalDescriptors: Record<string, PropertyDescriptor | undefined>;

  const harnessGlobals = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLButtonElement",
    "Event",
    "IS_REACT_ACT_ENVIRONMENT",
  ];

  beforeEach(() => {
    previousGlobalDescriptors = Object.fromEntries(
      harnessGlobals.map((key) => [
        key,
        Object.getOwnPropertyDescriptor(globalThis, key),
      ]),
    );
    happyWindow = new Window({ url: "http://127.0.0.1:10100/" });
    Object.assign(globalThis, {
      window: happyWindow,
      document: happyWindow.document,
      navigator: happyWindow.navigator,
      HTMLElement: happyWindow.HTMLElement,
      HTMLInputElement: happyWindow.HTMLInputElement,
      HTMLButtonElement: happyWindow.HTMLButtonElement,
      Event: happyWindow.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    container = happyWindow.document.createElement(
      "div",
    ) as unknown as HTMLDivElement;
    happyWindow.document.body.appendChild(container as unknown as Node);
    root = createRoot(container);
    originalFetch = globalThis.fetch;
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    globalThis.fetch = originalFetch;
    for (const key of harnessGlobals) {
      const descriptor = previousGlobalDescriptors[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    await happyWindow.close();
  });

  test("renders real-time budget bars, enforcement settings, and recent webhook deliveries", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/budgets")) {
        return new Response(
          JSON.stringify({
            todayTokens: 75_000,
            weekTokens: 210_000,
            todayCostEur: 4.25,
            dayStart: Date.now(),
            weekStart: Date.now(),
            enforcementMode: "block",
            exceeded: [],
            limits: {
              tokenDaily: 100_000,
              tokenWeekly: 500_000,
              costDailyEur: 10,
            },
            config: {
              tokenDaily: 100_000,
              tokenWeekly: 500_000,
              costDailyEur: 10,
              alertActions: ["log", "webhook"],
              webhookUrl: "https://hooks.example.com/budget",
              hasWebhookSecret: true,
              enforcementMode: "block",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        return new Response(
          JSON.stringify({
            deliveries: [
              {
                id: "del-1",
                timestamp: Date.now(),
                eventType: "test",
                url: "https://hooks.example.com/budget",
                status: "delivered",
                httpStatus: 200,
                attempts: 1,
                durationMs: 42,
                isSigned: true,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const text = container.textContent ?? "";
    expect(text).toContain("Budgets & enforcement");
    expect(text).toContain("Hard block");
    expect(text).toContain("configured");
    expect(text).toContain("Delivered");
    expect(text).toContain("HMAC");
    expect(container.querySelectorAll('[role="progressbar"]').length).toBe(3);
  });

  test("hides the form during pending initial load and shows Retry on load error", async () => {
    let shouldFail = true;
    let budgetsCalls = 0;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/budgets")) {
        budgetsCalls += 1;
        if (shouldFail) {
          return new Response("Service Unavailable", {
            status: 503,
            statusText: "Service Unavailable",
          });
        }
        return new Response(
          JSON.stringify({
            todayTokens: 10_000,
            weekTokens: 20_000,
            todayCostEur: 1.5,
            dayStart: Date.now(),
            weekStart: Date.now(),
            enforcementMode: "alert",
            exceeded: [],
            limits: { tokenDaily: 100_000 },
            config: {
              tokenDaily: 100_000,
              alertActions: ["log"],
              hasWebhookSecret: false,
              enforcementMode: "alert",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        return new Response(JSON.stringify({ deliveries: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });

    // While pending on initial mount, form must not render.
    expect(container.querySelector("form")).toBeNull();
    expect(container.textContent).toContain("Loading budget status");

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    // On 503 failure, form remains hidden and Retry button is shown.
    expect(container.querySelector("form")).toBeNull();
    expect(container.textContent).toContain("Could not load budget status.");
    const retryBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeDefined();

    // Clicking Retry immediately triggers reload and renders the form.
    shouldFail = false;
    const callsBeforeRetry = budgetsCalls;
    await act(async () => {
      retryBtn!.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(budgetsCalls).toBeGreaterThan(callsBeforeRetry);
    expect(container.querySelector("form")).not.toBeNull();
    const saveBtn = container.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    );
    expect(saveBtn?.disabled).toBe(true);
  });

  test("disables Save until draft differs from loaded config", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/budgets")) {
        return new Response(
          JSON.stringify({
            todayTokens: 5_000,
            weekTokens: 15_000,
            todayCostEur: 0.5,
            dayStart: Date.now(),
            weekStart: Date.now(),
            enforcementMode: "alert",
            exceeded: [],
            limits: { tokenDaily: 100_000 },
            config: {
              tokenDaily: 100_000,
              alertActions: ["log"],
              hasWebhookSecret: false,
              enforcementMode: "alert",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ deliveries: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const saveBtn = container.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    expect(saveBtn.disabled).toBe(true);

    const posthogCheckbox = Array.from(
      container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ).find((cb) => cb.parentElement?.textContent?.includes("PostHog"));
    expect(posthogCheckbox).toBeDefined();

    await act(async () => {
      posthogCheckbox!.click();
    });
    expect(saveBtn.disabled).toBe(false);

    await act(async () => {
      posthogCheckbox!.click();
    });
    expect(saveBtn.disabled).toBe(true);
  });

  test("shows delivery error notice with Retry instead of empty state when deliveries fetch fails", async () => {
    let failDeliveries = true;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/budgets")) {
        return new Response(
          JSON.stringify({
            todayTokens: 5_000,
            weekTokens: 15_000,
            todayCostEur: 0.5,
            dayStart: Date.now(),
            weekStart: Date.now(),
            enforcementMode: "alert",
            exceeded: [],
            limits: {},
            config: {
              alertActions: ["log"],
              hasWebhookSecret: false,
              enforcementMode: "alert",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        if (failDeliveries) {
          return new Response("Internal Server Error", {
            status: 500,
            statusText: "Internal Server Error",
          });
        }
        return new Response(JSON.stringify({ deliveries: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container.textContent).toContain(
      "Could not load webhook deliveries.",
    );
    expect(container.textContent).not.toContain(
      "No webhook deliveries recorded yet.",
    );

    const retryBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeDefined();

    failDeliveries = false;
    await act(async () => {
      retryBtn!.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container.textContent).not.toContain(
      "Could not load webhook deliveries.",
    );
    expect(container.textContent).toContain(
      "No webhook deliveries recorded yet.",
    );
  });

  test("reconciles successful deliveries when a refresh status request fails", async () => {
    let failStatus = false;
    let failDeliveries = true;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/budgets")) {
        if (failStatus) {
          return new Response("Service Unavailable", {
            status: 503,
            statusText: "Service Unavailable",
          });
        }
        return new Response(JSON.stringify(budgetStatusPayload()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        if (failDeliveries) {
          return new Response("Internal Server Error", {
            status: 500,
            statusText: "Internal Server Error",
          });
        }
        return new Response(JSON.stringify({ deliveries: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container.textContent).toContain(
      "Could not load webhook deliveries.",
    );
    const retryBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeDefined();

    failStatus = true;
    failDeliveries = false;
    await act(async () => {
      retryBtn!.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container.textContent).toContain("Could not load budget status.");
    expect(container.textContent).not.toContain(
      "Could not load webhook deliveries.",
    );
    expect(container.textContent).toContain(
      "No webhook deliveries recorded yet.",
    );
  });

  test("shows a localized delivery error for a malformed null deliveries body", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/budgets")) {
        return new Response(JSON.stringify(budgetStatusPayload()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        return new Response("null", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container.textContent).toContain(
      "Could not load webhook deliveries.",
    );
    expect(container.textContent).not.toContain("not an object");
  });

  test("clears webhook test state when the webhook URL changes", async () => {
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/api/budgets") && init?.method !== "PUT") {
        return new Response(
          JSON.stringify({
            todayTokens: 5_000,
            weekTokens: 15_000,
            todayCostEur: 0.5,
            dayStart: Date.now(),
            weekStart: Date.now(),
            enforcementMode: "alert",
            exceeded: [],
            limits: {},
            config: {
              alertActions: ["log"],
              webhookUrl: "https://hooks.example.com/budget",
              hasWebhookSecret: false,
              enforcementMode: "alert",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/budgets/test-webhook")) {
        return new Response(
          JSON.stringify({ ok: true, delivery: { id: "test-delivery" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        return new Response(JSON.stringify({ deliveries: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container.textContent).toContain(
      "Webhook alerts are off. Live alerts will not fire until Webhook is enabled.",
    );
    const testBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Test webhook",
    )!;
    await act(async () => {
      testBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(container.textContent).toContain("Test webhook delivered.");

    const urlInput =
      container.querySelector<HTMLInputElement>('input[type="url"]')!;
    Object.getOwnPropertyDescriptor(
      happyWindow.HTMLInputElement.prototype,
      "value",
    )!.set!.call(urlInput, "");
    const reactPropsKey = Object.keys(urlInput).find((key) =>
      key.startsWith("__reactProps$"),
    );
    expect(reactPropsKey).toBeDefined();
    const reactProps = (
      urlInput as unknown as Record<
        string,
        { onChange?: (event: { target: HTMLInputElement }) => void }
      >
    )[reactPropsKey!];
    await act(async () => {
      reactProps.onChange?.({ target: urlInput });
    });
    expect(urlInput.value).toBe("");
    expect(container.textContent).not.toContain(
      "Webhook alerts are off. Live alerts will not fire until Webhook is enabled.",
    );
    expect(container.textContent).not.toContain("Test webhook delivered.");
  });

  test("clears webhook test state when the webhook secret changes", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/budgets")) {
        return new Response(JSON.stringify(budgetStatusPayload()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/budgets/test-webhook")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        return new Response(JSON.stringify({ deliveries: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const testBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Test webhook",
    )!;
    await act(async () => {
      testBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(container.textContent).toContain("Test webhook delivered.");

    const secretInput = container.querySelector<HTMLInputElement>(
      'input[type="password"]',
    )!;
    await setReactInputValue(happyWindow, secretInput, "new-secret");
    expect(container.textContent).not.toContain("Test webhook delivered.");
  });

  test("ignores a webhook test result that finishes after webhook input changes", async () => {
    let finishTest: ((response: Response) => void) | undefined;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/budgets")) {
        return new Response(JSON.stringify(budgetStatusPayload()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/budgets/test-webhook")) {
        return new Promise<Response>((resolve) => {
          finishTest = resolve;
        });
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        return new Response(JSON.stringify({ deliveries: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const testBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Test webhook",
    )!;
    await act(async () => {
      testBtn.click();
    });
    expect(finishTest).toBeDefined();

    const urlInput =
      container.querySelector<HTMLInputElement>('input[type="url"]')!;
    await setReactInputValue(
      happyWindow,
      urlInput,
      "https://hooks.example.com/other",
    );

    await act(async () => {
      finishTest?.(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container.textContent).not.toContain("Test webhook delivered.");
  });

  test("preserves edits typed while a save is in flight", async () => {
    const initialPayload = budgetStatusPayload({
      limits: { tokenDaily: 100_000 },
      config: {
        tokenDaily: 100_000,
        alertActions: ["log"],
        webhookUrl: "https://hooks.example.com/budget",
        hasWebhookSecret: false,
        enforcementMode: "alert",
      },
    });
    const savedPayload = budgetStatusPayload({
      limits: { tokenDaily: 90_000 },
      config: {
        tokenDaily: 90_000,
        alertActions: ["log"],
        webhookUrl: "https://hooks.example.com/budget",
        hasWebhookSecret: false,
        enforcementMode: "alert",
      },
    });
    let finishSave: ((response: Response) => void) | undefined;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/api/budgets") && init?.method === "PUT") {
        return new Promise<Response>((resolve) => {
          finishSave = resolve;
        });
      }
      if (url.endsWith("/api/budgets")) {
        return new Response(JSON.stringify(initialPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        return new Response(JSON.stringify({ deliveries: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const dailyInput = container.querySelector<HTMLInputElement>(
      'input[type="number"]',
    )!;
    await setReactInputValue(happyWindow, dailyInput, "90000");
    const saveBtn = container.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    expect(saveBtn.disabled).toBe(false);
    await act(async () => {
      saveBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(finishSave).toBeDefined();

    await setReactInputValue(happyWindow, dailyInput, "80000");
    await act(async () => {
      finishSave?.(
        new Response(JSON.stringify(savedPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(dailyInput.value).toBe("80000");
  });

  test("duplicate alert actions still count as dirty when their multiset differs", async () => {
    const initialPayload = budgetStatusPayload({
      limits: { tokenDaily: 100_000 },
      config: {
        tokenDaily: 100_000,
        alertActions: ["log", "webhook", "webhook"],
        webhookUrl: "https://hooks.example.com/budget",
        hasWebhookSecret: false,
        enforcementMode: "alert",
      },
    });
    const savedPayload = budgetStatusPayload({
      limits: { tokenDaily: 90_000 },
      config: {
        tokenDaily: 90_000,
        alertActions: ["log", "log", "webhook"],
        webhookUrl: "https://hooks.example.com/budget",
        hasWebhookSecret: false,
        enforcementMode: "alert",
      },
    });
    let finishSave: ((response: Response) => void) | undefined;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/api/budgets") && init?.method === "PUT") {
        return new Promise<Response>((resolve) => {
          finishSave = resolve;
        });
      }
      if (url.endsWith("/api/budgets")) {
        return new Response(JSON.stringify(initialPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        return new Response(JSON.stringify({ deliveries: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const dailyInput = container.querySelector<HTMLInputElement>(
      'input[type="number"]',
    )!;
    await setReactInputValue(happyWindow, dailyInput, "90000");
    const saveBtn = container.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    await act(async () => {
      saveBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(finishSave).toBeDefined();

    await setReactInputValue(happyWindow, dailyInput, "80000");
    await act(async () => {
      finishSave?.(
        new Response(JSON.stringify(savedPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(dailyInput.value).toBe("80000");

    await setReactInputValue(happyWindow, dailyInput, "90000");
    expect(saveBtn.disabled).toBe(false);
  });

  test("tests the webhook unsigned after clicking Clear secret", async () => {
    const testBodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/api/budgets")) {
        return new Response(
          JSON.stringify(
            budgetStatusPayload({
              config: {
                alertActions: ["log", "webhook"],
                webhookUrl: "https://hooks.example.com/budget",
                hasWebhookSecret: true,
                enforcementMode: "alert",
              },
            }),
          ),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/budgets/test-webhook")) {
        testBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        return new Response(JSON.stringify({ deliveries: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const clearBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Clear",
    )!;
    await act(async () => {
      clearBtn.click();
    });
    const testBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Test webhook",
    )!;
    await act(async () => {
      testBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(testBodies).toEqual([
      {
        webhookUrl: "https://hooks.example.com/budget",
        clearWebhookSecret: true,
      },
    ]);
  });

  test("requires a fresh hard-block confirmation after exceeded state clears and returns", async () => {
    let exceeded: string[] = ["token-daily"];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/budgets")) {
        return new Response(
          JSON.stringify({
            todayTokens: 120_000,
            weekTokens: 120_000,
            todayCostEur: 12,
            dayStart: Date.now(),
            weekStart: Date.now(),
            enforcementMode: "alert",
            exceeded,
            limits: { tokenDaily: 100_000 },
            config: {
              tokenDaily: 100_000,
              alertActions: ["log"],
              webhookUrl: "https://hooks.example.com/budget",
              hasWebhookSecret: false,
              enforcementMode: "alert",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/budgets/test-webhook")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ deliveries: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const blockBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Hard block",
    )!;
    await act(async () => {
      blockBtn.click();
    });
    const confirmCheckbox = Array.from(
      container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ).find((cb) => cb.parentElement?.textContent?.includes("HTTP 429"))!;
    await act(async () => {
      confirmCheckbox.click();
    });

    const testBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Test webhook",
    )!;
    exceeded = [];
    await act(async () => {
      testBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(container.textContent).not.toContain(
      "I understand Hard block returns HTTP 429",
    );

    exceeded = ["token-daily"];
    await act(async () => {
      testBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const saveBtn = container.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    expect(saveBtn.disabled).toBe(true);
  });

  test("warns when webhook URL is set without Webhook alert action and enables it in one click", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/budgets")) {
        return new Response(
          JSON.stringify({
            todayTokens: 5_000,
            weekTokens: 15_000,
            todayCostEur: 0.5,
            dayStart: Date.now(),
            weekStart: Date.now(),
            enforcementMode: "alert",
            exceeded: [],
            limits: {},
            config: {
              alertActions: ["log"],
              webhookUrl: "https://hooks.example.com/budget",
              hasWebhookSecret: false,
              enforcementMode: "alert",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ deliveries: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container.textContent).toContain(
      "Webhook alerts are off. Live alerts will not fire until Webhook is enabled.",
    );
    const enableBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Enable webhook alerts",
    );
    expect(enableBtn).toBeDefined();

    await act(async () => {
      enableBtn!.click();
    });

    expect(container.textContent).not.toContain(
      "Webhook alerts are off. Live alerts will not fire until Webhook is enabled.",
    );
    const checkboxes = Array.from(
      container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    );
    const webhookCheckbox = checkboxes.find((cb) =>
      cb.parentElement?.textContent?.includes("Webhook"),
    );
    expect(webhookCheckbox?.checked).toBe(true);
  });

  test("renders SegmentedControl with aria-pressed and requires inline confirmation for Hard block when exceeded", async () => {
    let putCount = 0;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/api/budgets") && init?.method === "PUT") {
        putCount += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            todayTokens: 120_000,
            weekTokens: 120_000,
            todayCostEur: 12,
            dayStart: Date.now(),
            weekStart: Date.now(),
            enforcementMode: "block",
            exceeded: ["token-daily"],
            limits: { tokenDaily: 100_000 },
            config: {
              tokenDaily: 100_000,
              alertActions: ["log"],
              hasWebhookSecret: false,
              enforcementMode: "block",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/budgets")) {
        return new Response(
          JSON.stringify({
            todayTokens: 120_000,
            weekTokens: 120_000,
            todayCostEur: 12,
            dayStart: Date.now(),
            weekStart: Date.now(),
            enforcementMode: "alert",
            exceeded: ["token-daily"],
            limits: { tokenDaily: 100_000 },
            config: {
              tokenDaily: 100_000,
              alertActions: ["log"],
              hasWebhookSecret: false,
              enforcementMode: "alert",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ deliveries: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const alertBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Alert only",
    )!;
    const blockBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Hard block",
    )!;
    expect(alertBtn.getAttribute("aria-pressed")).toBe("true");
    expect(blockBtn.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      blockBtn.click();
    });

    expect(alertBtn.getAttribute("aria-pressed")).toBe("false");
    expect(blockBtn.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("HTTP 429");

    const saveBtn = container.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    // Save must stay disabled until inline confirmation checkbox is checked.
    expect(saveBtn.disabled).toBe(true);

    const confirmCheckbox = Array.from(
      container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ).find((cb) => cb.parentElement?.textContent?.includes("HTTP 429"));
    expect(confirmCheckbox).toBeDefined();

    await act(async () => {
      confirmCheckbox!.click();
    });
    expect(saveBtn.disabled).toBe(false);

    await act(async () => {
      saveBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(putCount).toBe(1);
  });

  test("ignores a stale status refresh that finishes after a successful save", async () => {
    const initialPayload = budgetStatusPayload({
      limits: { tokenDaily: 100_000 },
      config: {
        tokenDaily: 100_000,
        alertActions: ["log"],
        webhookUrl: "https://hooks.example.com/budget",
        hasWebhookSecret: false,
        enforcementMode: "alert",
      },
    });
    const savedPayload = budgetStatusPayload({
      limits: { tokenDaily: 90_000 },
      config: {
        tokenDaily: 90_000,
        alertActions: ["log"],
        webhookUrl: "https://hooks.example.com/budget",
        hasWebhookSecret: false,
        enforcementMode: "alert",
      },
    });
    let finishSave: ((response: Response) => void) | undefined;
    let finishRefresh: ((response: Response) => void) | undefined;
    let budgetGets = 0;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/api/budgets") && init?.method === "PUT") {
        return new Promise<Response>((resolve) => {
          finishSave = resolve;
        });
      }
      if (url.endsWith("/api/budgets/test-webhook")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/budgets")) {
        budgetGets += 1;
        if (budgetGets === 1) {
          return new Response(JSON.stringify(initialPayload), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Promise<Response>((resolve) => {
          finishRefresh = resolve;
        });
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        return new Response(JSON.stringify({ deliveries: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const dailyInput = container.querySelector<HTMLInputElement>(
      'input[type="number"]',
    )!;
    await setReactInputValue(happyWindow, dailyInput, "90000");
    const saveBtn = container.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    await act(async () => {
      saveBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(finishSave).toBeDefined();

    const testBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Test webhook",
    )!;
    await act(async () => {
      testBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(finishRefresh).toBeDefined();

    await act(async () => {
      finishSave?.(
        new Response(JSON.stringify(savedPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(container.textContent).toContain("90K");

    await act(async () => {
      finishRefresh?.(
        new Response(JSON.stringify(initialPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container.textContent).toContain("90K");
    expect(container.textContent).not.toContain("100K");
  });

  test("does not clear a save error when a stale refresh finishes", async () => {
    let finishSave: ((response: Response) => void) | undefined;
    let finishRefresh: ((response: Response) => void) | undefined;
    let budgetGets = 0;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/api/budgets") && init?.method === "PUT") {
        return new Promise<Response>((resolve) => {
          finishSave = resolve;
        });
      }
      if (url.endsWith("/api/budgets/test-webhook")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/budgets")) {
        budgetGets += 1;
        if (budgetGets === 1) {
          return new Response(JSON.stringify(budgetStatusPayload()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Promise<Response>((resolve) => {
          finishRefresh = resolve;
        });
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        return new Response(JSON.stringify({ deliveries: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const dailyInput = container.querySelector<HTMLInputElement>(
      'input[type="number"]',
    )!;
    await setReactInputValue(happyWindow, dailyInput, "90000");
    const saveBtn = container.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    await act(async () => {
      saveBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const testBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Test webhook",
    )!;
    await act(async () => {
      testBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(finishRefresh).toBeDefined();

    await act(async () => {
      finishSave?.(
        new Response(JSON.stringify({ error: "save exploded" }), {
          status: 500,
          statusText: "Internal Server Error",
          headers: { "Content-Type": "application/json" },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(container.textContent).toContain("save exploded");

    await act(async () => {
      finishRefresh?.(
        new Response(JSON.stringify(budgetStatusPayload()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container.textContent).toContain("save exploded");
  });

  test("shows a localized load error for a malformed status body missing exceeded", async () => {
    const malformed: Record<string, unknown> = {
      ...budgetStatusPayload({ config: {}, limits: {} }),
    };
    delete malformed.exceeded;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/budgets")) {
        return new Response(JSON.stringify(malformed), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        return new Response(JSON.stringify({ deliveries: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container.textContent).toContain("Could not load budget status.");
    expect(container.querySelector("form")).toBeNull();
  });

  test("rejects a malformed save response instead of rendering it", async () => {
    const malformed: Record<string, unknown> = {
      ...budgetStatusPayload({
        limits: { tokenDaily: 90_000 },
        config: {
          tokenDaily: 90_000,
          alertActions: ["log"],
          webhookUrl: "https://hooks.example.com/budget",
          hasWebhookSecret: false,
          enforcementMode: "alert",
        },
      }),
    };
    delete malformed.exceeded;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/api/budgets") && init?.method === "PUT") {
        return new Response(JSON.stringify(malformed), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/budgets")) {
        return new Response(
          JSON.stringify(
            budgetStatusPayload({
              limits: { tokenDaily: 100_000 },
              config: {
                tokenDaily: 100_000,
                alertActions: ["log"],
                webhookUrl: "https://hooks.example.com/budget",
                hasWebhookSecret: false,
                enforcementMode: "alert",
              },
            }),
          ),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/budgets/deliveries")) {
        return new Response(JSON.stringify({ deliveries: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PanelHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const dailyInput = container.querySelector<HTMLInputElement>(
      'input[type="number"]',
    )!;
    await setReactInputValue(happyWindow, dailyInput, "90000");
    const saveBtn = container.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    await act(async () => {
      saveBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container.textContent).toContain("Could not save budget settings.");
    expect(container.textContent).toContain("100K");
    expect(container.textContent).not.toContain("90K /");
  });

  test("budget panel CSS uses only defined theme tokens and respects prefers-reduced-motion", async () => {
    const css = await Bun.file(
      new URL("../src/styles.css", import.meta.url),
    ).text();
    const budgetSectionStart = css.indexOf("/* Usage budgets panel */");
    expect(budgetSectionStart).toBeGreaterThan(-1);
    const nextSectionStart = css.indexOf("\n/*", budgetSectionStart + 1);
    const budgetCss = css.slice(
      budgetSectionStart,
      nextSectionStart === -1 ? undefined : nextSectionStart,
    );
    expect(budgetCss).not.toContain("--surface-subtle");
    expect(budgetCss).not.toContain("--text-muted");
    const exactPrimaryToken = /(^|[^A-Za-z0-9_-])--primary([^A-Za-z0-9_-]|$)/;
    expect("var(--primary-soft)").not.toMatch(exactPrimaryToken);
    expect("var(--primary)").toMatch(exactPrimaryToken);
    expect(budgetCss).not.toMatch(exactPrimaryToken);

    const baseRule =
      /\.budget-bar-fill\s*\{[^}]*transition:\s*width 160ms ease/.exec(
        budgetCss,
      );
    expect(baseRule).not.toBeNull();
    const mediaStart = budgetCss.search(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/,
    );
    expect(mediaStart).toBeGreaterThan(baseRule!.index);
    const mediaOpen = budgetCss.indexOf("{", mediaStart);
    let depth = 0;
    let mediaEnd = -1;
    for (let index = mediaOpen; index < budgetCss.length; index += 1) {
      if (budgetCss[index] === "{") depth += 1;
      if (budgetCss[index] === "}") {
        depth -= 1;
        if (depth === 0) {
          mediaEnd = index + 1;
          break;
        }
      }
    }
    expect(mediaEnd).toBeGreaterThan(mediaOpen);
    const reducedMedia = budgetCss.slice(mediaStart, mediaEnd);
    expect(reducedMedia).toMatch(
      /\.budget-bar-fill\s*\{[^}]*transition:\s*none/,
    );
  });
});
