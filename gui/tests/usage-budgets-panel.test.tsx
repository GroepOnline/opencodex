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

describe("UsageBudgetsPanel", () => {
  let happyWindow: Window;
  let container: HTMLDivElement;
  let root: Root;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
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

  test("budget panel CSS uses only defined theme tokens and respects prefers-reduced-motion", async () => {
    const css = await Bun.file(
      new URL("../src/styles.css", import.meta.url),
    ).text();
    const budgetSectionStart = css.indexOf("/* Usage budgets panel */");
    expect(budgetSectionStart).toBeGreaterThan(-1);
    const budgetCss = css.slice(budgetSectionStart);
    expect(budgetCss).not.toContain("--surface-subtle");
    expect(budgetCss).not.toContain("--text-muted");
    expect(budgetCss).not.toContain("--primary");

    const reducedMotionBlocks = [
      ...css.matchAll(
        /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/g,
      ),
    ].map((match) => match[0]);
    expect(reducedMotionBlocks.length).toBeGreaterThan(0);
    expect(
      reducedMotionBlocks.some(
        (block) =>
          block.includes(".budget-bar-fill") &&
          block.includes("transition: none"),
      ),
    ).toBe(true);
  });
});
