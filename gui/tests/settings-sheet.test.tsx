import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createRef, useState } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { seedDicts } from "./helpers/locales";

await seedDicts();

const GLOBALS = [
  "document",
  "window",
  "navigator",
  "localStorage",
  "HTMLElement",
  "Element",
  "SVGElement",
  "Node",
  "Document",
  "ShadowRoot",
  "MutationObserver",
  "ResizeObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;
let descriptors: Map<string, PropertyDescriptor | undefined>;
let testWindow: Window;
let root: Root | undefined;
let host: HTMLDivElement;
let opener: HTMLButtonElement;
let SettingsSheet: typeof import("../src/components/SettingsSheet").default;
type Theme = "light" | "dark" | "system";

beforeEach(async () => {
  descriptors = new Map(
    GLOBALS.map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperty(testWindow.navigator, "language", {
    configurable: true,
    value: "en-US",
  });
  for (const key of GLOBALS) {
    let value =
      key === "window"
        ? testWindow
        : key === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : Reflect.get(testWindow, key);
    if (
      [
        "getComputedStyle",
        "requestAnimationFrame",
        "cancelAnimationFrame",
      ].includes(key)
    )
      value = value.bind(testWindow);
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }
  testWindow.localStorage.setItem("ocx-lang", "en");
  root = undefined;
  host = document.createElement("div");
  opener = document.createElement("button");
  opener.textContent = "Open settings";
  document.body.append(opener, host);
  // Base UI's browser capability detection must see the real DOM environment.
  // Use the canonical --isolate suite: unrelated SSR/static imports can otherwise
  // cache its no-op useIsoLayoutEffect before this file's setup. Never reset/mock it.
  SettingsSheet = (await import("../src/components/SettingsSheet")).default;
});

afterEach(async () => {
  if (root)
    await act(async () => {
      root!.unmount();
    });
  host.remove();
  opener.remove();
  await testWindow.happyDOM.close();
  for (const key of GLOBALS) {
    const descriptor = descriptors.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function mount(initialOpen = true) {
  const themes: Theme[] = [];
  let closes = 0;
  const returnFocusRef = createRef<HTMLButtonElement>();
  returnFocusRef.current = opener;
  function Harness() {
    const [open, setOpen] = useState(initialOpen);
    const [theme, setTheme] = useState<Theme>("system");
    return (
      <SettingsSheet
        open={open}
        instant
        returnFocusRef={returnFocusRef}
        theme={theme}
        onTheme={(next) => {
          themes.push(next);
          setTheme(next);
        }}
        onClose={() => {
          closes++;
          setOpen(false);
        }}
      />
    );
  }
  opener.focus();
  root = (await import("react-dom/client")).createRoot(host);
  await act(async () => {
    root!.render(
      <LanguageProvider>
        <Harness />
      </LanguageProvider>,
    );
  });
  return { themes, closes: () => closes };
}

function dialog() {
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

async function until(predicate: () => boolean) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 1000)
      throw new Error("SettingsSheet condition did not settle within 1s");
    await act(async () => {
      await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 10));
    });
  }
}

describe("SettingsSheet real Base UI behavior", () => {
  for (const [locale, title, closeLabel] of [
    ["en", "Settings", "Close"],
    ["nl", "Instellingen", "Sluit"],
  ]) {
    test(`exposes a labelled dialog and translated close control in ${locale}`, async () => {
      testWindow.localStorage.setItem("ocx-lang", locale);
      await mount();
      await until(() => dialog() !== null);
      const popup = dialog()!;
      const titleId = popup.getAttribute("aria-labelledby");
      expect(titleId).toBeTruthy();
      expect(document.getElementById(titleId!)?.textContent).toBe(title);
      expect(popup.contains(document.getElementById(titleId!))).toBe(true);
      expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
      expect(
        popup.querySelector(`button[aria-label="${closeLabel}"]`),
      ).not.toBeNull();
      expect(popup.getAttribute("data-instant")).toBe("true");
    });
  }

  test("closed sheet creates no accessible dialog or close callback", async () => {
    const events = await mount(false);
    expect(dialog()).toBeNull();
    expect(document.querySelector('[data-slot="sheet-content"]')).toBeNull();
    expect(events.closes()).toBe(0);
    expect(events.themes).toEqual([]);
  });

  test("all theme controls preserve callback values and selected semantics", async () => {
    const events = await mount();
    await until(() => dialog() !== null);
    const group = dialog()!.querySelector(
      '[role="group"][aria-label="Theme"]',
    )!;
    const controls = [...group.querySelectorAll<HTMLButtonElement>("button")];
    expect(controls.map((button) => button.textContent?.trim())).toEqual([
      "Light",
      "Dark",
      "System",
    ]);
    expect(
      controls.map((button) => button.getAttribute("aria-pressed")),
    ).toEqual(["false", "false", "true"]);
    for (const [index, button] of controls.entries()) {
      await act(async () => {
        button.click();
      });
      expect(events.themes).toEqual(
        (["light", "dark", "system"] as Theme[]).slice(0, index + 1),
      );
      expect(
        controls.map((control) => control.getAttribute("aria-pressed")),
      ).toEqual(controls.map((_, current) => String(current === index)));
    }
    expect(events.closes()).toBe(0);
  });

  test("close invokes callback once, removes the dialog and restores returnFocusRef", async () => {
    const events = await mount();
    await until(() => dialog() !== null);
    const close = dialog()!.querySelector<HTMLButtonElement>(
      'button[aria-label="Close"]',
    )!;
    await until(() => document.activeElement === close);
    await act(async () => {
      close.click();
    });
    await until(() => dialog() === null);
    await until(() => document.activeElement === opener);
    expect(events.closes()).toBe(1);
    expect(document.activeElement).toBe(opener);
    expect(events.themes).toEqual([]);
  });

  for (const openWith of ["keyboard", "pointer"] as const) {
    test(`${openWith}-opened language list consumes first Escape; second closes sheet and restores focus`, async () => {
      const events = await mount();
      await until(() => dialog() !== null);
      const popup = dialog()!;
      const close = popup.querySelector<HTMLButtonElement>(
        'button[aria-label="Close"]',
      )!;
      await until(() => document.activeElement === close);
      const combo = popup.querySelector<HTMLButtonElement>(
        '[role="combobox"][aria-label="Language"]',
      )!;
      combo.focus();
      await act(async () => {
        if (openWith === "pointer") combo.click();
        else
          combo.dispatchEvent(
            new testWindow.KeyboardEvent("keydown", {
              key: "ArrowDown",
              bubbles: true,
              cancelable: true,
            }) as unknown as KeyboardEvent,
          );
      });
      expect(combo.getAttribute("aria-expanded")).toBe("true");
      expect(popup.querySelector('[role="listbox"]')).not.toBeNull();
      expect(document.activeElement).toBe(combo);

      const escape = () =>
        combo.dispatchEvent(
          new testWindow.KeyboardEvent("keydown", {
            key: "Escape",
            code: "Escape",
            bubbles: true,
            cancelable: true,
          }) as unknown as KeyboardEvent,
        );
      await act(async () => {
        escape();
      });
      expect(document.querySelector('[role="listbox"]')).toBeNull();
      expect(combo.getAttribute("aria-expanded")).toBe("false");
      expect(dialog()).toBe(popup);
      expect(document.activeElement).toBe(combo);
      expect(events.closes()).toBe(0);
      expect(events.themes).toEqual([]);

      await act(async () => {
        escape();
      });
      await until(() => dialog() === null);
      await until(() => document.activeElement === opener);
      expect(events.closes()).toBe(1);
      expect(document.activeElement).toBe(opener);
    });
  }

  test("language selection updates controlled labels and persists locale without closing the sheet", async () => {
    const events = await mount();
    await until(() => dialog() !== null);
    for (const [option, locale, title, label] of [
      ["Nederlands", "nl", "Instellingen", "Taal"],
      ["English", "en", "Settings", "Language"],
    ]) {
      const combo =
        dialog()!.querySelector<HTMLButtonElement>('[role="combobox"]')!;
      combo.focus();
      await act(async () => {
        combo.click();
      });
      const target = [
        ...dialog()!.querySelectorAll<HTMLButtonElement>('[role="option"]'),
      ].find((button) => button.textContent === option);
      expect(target).toBeDefined();
      await act(async () => {
        target!.click();
      });
      const popup = dialog()!;
      expect(
        document.getElementById(popup.getAttribute("aria-labelledby")!)
          ?.textContent,
      ).toBe(title);
      expect(combo.getAttribute("aria-label")).toBe(label);
      expect(combo.textContent).toBe(option);
      expect(combo.getAttribute("aria-expanded")).toBe("false");
      expect(document.querySelector('[role="listbox"]')).toBeNull();
      expect(document.activeElement).toBe(combo);
      expect(testWindow.localStorage.getItem("ocx-lang")).toBe(locale);
      expect(events.closes()).toBe(0);
      expect(events.themes).toEqual([]);
    }
  });

  test("contrast controls toggle data-contrast attribute and persist across reloads", async () => {
    const { bootstrapContrast, readStoredContrast } =
      await import("../src/app/contrast");
    await mount();
    await until(() => dialog() !== null);

    const group = dialog()!.querySelector(
      '[role="group"][aria-label="Contrast"]',
    )!;
    const controls = [...group.querySelectorAll<HTMLButtonElement>("button")];
    expect(controls.map((button) => button.textContent?.trim())).toEqual([
      "System",
      "Standard",
      "High",
    ]);
    expect(
      controls.map((button) => button.getAttribute("aria-pressed")),
    ).toEqual(["true", "false", "false"]);
    expect(document.documentElement.getAttribute("data-contrast")).toBeNull();
    expect(testWindow.localStorage.getItem("ocx-contrast")).toBeNull();

    // Switch to High contrast
    await act(async () => {
      controls[2].click();
    });
    expect(
      controls.map((button) => button.getAttribute("aria-pressed")),
    ).toEqual(["false", "false", "true"]);
    expect(document.documentElement.getAttribute("data-contrast")).toBe("high");
    expect(testWindow.localStorage.getItem("ocx-contrast")).toBe("high");

    // Simulate reload: clear attribute, bootstrap before first paint, remount
    document.documentElement.removeAttribute("data-contrast");
    bootstrapContrast("");
    expect(document.documentElement.getAttribute("data-contrast")).toBe("high");

    await act(async () => {
      root!.unmount();
    });
    root = undefined;
    await mount();
    await until(() => dialog() !== null);
    const reloadedControls = [
      ...dialog()!
        .querySelector('[role="group"][aria-label="Contrast"]')!
        .querySelectorAll<HTMLButtonElement>("button"),
    ];
    expect(
      reloadedControls.map((button) => button.getAttribute("aria-pressed")),
    ).toEqual(["false", "false", "true"]);

    // Switch to Standard contrast
    await act(async () => {
      reloadedControls[1].click();
    });
    expect(document.documentElement.getAttribute("data-contrast")).toBe(
      "standard",
    );
    expect(testWindow.localStorage.getItem("ocx-contrast")).toBe("standard");

    // Switch back to System
    await act(async () => {
      reloadedControls[0].click();
    });
    expect(document.documentElement.getAttribute("data-contrast")).toBeNull();
    expect(testWindow.localStorage.getItem("ocx-contrast")).toBeNull();

    // Query param bootstrap overrides and ignores invalid values
    bootstrapContrast("?contrast=high");
    expect(document.documentElement.getAttribute("data-contrast")).toBe("high");
    expect(testWindow.localStorage.getItem("ocx-contrast")).toBeNull();

    bootstrapContrast("?contrast=system");
    expect(document.documentElement.getAttribute("data-contrast")).toBeNull();
    expect(testWindow.localStorage.getItem("ocx-contrast")).toBeNull();

    bootstrapContrast("?contrast=invalid");
    expect(document.documentElement.getAttribute("data-contrast")).toBeNull();

    testWindow.localStorage.setItem("ocx-contrast", "high");
    bootstrapContrast("?contrast=invalid");
    expect(document.documentElement.getAttribute("data-contrast")).toBe("high");
    expect(testWindow.localStorage.getItem("ocx-contrast")).toBe("high");

    // Valid query overrides are page-local: they do not overwrite the saved choice.
    bootstrapContrast("?contrast=standard");
    expect(document.documentElement.getAttribute("data-contrast")).toBe(
      "standard",
    );
    expect(testWindow.localStorage.getItem("ocx-contrast")).toBe("high");
    expect(readStoredContrast()).toBe("standard");

    bootstrapContrast("");
    expect(document.documentElement.getAttribute("data-contrast")).toBe("high");
    expect(readStoredContrast()).toBe("high");

    bootstrapContrast("?contrast=system");
    expect(document.documentElement.getAttribute("data-contrast")).toBeNull();
    expect(testWindow.localStorage.getItem("ocx-contrast")).toBe("high");
    expect(readStoredContrast()).toBe("system");

    bootstrapContrast("");
    expect(document.documentElement.getAttribute("data-contrast")).toBe("high");
    expect(readStoredContrast()).toBe("high");
  });

  test("contrast control keeps current setting and reports when persistence fails", async () => {
    const { readStoredContrast } = await import("../src/app/contrast");
    await mount();
    await until(() => dialog() !== null);
    const group = dialog()!.querySelector(
      '[role="group"][aria-label="Contrast"]',
    )!;
    const controls = [...group.querySelectorAll<HTMLButtonElement>("button")];
    const high = controls[2];
    const realStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: () => null,
        setItem: () => {
          throw new Error("storage disabled");
        },
        removeItem: () => undefined,
      },
    });
    try {
      await act(async () => {
        high.click();
      });
      expect(document.documentElement.getAttribute("data-contrast")).toBeNull();
      expect(readStoredContrast()).toBe("system");
      expect(
        controls.map((button) => button.getAttribute("aria-pressed")),
      ).toEqual(["true", "false", "false"]);
      expect(dialog()!.textContent).toContain(
        "Could not save the contrast preference; keeping the current setting.",
      );
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        writable: true,
        value: realStorage,
      });
    }
  });

  test("contrast reads reflect cross-tab storage changes after applyContrast and URL overrides", async () => {
    const {
      applyContrast,
      bootstrapContrast,
      CONTRAST_KEY,
      readStoredContrast,
    } = await import("../src/app/contrast");
    await mount();
    await until(() => dialog() !== null);

    expect(applyContrast("high")).toBe(true);
    expect(readStoredContrast()).toBe("high");

    // Another tab updates localStorage directly: readStoredContrast must not return a stale cache.
    testWindow.localStorage.setItem(CONTRAST_KEY, "standard");
    expect(readStoredContrast()).toBe("standard");

    // A storage event syncs the DOM attribute and open SettingsSheet controls, even over a URL preview.
    bootstrapContrast("?contrast=high");
    expect(readStoredContrast()).toBe("high");
    expect(document.documentElement.getAttribute("data-contrast")).toBe("high");

    testWindow.localStorage.setItem(CONTRAST_KEY, "standard");
    await act(async () => {
      testWindow.dispatchEvent(
        new testWindow.StorageEvent("storage", {
          key: CONTRAST_KEY,
          newValue: "standard",
        }) as unknown as StorageEvent,
      );
    });
    expect(readStoredContrast()).toBe("standard");
    expect(document.documentElement.getAttribute("data-contrast")).toBe(
      "standard",
    );
    const controls = [
      ...dialog()!
        .querySelector('[role="group"][aria-label="Contrast"]')!
        .querySelectorAll<HTMLButtonElement>("button"),
    ];
    expect(
      controls.map((button) => button.getAttribute("aria-pressed")),
    ).toEqual(["false", "true", "false"]);
  });

  test("contrast controls render Dutch labels when locale is nl", async () => {
    testWindow.localStorage.setItem("ocx-lang", "nl");
    await mount();
    await until(() => dialog() !== null);
    const group = dialog()!.querySelector(
      '[role="group"][aria-label="Contrast"]',
    )!;
    const controls = [...group.querySelectorAll<HTMLButtonElement>("button")];
    expect(controls.map((button) => button.textContent?.trim())).toEqual([
      "Systeem",
      "Standaard",
      "Hoog",
    ]);
  });
});
