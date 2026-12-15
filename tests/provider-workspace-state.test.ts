import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Window } from "../gui/node_modules/happy-dom";
import React, { act } from "../gui/node_modules/react";
import type { Root } from "../gui/node_modules/react-dom/client";
import {
  accountQuotaFromReport,
  filterModels,
  formatQuotaSourceLabel,
} from "../gui/src/provider-workspace/report";
import { LanguageProvider } from "../gui/src/i18n/provider";
import { DICTS } from "../gui/src/i18n/dicts";
import { loadDict } from "../gui/src/i18n/shared";
import {
  useJsonConfigEditor,
  type Config,
} from "../gui/src/hooks/useJsonConfigEditor";
import ProviderJsonEditor from "../gui/src/components/provider-workspace/ProviderJsonEditor";

await Promise.all([loadDict("en"), loadDict("nl")]);

describe("workspace detail derived states (WP090)", () => {
  describe("filterModels", () => {
    test("empty base with no default yields an empty list", () => {
      expect(filterModels([], undefined, "", undefined, [], false)).toEqual([]);
      expect(filterModels([], undefined, "gpt", undefined, [], false)).toEqual(
        [],
      );
    });

    test("empty base falls back to the default model as a single row", () => {
      expect(filterModels([], "gpt-5.6-sol", "", undefined, [], false)).toEqual(
        ["gpt-5.6-sol"],
      );
      expect(
        filterModels([], "gpt-5.6-sol", "sol", undefined, [], false),
      ).toEqual(["gpt-5.6-sol"]);
      expect(
        filterModels([], "gpt-5.6-sol", "claude", undefined, [], false),
      ).toEqual([]);
    });

    test("empty base falls back to configured models before the default model", () => {
      expect(
        filterModels(
          [],
          "ignored-default",
          "",
          ["claude-sonnet-5", "claude-opus-4-8"],
          [],
          false,
        ),
      ).toEqual(["claude-sonnet-5", "claude-opus-4-8"]);
      expect(
        filterModels(
          [],
          "ignored-default",
          "opus",
          ["claude-sonnet-5", "claude-opus-4-8"],
          [],
          false,
        ),
      ).toEqual(["claude-opus-4-8"]);
    });

    test("query filters case-insensitively on substrings; live models win over the fallback", () => {
      const base = ["gpt-5.6-sol", "gpt-5.6-terra", "claude-fable-5"];
      expect(
        filterModels(base, "ignored-fallback", "", undefined, [], true),
      ).toEqual(base);
      expect(filterModels(base, undefined, "GPT", undefined, [], true)).toEqual(
        ["gpt-5.6-sol", "gpt-5.6-terra"],
      );
      expect(
        filterModels(base, undefined, "fable", undefined, [], true),
      ).toEqual(["claude-fable-5"]);
      expect(
        filterModels(base, undefined, "  sol  ", undefined, [], true),
      ).toEqual(["gpt-5.6-sol"]);
      expect(
        filterModels(base, undefined, "nope", undefined, [], true),
      ).toEqual([]);
    });

    test("custom-only catalog rows do not suppress configured fallback models", () => {
      // No live rows: the configured fallback stays authoritative and the custom row is appended.
      expect(
        filterModels(
          ["claude-opus-5.1-custom"],
          "ignored-default",
          "",
          ["claude-opus-5"],
          ["claude-opus-5.1-custom"],
          false,
        ),
      ).toEqual(["claude-opus-5", "claude-opus-5.1-custom"]);
      expect(
        filterModels(
          ["live-model", "claude-opus-5.1-custom"],
          "ignored-default",
          "",
          ["configured-fallback"],
          ["claude-opus-5.1-custom"],
          true,
        ),
      ).toEqual(["live-model", "claude-opus-5.1-custom"]);
    });

    test("a custom id that also appears in live discovery keeps the live catalog authoritative", () => {
      // The provenance regression: subtracting custom ids from `base` used to leave nothing, so an
      // overlapping id made a real live catalog look custom-only and wrongly resurrected the
      // configured fallback. The server-reported flag settles it instead.
      expect(
        filterModels(
          ["overlap-model"],
          "ignored-default",
          "",
          ["configured-fallback"],
          ["overlap-model"],
          true,
        ),
      ).toEqual(["overlap-model"]);
      // Same inputs, but discovery genuinely returned nothing: the fallback must come back.
      expect(
        filterModels(
          ["overlap-model"],
          "ignored-default",
          "",
          ["configured-fallback"],
          ["overlap-model"],
          false,
        ),
      ).toEqual(["configured-fallback", "overlap-model"]);
    });
  });

  describe("accountQuotaFromReport (quota-unavailable paths)", () => {
    test("missing, malformed, and signal-free reports are null", () => {
      expect(accountQuotaFromReport(undefined)).toBeNull();
      expect(accountQuotaFromReport({})).toBeNull();
      expect(accountQuotaFromReport({ quota: null })).toBeNull();
      expect(accountQuotaFromReport({ quota: "junk" })).toBeNull();
      expect(accountQuotaFromReport({ quota: [] })).toBeNull();
      // An object with no numeric window at all carries no signal.
      expect(accountQuotaFromReport({ quota: { updatedAt: 5 } })).toBeNull();
      expect(
        accountQuotaFromReport({ quota: { weeklyPercent: "40" } }),
      ).toBeNull();
    });

    test("valid windows survive with numbers narrowed and junk custom rows dropped", () => {
      const quota = accountQuotaFromReport({
        updatedAt: 111,
        quota: {
          weeklyPercent: 40,
          weeklyResetAt: 999,
          monthlyPercent: "not-a-number",
          customWindows: [
            { label: "5h", percent: 10 },
            { label: 42, percent: 10 },
            { label: "broken", percent: "x" },
            "junk",
          ],
        },
      });
      expect(quota).toEqual({
        weeklyPercent: 40,
        weeklyResetAt: 999,
        customWindows: [{ label: "5h", percent: 10 }],
        updatedAt: 111,
      });
    });

    test("quota updatedAt wins over the report timestamp; report fills the gap", () => {
      expect(
        accountQuotaFromReport({
          updatedAt: 1,
          quota: { monthlyPercent: 5, updatedAt: 2 },
        })?.updatedAt,
      ).toBe(2);
      expect(
        accountQuotaFromReport({ updatedAt: 1, quota: { monthlyPercent: 5 } })
          ?.updatedAt,
      ).toBe(1);
    });
  });

  describe("formatQuotaSourceLabel (missing-usage metadata)", () => {
    test("empty and plain sources pass through; provider:path prettifies", () => {
      expect(formatQuotaSourceLabel(undefined)).toBe("");
      expect(formatQuotaSourceLabel("   ")).toBe("");
      expect(formatQuotaSourceLabel("anthropic")).toBe("anthropic");
      expect(formatQuotaSourceLabel("cursor:period-usage")).toBe(
        "cursor · period usage",
      );
      expect(formatQuotaSourceLabel("anthropic:oauth-usage")).toBe(
        "anthropic · oauth usage",
      );
    });
  });

  describe("read-only JSON config viewer", () => {
    const GLOBALS = [
      "window",
      "document",
      "navigator",
      "localStorage",
      "HTMLElement",
      "IS_REACT_ACT_ENVIRONMENT",
      "fetch",
    ] as const;

    let descriptors: Map<string, PropertyDescriptor | undefined>;
    let win: Window;
    let host: HTMLDivElement;
    let root: Root | undefined;
    let fetchSpy: ReturnType<typeof mock>;

    const baseConfig: Config = {
      port: 8317,
      defaultProvider: "openai",
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          hasApiKey: true,
          credentialSource: "env",
        },
      },
    };

    function ViewerHarness({
      config,
      notify,
    }: {
      config: Config | null;
      notify: (msg: string, ok?: boolean) => void;
    }) {
      const t = (key: string) => DICTS.en[key as keyof typeof DICTS.en] ?? key;
      const {
        draft,
        jsonEditorOpen,
        openJsonEditor,
        closeJsonEditor,
        copyJson,
        downloadJson,
      } = useJsonConfigEditor({ config, notify, t });

      return React.createElement(
        "div",
        null,
        React.createElement(
          "button",
          {
            type: "button",
            "data-testid": "open-json",
            onClick: openJsonEditor,
          },
          DICTS.en["prov.editJson"],
        ),
        React.createElement(ProviderJsonEditor, {
          editor: {
            open: jsonEditorOpen,
            draft,
            onCopy: copyJson,
            onDownload: downloadJson,
            onClose: closeJsonEditor,
          },
          providerName: "Providers",
        }),
      );
    }

    beforeEach(() => {
      descriptors = new Map(
        GLOBALS.map((key) => [
          key,
          Object.getOwnPropertyDescriptor(globalThis, key),
        ]),
      );
      win = new Window({ url: "http://localhost/" });
      win.localStorage.setItem("ocx-lang", "en");
      fetchSpy = mock(async () => Response.json({}));
      for (const key of GLOBALS) {
        const value =
          key === "window"
            ? win
            : key === "IS_REACT_ACT_ENVIRONMENT"
              ? true
              : key === "fetch"
                ? fetchSpy
                : Reflect.get(win, key);
        Object.defineProperty(globalThis, key, {
          configurable: true,
          writable: true,
          value,
        });
      }
      host = document.createElement("div");
      document.body.append(host);
      root = undefined;
    });

    afterEach(async () => {
      if (root) {
        const current = root;
        root = undefined;
        await act(async () => {
          current.unmount();
        });
      }
      await win.happyDOM.close();
      for (const key of GLOBALS) {
        const descriptor = descriptors.get(key);
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    });

    async function renderHarness(
      config: Config | null,
      notify: (msg: string, ok?: boolean) => void,
    ) {
      if (!root) {
        const { createRoot } =
          await import("../gui/node_modules/react-dom/client");
        root = createRoot(host);
      }
      await act(async () => {
        root!.render(
          React.createElement(
            LanguageProvider,
            null,
            React.createElement(ViewerHarness, { config, notify }),
          ),
        );
      });
    }

    test("displays sanitized config in read-only mode, syncs live refreshes, never sends PUT /api/config, and supports copy, download, and close", async () => {
      const notifications: Array<{ msg: string; ok?: boolean }> = [];
      const notify = (msg: string, ok?: boolean) =>
        notifications.push({ msg, ok });
      const writeText = mock(async (_text: string) => {});
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });

      const createdUrls: string[] = [];
      const revokedUrls: string[] = [];
      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      URL.createObjectURL = mock((_blob: Blob) => {
        const url = "blob:opencodex-config-test";
        createdUrls.push(url);
        return url;
      }) as typeof URL.createObjectURL;
      URL.revokeObjectURL = mock((url: string) => {
        revokedUrls.push(url);
      });

      try {
        await renderHarness(baseConfig, notify);

        const openButton = host.querySelector<HTMLButtonElement>(
          '[data-testid="open-json"]',
        );
        expect(openButton?.textContent).toBe("View JSON");

        await act(async () => {
          openButton!.click();
        });

        const textarea = host.querySelector<HTMLTextAreaElement>(
          "textarea.pwi-json-textarea",
        );
        expect(textarea).not.toBeNull();
        expect(textarea!.readOnly).toBe(true);
        expect(textarea!.value).toBe(JSON.stringify(baseConfig, null, 2));

        const actionButtons = Array.from(
          host.querySelectorAll<HTMLButtonElement>(
            ".pwi-json-panel-actions button",
          ),
        );
        expect(actionButtons.map((b) => b.textContent)).toEqual([
          "Copy JSON",
          "Download JSON",
          "Close",
        ]);

        // Live GET /api/config refresh updates the read-only viewer while open.
        const updatedConfig: Config = {
          ...baseConfig,
          providers: {
            ...baseConfig.providers,
            anthropic: {
              adapter: "anthropic",
              baseUrl: "https://api.anthropic.com",
              hasApiKey: true,
            },
          },
        };
        await renderHarness(updatedConfig, notify);
        expect(textarea!.value).toBe(JSON.stringify(updatedConfig, null, 2));

        // Copy JSON writes latest sanitized config and notifies success.
        const [copyBtn, downloadBtn, closeBtn] = actionButtons;
        await act(async () => {
          copyBtn!.click();
        });
        expect(writeText).toHaveBeenCalledWith(
          JSON.stringify(updatedConfig, null, 2),
        );
        expect(notifications.at(-1)).toEqual({
          msg: DICTS.en["pws.jsonCopied"],
          ok: true,
        });

        // Download JSON triggers blob creation and revokes URL.
        await act(async () => {
          downloadBtn!.click();
        });
        expect(createdUrls).toEqual(["blob:opencodex-config-test"]);
        expect(revokedUrls).toEqual(["blob:opencodex-config-test"]);

        // Close dismisses panel immediately with no unsaved-changes dialog.
        await act(async () => {
          closeBtn!.click();
        });
        expect(host.querySelector(".pwi-json-panel")).toBeNull();
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
      }
    });

    test("shows an error toast when clipboard copy is unavailable", async () => {
      const notifications: Array<{ msg: string; ok?: boolean }> = [];
      const notify = (msg: string, ok?: boolean) =>
        notifications.push({ msg, ok });
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: undefined,
      });
      Object.defineProperty(win.document, "execCommand", {
        configurable: true,
        value: undefined,
      });

      await renderHarness(baseConfig, notify);
      const openButton = host.querySelector<HTMLButtonElement>(
        '[data-testid="open-json"]',
      );
      await act(async () => {
        openButton!.click();
      });

      const copyBtn = host.querySelector<HTMLButtonElement>(
        ".pwi-json-panel-actions button",
      );
      await act(async () => {
        copyBtn!.click();
      });

      expect(notifications.at(-1)).toEqual({
        msg: DICTS.en["pws.jsonCopyUnavailable"],
        ok: false,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
