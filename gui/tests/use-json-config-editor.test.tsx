import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import {
  useJsonConfigEditor,
  type Config,
} from "../src/hooks/useJsonConfigEditor";

const globals = [
  "document",
  "window",
  "navigator",
  "localStorage",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;
const originalFetch = globalThis.fetch;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;

beforeEach(() => {
  previousGlobals = Object.fromEntries(
    globals.map((key) => [key, Reflect.get(globalThis, key)]),
  ) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
  });
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  testWindow.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: previousGlobals[key],
    });
  }
});

function providerConfig(providers: Config["providers"]): Config {
  return {
    port: 10100,
    defaultProvider: "primary",
    providers,
  };
}

async function renderHarness(initialConfig: Config) {
  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  const notify = mock();
  let root!: Root;
  let editor!: ReturnType<typeof useJsonConfigEditor>;
  let setConfig!: (config: Config) => void;

  function Harness() {
    const [config, setConfigState] = useState(initialConfig);
    setConfig = setConfigState;
    editor = useJsonConfigEditor({
      apiBase: "http://localhost:10100",
      config,
      notify,
      fetchConfig: async () => {},
      fetchProviderQuotas: async () => {},
      onSaved: () => {},
      t: (key: string) => key,
    });
    return null;
  }

  await act(async () => {
    root = createRoot(container);
    root.render(<Harness />);
  });
  return {
    root,
    getEditor: () => editor,
    setConfig,
    notify,
  };
}

