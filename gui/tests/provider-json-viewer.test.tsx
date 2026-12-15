import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { useT } from "../src/i18n/shared";
import {
  useJsonConfigEditor,
  type Config,
} from "../src/hooks/useJsonConfigEditor";
import ProviderWorkspaceShell from "../src/components/provider-workspace/ProviderWorkspaceShell";
import type { WorkspaceProvider } from "../src/provider-workspace/catalog";
import { seedDicts } from "./helpers/locales";

await seedDicts();

const globals = [
  "document",
  "window",
  "navigator",
  "localStorage",
  "sessionStorage",
  "fetch",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

let previous: Record<(typeof globals)[number], unknown>;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;
let clipboardWrites: string[] = [];

const SAMPLE_CONFIG: Config = {
  port: 4000,
  defaultProvider: "openai",
  providers: {
    openai: {
      adapter: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      hasApiKey: true,
      credentialSource: "vault",
      defaultModel: "gpt-4.1",
    },
    ollama: {
      adapter: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      hasApiKey: false,
      defaultModel: "llama3.2",
      disabled: true,
    },
  },
};

function useClipboard(mode: "ok" | "reject" | "missing") {
  clipboardWrites = [];
  if (mode === "missing") {
    Object.defineProperty(win.navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    return;
  }
  Object.defineProperty(win.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        if (mode === "reject") throw new Error("Permission denied");
        clipboardWrites.push(text);
      },
    },
  });
}

function Harness({ config }: { config: Config }) {
  const t = useT();
  const viewer = useJsonConfigEditor({
    config,
    t: t as unknown as Parameters<typeof useJsonConfigEditor>[0]["t"],
  });
  return (
    <ProviderWorkspaceShell
      providers={config.providers as Record<string, WorkspaceProvider>}
      apiBase=""
      defaultProvider={config.defaultProvider}
      selectedName={null}
      onSelect={() => {}}
      onAddProvider={() => {}}
      onEditConfig={viewer.openJsonEditor}
      jsonEditor={{
        open: viewer.jsonEditorOpen,
        json: viewer.json,
        message: viewer.jsonMessage,
        onCopy: viewer.copyJson,
        onDownload: viewer.downloadJson,
        onClose: viewer.closeJsonEditor,
      }}
    />
  );
}

beforeEach(() => {
  previous = Object.fromEntries(
    globals.map((k) => [k, Reflect.get(globalThis, k)]),
  ) as typeof previous;
  win = new Window({ url: "http://127.0.0.1:10100/" });
  Object.defineProperty(win.navigator, "language", {
    configurable: true,
    value: "en-US",
  });
  Object.defineProperty(win.document, "execCommand", {
    configurable: true,
    value: undefined,
  });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
    sessionStorage: { configurable: true, value: win.sessionStorage },
    fetch: {
      configurable: true,
      value: async () =>
        new Response(JSON.stringify({ providers: [], models: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    },
  });
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  useClipboard("ok");
  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(host as never);
});

afterEach(async () => {
  if (root) {
    const current = root;
    await act(async () => {
      current.unmount();
    });
    root = null;
  }
  for (const key of globals) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: previous[key],
    });
  }
  await win.happyDOM?.close?.();
});

async function mountHarness(config: Config = SAMPLE_CONFIG) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root ??= createRoot(host);
    root.render(
      <LanguageProvider>
        <Harness config={config} />
      </LanguageProvider>,
    );
  });
}

function findButtonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll("button")).find(
    (btn) => btn.textContent?.trim() === text,
  ) as HTMLButtonElement | undefined;
}

