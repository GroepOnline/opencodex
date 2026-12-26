import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { IconAlert, IconCheck, IconSearch } from "../src/icons";
import { Notice } from "../src/ui";
import { LanguageProvider } from "../src/i18n/provider";
import { useI18n } from "../src/i18n/shared";
import UsageBudgetsPanel from "../src/features/usage/components/UsageBudgetsPanel";
import { AutoCleanupPolicyPanel } from "../src/components/storage-workspace/auto-cleanup-policy-panel";
import ProviderWorkspaceShell from "../src/components/provider-workspace/ProviderWorkspaceShell";
import { seedDicts } from "./helpers/locales";

await seedDicts();

const noop = () => undefined;

function BudgetHarness({ apiBase }: { apiBase: string }) {
  const { t, locale } = useI18n();
  return <UsageBudgetsPanel apiBase={apiBase} locale={locale} t={t} />;
}

function StoragePolicyHarness({ apiBase }: { apiBase: string }) {
  const { t, locale } = useI18n();
  return (
    <AutoCleanupPolicyPanel
      apiBase={apiBase}
      locale={locale}
      t={t}
      onDone={noop}
    />
  );
}

describe("decorative icons and Notice", () => {
  test("shared icon helpers default to aria-hidden=true unless labeled or explicitly overridden", () => {
    expect(renderToStaticMarkup(<IconCheck />)).toContain('aria-hidden="true"');
    expect(renderToStaticMarkup(<IconAlert />)).toContain('aria-hidden="true"');

    const labeled = renderToStaticMarkup(<IconSearch aria-label="Search" />);
    expect(labeled).toContain('aria-label="Search"');
    expect(labeled).not.toContain('aria-hidden="true"');

    const labelledBy = renderToStaticMarkup(
      <IconSearch aria-labelledby="search-heading" />,
    );
    expect(labelledBy).toContain('aria-labelledby="search-heading"');
    expect(labelledBy).not.toContain('aria-hidden="true"');

    const explicitFalse = renderToStaticMarkup(
      <IconAlert aria-hidden={false} />,
    );
    expect(explicitFalse).toContain('aria-hidden="false"');
  });

  test("Notice hides status icons from assistive technology", () => {
    const okHtml = renderToStaticMarkup(<Notice tone="ok">Saved</Notice>);
    const errHtml = renderToStaticMarkup(<Notice tone="err">Failed</Notice>);
    expect(okHtml).toContain('aria-hidden="true"');
    expect(errHtml).toContain('aria-hidden="true"');
  });
});

