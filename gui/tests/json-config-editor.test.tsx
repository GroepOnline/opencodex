import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import ProviderJsonEditor from "../src/components/provider-workspace/ProviderJsonEditor";
import { UnsavedLeaveDialog } from "../src/components/provider-workspace/ProviderDialogs";
import {
  useJsonConfigEditor,
  type Config,
} from "../src/hooks/useJsonConfigEditor";
import { LanguageProvider } from "../src/i18n/provider";
import { useT } from "../src/i18n/shared";
import { seedDicts } from "./helpers/locales";

await seedDicts();

const DOM_GLOBALS = [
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

const GLOBALS = [...DOM_GLOBALS, "fetch"] as const;
let descriptors: Map<string, PropertyDescriptor | undefined>;
let testWindow: Window;
let root: Root | undefined;
let host: HTMLDivElement;

const SAMPLE_CONFIG: Config = {
  port: 10100,
  defaultProvider: "openai",
  providers: {
    openai: {
      adapter: "openai-chat",
      baseUrl: "https://api.openai.com/v1",
      defaultModel: "gpt-4o-mini",
      hasApiKey: true,
      disabled: false,
    },
    anthropic: {
      adapter: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      defaultModel: "claude-3-5-sonnet-20241022",
      hasApiKey: true,
      disabled: false,
    },
  },
};

function Harness({
  onRef,
  fetchConfig = async () => undefined,
  fetchProviderQuotas = async () => undefined,
  onSaved = () => undefined,
}: {
  onRef: (api: ReturnType<typeof useJsonConfigEditor>) => void;
  fetchConfig?: () => Promise<void>;
  fetchProviderQuotas?: (refresh?: boolean) => Promise<void>;
  onSaved?: () => void;
}) {
  const t = useT();
  const editor = useJsonConfigEditor({
    apiBase: "http://127.0.0.1:10100",
    config: SAMPLE_CONFIG,
    notify: () => undefined,
    fetchConfig,
    fetchProviderQuotas,
    onSaved,
    t: t as unknown as Parameters<typeof useJsonConfigEditor>[0]["t"],
  });
  useEffect(() => {
    onRef(editor);
  }, [editor, onRef]);

  return (
    <div>
      <ProviderJsonEditor
        editor={{
          open: editor.jsonEditorOpen,
          draft: editor.draft,
          isDirty: editor.jsonIsDirty,
          message: editor.jsonMessage,
          onDraftChange: editor.setDraft,
          onSave: () => editor.saveConfig(),
          onClose: editor.requestCloseJsonEditor,
          onRestore: editor.restoreJsonEditor,
        }}
        providerName="Providers"
        saving={editor.jsonSaving}
        message={editor.jsonMessage}
        onSave={() => {
          void editor.saveConfig();
        }}
      />
      {editor.jsonLeaveOpen && (
        <UnsavedLeaveDialog
          saving={editor.jsonSaving}
          onCancel={() => editor.setJsonLeaveOpen(false)}
          onDiscard={editor.discardJsonEditor}
          onSave={() => {
            void editor.saveConfig({ closeOnSuccess: true });
          }}
        />
      )}
    </div>
  );
}

beforeEach(() => {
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
  for (const key of DOM_GLOBALS) {
    const value =
      key === "window"
        ? testWindow
        : key === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (testWindow as unknown as Record<string, unknown>)[key];
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = undefined;
  }
  host.remove();
  for (const [key, desc] of descriptors.entries()) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

async function mountHarness(
  props?: Partial<Parameters<typeof Harness>[0]>,
): Promise<() => ReturnType<typeof useJsonConfigEditor>> {
  const { createRoot } = await import("react-dom/client");
  let latest!: ReturnType<typeof useJsonConfigEditor>;
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <Harness
          onRef={(api) => {
            latest = api;
          }}
          {...props}
        />
      </LanguageProvider>,
    );
  });
  return () => latest;
}

