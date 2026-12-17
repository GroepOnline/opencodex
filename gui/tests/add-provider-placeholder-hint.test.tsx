import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { AddProviderFormPane } from "../src/components/add-provider-form-pane";
import type { CatalogPreset } from "../src/components/provider-catalog/provider-presets";
import type { ProviderPayloadForm } from "../src/provider-payload";
import { seedDicts } from "./helpers/locales";

await seedDicts();

const GLOBALS = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

let previous: Map<(typeof GLOBALS)[number], PropertyDescriptor | undefined>;
let win: Window;
let host: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  previous = new Map(
    GLOBALS.map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  win = new Window({ url: "http://localhost/" });
  win.localStorage.setItem("ocx-lang", "en");
  for (const key of GLOBALS) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : Reflect.get(win, key),
    });
  }
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(async () => {
  if (root) {
    const current = root;
    await act(async () => {
      current.unmount();
    });
    root = null;
  }
  host.remove();
  await win.happyDOM.close();
  for (const key of GLOBALS) {
    const descriptor = previous.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function preset(overrides: Partial<CatalogPreset> = {}): CatalogPreset {
  return {
    id: "cloudflare-workers-ai",
    label: "Cloudflare Workers AI",
    adapter: "openai-chat",
    baseUrl: "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1",
    auth: "key",
    ...overrides,
  };
}

function form(baseUrl: string): ProviderPayloadForm {
  return {
    name: "Cloudflare Workers AI",
    adapter: "openai-chat",
    baseUrl,
    authMode: "key",
    apiKey: "",
    defaultModel: "",
  };
}

async function mountPane(candidate: CatalogPreset, baseUrl: string) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <AddProviderFormPane
          preset={candidate}
          form={form(baseUrl)}
          endpointChoice=""
          error=""
          saving={false}
          dup={false}
          isCustom={false}
          isLocal={false}
          isReservedForward={false}
          presetDescription={() => undefined}
          onFormChange={() => {}}
          onEndpointChoiceChange={() => {}}
          onSubmit={() => {}}
          onUseOauthLogin={() => {}}
          onBack={() => {}}
        />
      </LanguageProvider>,
    );
  });
}

function hintElement(): HTMLElement | null {
  return (
    Array.from(host.querySelectorAll<HTMLElement>("div")).find((node) =>
      (node.textContent ?? "").includes("Replace the {placeholder}"),
    ) ?? null
  );
}

test("shows the base-url placeholder warning without requiring a setup-guide note", async () => {
  await mountPane(
    preset(),
    "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1",
  );

  expect(host.querySelector("details")).toBeNull();
  expect(hintElement()).not.toBeNull();
});

test("keeps the placeholder warning outside the collapsible setup guide", async () => {
  await mountPane(
    preset({
      dashboardUrl: "https://dash.cloudflare.com/",
      note: "Workers AI requires an account-scoped API token.",
    }),
    "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1",
  );

  const hint = hintElement();
  expect(hint).not.toBeNull();
  expect(hint!.closest("details")).toBeNull();
});

test("hides the placeholder warning once the account placeholder is resolved", async () => {
  await mountPane(
    preset(),
    "https://api.cloudflare.com/client/v4/accounts/account123/ai/v1",
  );

  expect(hintElement()).toBeNull();
});