describe("form labels, checkbox groups, and icon attributes", () => {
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
    "sessionStorage",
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
      sessionStorage: happyWindow.sessionStorage,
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

  test("UsageBudgetsPanel binds webhook secret label exclusively to password input, groups alertActions in fieldset/legend, and hides notice icons", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/budgets")) {
        return new Response(
          JSON.stringify({
            todayTokens: 1_000,
            weekTokens: 5_000,
            todayCostEur: 0.25,
            dayStart: Date.now(),
            weekStart: Date.now(),
            enforcementMode: "alert",
            exceeded: [],
            limits: {},
            config: {
              alertActions: ["log"],
              webhookUrl: "https://hooks.example.com/budget",
              hasWebhookSecret: true,
              enforcementMode: "alert",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ deliveries: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <BudgetHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    for (
      let i = 0;
      i < 20 && !container.querySelector('input[type="password"]');
      i++
    ) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
    }

    const passwordInput = container.querySelector<HTMLInputElement>(
      'input[type="password"]',
    );
    expect(passwordInput).toBeTruthy();
    expect(passwordInput!.id).toBeTruthy();
    expect(passwordInput!.closest("label")).toBeNull();

    const secretLabel = container.querySelector<HTMLLabelElement>(
      `label[for="${passwordInput!.id}"]`,
    );
    expect(secretLabel).toBeTruthy();

    const secretRow = container.querySelector(".budget-secret-row");
    const clearButton = secretRow?.querySelector<HTMLButtonElement>(
      'button[type="button"]',
    );
    expect(clearButton).toBeTruthy();
    expect(clearButton!.closest("label")).toBeNull();
    expect(secretLabel!.contains(clearButton!)).toBe(false);

    const actionsFieldset = container.querySelector("fieldset.budget-field");
    expect(actionsFieldset).toBeTruthy();
    const legend = actionsFieldset!.querySelector("legend");
    expect(legend?.textContent?.trim().length).toBeGreaterThan(0);
    expect(
      actionsFieldset!.querySelectorAll('input[type="checkbox"]').length,
    ).toBe(3);

    const warningIcon = container.querySelector(
      ".budget-inline-notice__content svg",
    );
    expect(warningIcon).toBeTruthy();
    expect(warningIcon!.getAttribute("aria-hidden")).toBe("true");
  });

  test("AutoCleanupPolicyPanel isolates radio inputs inside their own labels and leaves numeric inputs and stepper buttons outside", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          enabled: true,
          trigger: { archivedBytesOver: 5 * 1024 ** 3 },
          target: { removeOldestPercent: 25 },
          schedule: "manual",
          mode: "quarantine",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof globalThis.fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <StoragePolicyHarness apiBase="http://127.0.0.1:10100" />
        </LanguageProvider>,
      );
    });
    for (
      let i = 0;
      i < 20 && !container.querySelector(".storage-policy-target-row");
      i++
    ) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
    }

    const rows = Array.from(
      container.querySelectorAll<HTMLElement>(".storage-policy-target-row"),
    );
    expect(rows.length).toBe(2);
    for (const row of rows) {
      expect(row.tagName).toBe("DIV");
      const radio = row.querySelector<HTMLInputElement>('input[type="radio"]');
      expect(radio).toBeTruthy();
      const radioLabel = radio!.closest("label");
      expect(radioLabel).toBeTruthy();
      expect(
        radioLabel!.querySelector(".storage-policy-target-label"),
      ).toBeTruthy();
      expect(radioLabel!.querySelector('input[type="number"]')).toBeNull();
      expect(radioLabel!.querySelector("button")).toBeNull();
    }

    const percentInput = container.querySelector<HTMLInputElement>(
      "#storage-policy-percent",
    );
    expect(percentInput).toBeTruthy();
    expect(percentInput!.closest("label")).toBeNull();
    const stepperButtons = rows[0]!.querySelectorAll("button");
    expect(stepperButtons.length).toBe(2);
    for (const btn of stepperButtons) {
      expect(btn.closest("label")).toBeNull();
    }
  });

  test("ProviderWorkspaceShell wraps Status, Pricing, and Type checkboxes in uniquely labelled role=group containers", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof globalThis.fetch;

    const providers = [
      {
        name: "openai",
        type: "openai",
        enabled: true,
        configured: true,
        hasKey: true,
      },
    ] as unknown as Parameters<typeof ProviderWorkspaceShell>[0]["providers"];

    await act(async () => {
      root.render(
        <LanguageProvider>
          <div>
            <ProviderWorkspaceShell
              apiBase="http://127.0.0.1:10100"
              providers={providers}
              selectedName="openai"
              onSelect={noop}
              onAddProvider={noop}
            />
            <ProviderWorkspaceShell
              apiBase="http://127.0.0.1:10100"
              providers={providers}
              selectedName="openai"
              onSelect={noop}
              onAddProvider={noop}
            />
          </div>
        </LanguageProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const filterButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".pws-filter-btn"),
    );
    expect(filterButtons.length).toBe(2);

    await act(async () => {
      for (const btn of filterButtons) btn.click();
    });

    const menus = Array.from(
      container.querySelectorAll<HTMLElement>(".pws-filter-menu"),
    );
    expect(menus.length).toBe(2);

    const seenHeadingIds = new Set<string>();
    for (const menu of menus) {
      const groups = Array.from(
        menu.querySelectorAll<HTMLElement>('[role="group"][aria-labelledby]'),
      );
      expect(groups.length).toBe(3);

      const expectedCheckboxCounts = [3, 2, 4];
      groups.forEach((group, idx) => {
        const labelledBy = group.getAttribute("aria-labelledby");
        expect(labelledBy).toBeTruthy();
        expect(seenHeadingIds.has(labelledBy!)).toBe(false);
        seenHeadingIds.add(labelledBy!);

        const heading = happyWindow.document.getElementById(labelledBy!);
        expect(heading).toBeTruthy();
        expect(heading!.classList.contains("pws-filter-head")).toBe(true);
        expect(heading!.textContent?.trim().length).toBeGreaterThan(0);

        expect(group.querySelectorAll('input[type="checkbox"]').length).toBe(
          expectedCheckboxCounts[idx],
        );
      });
    }
  });
});