describe("ProviderJsonEditor + useJsonConfigEditor", () => {
  test("renders scope notice and displays inline syntax error without issuing a network request", async () => {
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const getApi = await mountHarness();
    await act(async () => {
      getApi().openJsonEditor();
    });

    expect(host.textContent).toContain(
      "Edits apply to non-secret fields only. API keys and headers stay protected in per-provider settings.",
    );

    await act(async () => {
      getApi().setDraft("{broken json");
    });

    const ok = await act(async () => getApi().saveConfig());
    expect(ok).toBe(false);
    expect(fetchCount).toBe(0);
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Invalid JSON syntax");
  });

  test("displays distinct inline connection error on network failure instead of invalid JSON", async () => {
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;

    const getApi = await mountHarness();
    await act(async () => {
      getApi().openJsonEditor();
    });
    await act(async () => {
      getApi().setDraft(
        JSON.stringify(
          { ...SAMPLE_CONFIG, defaultProvider: "anthropic" },
          null,
          2,
        ),
      );
    });

    const ok = await act(async () => getApi().saveConfig());
    expect(ok).toBe(false);
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Could not reach the proxy server");
    expect(alert?.textContent).not.toContain("Invalid JSON");
  });

  test("maps server secret_field_forbidden 400 error to inline alert", async () => {
    let calledMethod = "";
    let calledUrl = "";
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calledUrl = String(input);
      calledMethod = init?.method ?? "";
      return Response.json(
        {
          code: "secret_field_forbidden",
          key: "apiKey",
          field: "providers.openai.apiKey",
          error:
            'secret field "apiKey" on provider "openai" cannot be edited in JSON',
        },
        { status: 400 },
      );
    }) as unknown as typeof fetch;

    const getApi = await mountHarness();
    await act(async () => {
      getApi().openJsonEditor();
    });
    await act(async () => {
      getApi().setDraft(
        JSON.stringify(
          {
            ...SAMPLE_CONFIG,
            providers: {
              ...SAMPLE_CONFIG.providers,
              openai: { ...SAMPLE_CONFIG.providers.openai, apiKey: "sk-nope" },
            },
          },
          null,
          2,
        ),
      );
    });

    const ok = await act(async () => getApi().saveConfig());
    expect(ok).toBe(false);
    expect(calledMethod).toBe("PATCH");
    expect(calledUrl).toBe("http://127.0.0.1:10100/api/config/non-secret");
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(
      "secret fields such as apiKey cannot be edited in JSON",
    );
  });

  test("saves valid non-secret edits via PATCH, shows inline confirmation, and UnsavedLeaveDialog Save closes cleanly", async () => {
    let fetchConfigCalls = 0;
    let savedCallbacks = 0;
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const sent = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({ ok: true, config: sent }, { status: 200 });
    }) as unknown as typeof fetch;

    const getApi = await mountHarness({
      fetchConfig: async () => {
        fetchConfigCalls += 1;
      },
      onSaved: () => {
        savedCallbacks += 1;
      },
    });

    await act(async () => {
      getApi().openJsonEditor();
    });
    await act(async () => {
      getApi().setDraft(
        JSON.stringify(
          { ...SAMPLE_CONFIG, defaultProvider: "anthropic" },
          null,
          2,
        ),
      );
    });

    // Save in editor keeps editor open with inline status banner
    const saved = await act(async () => getApi().saveConfig());
    expect(saved).toBe(true);
    expect(fetchConfigCalls).toBe(1);
    expect(savedCallbacks).toBe(1);
    expect(getApi().jsonEditorOpen).toBe(true);
    expect(getApi().jsonIsDirty).toBe(false);
    const status = host.querySelector('[role="status"]');
    expect(status?.textContent).toContain("Configuration saved");

    // Make another edit, trigger UnsavedLeaveDialog, and save & close cleanly
    await act(async () => {
      getApi().setDraft(
        JSON.stringify(
          { ...SAMPLE_CONFIG, defaultProvider: "openai" },
          null,
          2,
        ),
      );
    });
    await act(async () => {
      getApi().requestCloseJsonEditor();
    });
    expect(getApi().jsonLeaveOpen).toBe(true);

    const closedOk = await act(async () =>
      getApi().saveConfig({ closeOnSuccess: true }),
    );
    expect(closedOk).toBe(true);
    expect(getApi().jsonLeaveOpen).toBe(false);
    expect(getApi().jsonEditorOpen).toBe(false);
  });
});