test("View JSON opens read-only viewer with formatted JSON, no Save/Restore, and returns focus on Close", async () => {
  await mountHarness();

  const viewBtn = findButtonByText("View JSON");
  expect(viewBtn).toBeTruthy();
  expect(findButtonByText("Edit JSON")).toBeUndefined();

  await act(async () => {
    viewBtn!.click();
  });

  const heading = host.querySelector(
    "#pwi-json-panel-title",
  ) as HTMLElement | null;
  expect(heading).toBeTruthy();
  expect(win.document.activeElement).toBe(heading);

  expect(host.querySelector("textarea")).toBeNull();
  expect(findButtonByText("Save")).toBeUndefined();
  expect(findButtonByText("Restore")).toBeUndefined();
  expect(findButtonByText("Copy JSON")).toBeTruthy();
  expect(findButtonByText("Download JSON")).toBeTruthy();
  expect(findButtonByText("Close")).toBeTruthy();

  const notice = host.querySelector(".pwi-json-panel-desc");
  expect(notice?.textContent).toContain("API keys are hidden");
  expect(notice?.textContent).toContain("Settings tab");

  const pre = host.querySelector("pre.pwi-json-code");
  expect(pre?.textContent).toBe(JSON.stringify(SAMPLE_CONFIG, null, 2));

  await act(async () => {
    findButtonByText("Close")!.click();
  });

  expect(host.querySelector("#pwi-json-panel-title")).toBeNull();
  expect(host.textContent).not.toContain("Unsaved changes");
  const restoredViewBtn = findButtonByText("View JSON");
  expect(restoredViewBtn).toBeTruthy();
  expect(win.document.activeElement).toBe(restoredViewBtn);
});

test("Copy JSON writes formatted JSON and shows inline confirmation", async () => {
  await mountHarness();

  await act(async () => {
    findButtonByText("View JSON")!.click();
  });

  await act(async () => {
    findButtonByText("Copy JSON")!.click();
  });

  expect(clipboardWrites).toEqual([JSON.stringify(SAMPLE_CONFIG, null, 2)]);
  const msg = host.querySelector(".pwi-json-msg");
  expect(msg?.textContent).toContain(
    "Copied redacted config JSON to clipboard.",
  );
  expect(msg?.className).toContain("pwi-settings-msg--ok");
});

test("Clipboard failure shows plain-language inline error instead of invalid JSON", async () => {
  useClipboard("reject");
  await mountHarness();

  await act(async () => {
    findButtonByText("View JSON")!.click();
  });

  await act(async () => {
    findButtonByText("Copy JSON")!.click();
  });

  const msg = host.querySelector(".pwi-json-msg");
  expect(msg?.textContent).toContain("Could not copy to clipboard");
  expect(msg?.textContent?.toLowerCase()).not.toContain("invalid json");
  expect(msg?.className).toContain("pwi-settings-msg--err");
});

test("Download JSON creates a formatted JSON blob download and revokes its URL", async () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let createdBlob: Blob | null = null;
  let revokedUrl: string | null = null;
  let clickedDownload: { href: string; download: string } | null = null;

  URL.createObjectURL = ((blob: Blob) => {
    createdBlob = blob;
    return "blob:opencodex-config-snapshot";
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    revokedUrl = url;
  }) as typeof URL.revokeObjectURL;

  const origCreateElement = win.document.createElement.bind(win.document);
  win.document.createElement = ((tagName: string) => {
    const el = origCreateElement(tagName);
    if (tagName.toLowerCase() === "a") {
      (el as unknown as HTMLAnchorElement).click = () => {
        clickedDownload = {
          href: (el as unknown as HTMLAnchorElement).href,
          download: (el as unknown as HTMLAnchorElement).download,
        };
      };
    }
    return el;
  }) as typeof win.document.createElement;

  try {
    await mountHarness();

    await act(async () => {
      findButtonByText("View JSON")!.click();
    });

    await act(async () => {
      findButtonByText("Download JSON")!.click();
    });

    expect(createdBlob).toBeTruthy();
    expect(await createdBlob!.text()).toBe(
      JSON.stringify(SAMPLE_CONFIG, null, 2),
    );
    expect(clickedDownload).toEqual({
      href: "blob:opencodex-config-snapshot",
      download: "opencodex-providers-config.json",
    });
    expect(revokedUrl).toBe("blob:opencodex-config-snapshot");
  } finally {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});

test("No client code in gui/src sends PUT /api/config", () => {
  const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry)) files.push(full);
    }
  };
  walk(srcRoot);

  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const putConfigMatch = content.match(
      /\/api\/config[\s\S]{0,160}method\s*:\s*["']PUT["']|method\s*:\s*["']PUT["'][\s\S]{0,160}\/api\/config/,
    );
    expect(putConfigMatch).toBeNull();
  }
});
