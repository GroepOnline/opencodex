import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { useI18n } from "../src/i18n/shared";
import UsageBudgetsPanel from "../src/features/usage/components/UsageBudgetsPanel";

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
});