test("save diffs against the editor-open baseline rather than newer polled config", async () => {
  const initial = providerConfig({
    primary: {
      adapter: "openai-chat",
      baseUrl: "https://api.example.test/v1",
      defaultModel: "model-a",
    },
  });
  initial.configRevision = "rev-1";
  const { root, getEditor, setConfig } = await renderHarness(initial);
  try {
    await act(async () => {
      getEditor().openJsonEditor();
    });

    const withConcurrentAddition = providerConfig({
      primary: initial.providers.primary,
      secondary: {
        adapter: "openai-chat",
        baseUrl: "https://secondary.example.test/v1",
      },
    });
    await act(async () => {
      setConfig(withConcurrentAddition);
    });

    const edited = structuredClone(initial);
    edited.providers.primary.note = "intentional edit";
    await act(async () => {
      getEditor().setDraft(JSON.stringify(edited, null, 2));
    });

    let requestBody = "";
    globalThis.fetch = (async (_input, init) => {
      requestBody = String(init?.body ?? "");
      return Response.json({ ok: true });
    }) as typeof fetch;

    let saved: boolean | undefined;
    await act(async () => {
      saved = await getEditor().saveConfig();
    });

    expect(saved).toBe(true);
    expect(JSON.parse(requestBody)).toEqual({
      providers: { primary: { note: "intentional edit" } },
      baseConfigRevision: "rev-1",
    });
    expect(JSON.parse(requestBody).providers.secondary).toBeUndefined();
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("save rejects a valid non-object JSON document instead of reporting success", async () => {
  const initial = providerConfig({
    primary: {
      adapter: "openai-chat",
      baseUrl: "https://api.example.test/v1",
    },
  });
  const { root, getEditor } = await renderHarness(initial);
  try {
    await act(async () => {
      getEditor().openJsonEditor();
      getEditor().setDraft("[]");
    });

    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return Response.json({ ok: true });
    }) as typeof fetch;

    let saved: boolean | undefined;
    await act(async () => {
      saved = await getEditor().saveConfig();
    });

    expect(saved).toBe(false);
    expect(fetchCalled).toBe(false);
    expect(getEditor().jsonEditorOpen).toBe(true);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("save reports a network failure as save failure rather than invalid JSON", async () => {
  const initial = providerConfig({
    primary: {
      adapter: "openai-chat",
      baseUrl: "https://api.example.test/v1",
    },
  });
  const { root, getEditor, notify } = await renderHarness(initial);
  try {
    await act(async () => {
      getEditor().openJsonEditor();
    });

    globalThis.fetch = (async () => {
      throw new TypeError("network unavailable");
    }) as typeof fetch;

    let saved: boolean | undefined;
    await act(async () => {
      saved = await getEditor().saveConfig();
    });

    expect(saved).toBe(false);
    expect(notify).toHaveBeenCalledWith("prov.saveFailed", false);
    expect(notify).not.toHaveBeenCalledWith("prov.invalidJson", false);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("save ignores a second invocation while the first PATCH is still in flight", async () => {
  const initial = providerConfig({
    primary: {
      adapter: "openai-chat",
      baseUrl: "https://api.example.test/v1",
    },
  });
  const { root, getEditor } = await renderHarness(initial);
  try {
    await act(async () => {
      getEditor().openJsonEditor();
    });

    let fetchCalls = 0;
    let finishFetch!: (response: Response) => void;
    const fetchGate = new Promise<Response>((resolve) => {
      finishFetch = resolve;
    });
    globalThis.fetch = (async () => {
      fetchCalls++;
      return await fetchGate;
    }) as typeof fetch;

    let firstSave!: Promise<boolean>;
    let secondSave!: Promise<boolean>;
    await act(async () => {
      firstSave = getEditor().saveConfig();
      secondSave = getEditor().saveConfig();
    });

    let firstResult: boolean | undefined;
    let secondResult: boolean | undefined;
    await act(async () => {
      finishFetch(new Response("{}", { status: 200 }));
      [firstResult, secondResult] = await Promise.all([firstSave, secondSave]);
    });
    expect(firstResult).toBe(true);
    expect(secondResult).toBe(false);
    expect(fetchCalls).toBe(1);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("save can use the config-initialized baseline before the editor is opened", async () => {
  const initial = providerConfig({
    primary: {
      adapter: "openai-chat",
      baseUrl: "https://api.example.test/v1",
    },
  });
  const { root, getEditor, notify } = await renderHarness(initial);
  try {
    const edited = structuredClone(initial);
    edited.providers.primary.note = "direct save";
    await act(async () => {
      getEditor().setDraft(JSON.stringify(edited, null, 2));
    });

    globalThis.fetch = (async () =>
      Response.json({ ok: true })) as typeof fetch;
    let saved: boolean | undefined;
    await act(async () => {
      saved = await getEditor().saveConfig();
    });

    expect(saved).toBe(true);
    expect(notify).not.toHaveBeenCalledWith("prov.invalidJson", false);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("discard during an in-flight save does not report concurrent edits", async () => {
  const initial = providerConfig({
    primary: {
      adapter: "openai-chat",
      baseUrl: "https://api.example.test/v1",
    },
  });
  initial.configRevision = "rev-1";
  const { root, getEditor, notify } = await renderHarness(initial);
  try {
    await act(async () => {
      getEditor().openJsonEditor();
    });
    const submitted = structuredClone(initial);
    submitted.providers.primary.note = "submitted edit";
    await act(async () => {
      getEditor().setDraft(JSON.stringify(submitted, null, 2));
    });

    let finishFetch!: (response: Response) => void;
    const fetchGate = new Promise<Response>((resolve) => {
      finishFetch = resolve;
    });
    globalThis.fetch = (async () => await fetchGate) as typeof fetch;

    let savePromise!: Promise<boolean>;
    await act(async () => {
      savePromise = getEditor().saveConfig();
    });
    await act(async () => {
      getEditor().discardJsonEditor();
    });
    const updated = structuredClone(submitted);
    updated.configRevision = "rev-2";
    let saved: boolean | undefined;
    await act(async () => {
      finishFetch(Response.json(updated));
      saved = await savePromise;
    });

    expect(saved).toBe(true);
    expect(getEditor().jsonEditorOpen).toBe(false);
    expect(notify).toHaveBeenCalledWith("prov.saved", true);
    expect(notify).not.toHaveBeenCalledWith("prov.savedConcurrentEdits", true);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("successful save preserves edits typed while the PATCH is in flight", async () => {
  const initial = providerConfig({
    primary: {
      adapter: "openai-chat",
      baseUrl: "https://api.example.test/v1",
    },
  });
  const { root, getEditor, notify } = await renderHarness(initial);
  try {
    await act(async () => {
      getEditor().openJsonEditor();
    });
    const submitted = structuredClone(initial);
    submitted.providers.primary.note = "submitted edit";
    await act(async () => {
      getEditor().setDraft(JSON.stringify(submitted, null, 2));
    });

    let finishFetch!: (response: Response) => void;
    const fetchGate = new Promise<Response>((resolve) => {
      finishFetch = resolve;
    });
    globalThis.fetch = (async () => await fetchGate) as typeof fetch;

    let savePromise!: Promise<boolean>;
    await act(async () => {
      savePromise = getEditor().saveConfig();
    });
    const newer = structuredClone(submitted);
    newer.providers.primary.note = "newer unsent edit";
    const newerDraft = JSON.stringify(newer, null, 2);
    await act(async () => {
      getEditor().setDraft(newerDraft);
    });
    await act(async () => {
      finishFetch(Response.json({ ok: true }));
      await savePromise;
    });

    expect(getEditor().jsonEditorOpen).toBe(true);
    expect(getEditor().draft).toBe(newerDraft);
    expect(getEditor().jsonIsDirty).toBe(true);
    expect(notify).toHaveBeenCalledWith("prov.savedConcurrentEdits", true);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});
