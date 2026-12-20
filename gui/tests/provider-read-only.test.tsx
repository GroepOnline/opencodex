import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ProviderDetails from "../src/components/provider-workspace/ProviderDetails";
import ProviderModels from "../src/components/provider-workspace/ProviderModels";
import ProviderSettings from "../src/components/provider-workspace/ProviderSettings";
import ProviderWorkspaceShell from "../src/components/provider-workspace/ProviderWorkspaceShell";
import type { ProviderAuthHandlers } from "../src/components/provider-workspace/types";
import type { CodexAccountPoolController } from "../src/hooks/useCodexAccountPool";
import { LanguageProvider } from "../src/i18n/provider";
import { seedDicts } from "./helpers/locales";

await seedDicts();

function renderMarkup(children: ReactNode): string {
  const window = new Window();
  const previousNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  const previousStorage = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { language: "en-US" },
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: window.localStorage,
  });
  try {
    return renderToStaticMarkup(
      <LanguageProvider>{children}</LanguageProvider>,
    );
  } finally {
    if (previousNavigator)
      Object.defineProperty(globalThis, "navigator", previousNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
    if (previousStorage)
      Object.defineProperty(globalThis, "localStorage", previousStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
}

function parse(html: string): Document {
  const window = new Window();
  window.document.body.innerHTML = html;
  return window.document;
}

const oauthItem = {
  name: "anthropic",
  adapter: "anthropic",
  baseUrl: "https://api.anthropic.com",
  authMode: "oauth",
};

const noop = () => undefined;

const mutationHandlers: ProviderAuthHandlers = {
  onLogin: noop,
  onLogout: noop,
  onReauth: noop,
  onSwitchAccount: noop,
  onRemoveAccount: noop,
  onAddApiKey: async () => true,
  onSwitchApiKey: noop,
  onRemoveApiKey: noop,
  onEditAlias: noop,
};

function providerDetail(readOnly: boolean) {
  return (
    <ProviderDetails
      item={oauthItem}
      availableModels={[]}
      hasLiveModels={false}
      selectedModels={[]}
      onDeselect={noop}
      apiBase="http://localhost"
      oauth={{ loggedIn: true, email: "fixture@example.com" }}
      accounts={[
        { id: "acct-fixture", email: "fixture@example.com", active: true },
      ]}
      accountLoadState="ready"
      authHandlers={mutationHandlers}
      readOnly={readOnly}
      onRemoveProvider={noop}
      onSetDisabled={noop}
      onUpdateProvider={async () => ({ ok: true })}
    />
  );
}

test("read-only provider details hide mutation controls that editable details expose", () => {
  const readOnlyHtml = renderMarkup(providerDetail(true));
  const editableHtml = renderMarkup(providerDetail(false));

  for (const copy of [
    "Fetch models",
    "Remove provider",
    "Enabled",
    "Logout",
    "Login",
    "Re-authenticate",
  ]) {
    expect(readOnlyHtml).not.toContain(copy);
  }
  expect(editableHtml).toContain("Fetch models");
  expect(editableHtml).toContain("Remove provider");
  expect(editableHtml).toContain("Enabled");
  expect(editableHtml).toContain("Logout");
  expect(readOnlyHtml).toContain("fixture@example.com");
});

test("read-only API-key surface hides key mutation controls", () => {
  const detail = (readOnly: boolean) => (
    <ProviderDetails
      item={{
        name: "fixture-key",
        adapter: "openai-chat",
        baseUrl: "https://api.example.test/v1",
        authMode: "key",
        hasApiKey: true,
      }}
      availableModels={[]}
      hasLiveModels={false}
      selectedModels={[]}
      onDeselect={noop}
      apiBase="http://localhost"
      keys={[{ id: "key-fixture", masked: "sk-…ture", active: true }]}
      accountLoadState="ready"
      authHandlers={mutationHandlers}
      readOnly={readOnly}
    />
  );
  const readOnlyHtml = renderMarkup(detail(true));
  const editableHtml = renderMarkup(detail(false));

  expect(readOnlyHtml).toContain("sk-…ture");
  expect(readOnlyHtml).not.toContain("Add API key");
  expect(readOnlyHtml).not.toContain("Edit alias");
  expect(editableHtml).toContain("Add API key");
  expect(editableHtml).toContain("Edit alias");
});

test("read-only provider settings render as one disabled fieldset", () => {
  const html = renderMarkup(
    <ProviderSettings
      item={{
        name: "local",
        adapter: "openai-chat",
        baseUrl: "http://localhost:11434/v1",
        authMode: "local",
      }}
      readOnly
      onUpdateProvider={async () => ({ ok: true })}
    />,
  );
  const fieldset = parse(html).querySelector("fieldset");

  expect(fieldset).not.toBeNull();
  expect(fieldset?.hasAttribute("disabled")).toBe(true);
});

test("read-only provider models keep search/copy visible but hide catalog mutations", () => {
  const html = renderMarkup(
    <ProviderModels
      item={{
        name: "local",
        adapter: "openai-chat",
        baseUrl: "http://localhost:11434/v1",
        authMode: "local",
      }}
      apiBase="http://localhost"
      availableModels={["model-a"]}
      hasLiveModels
      selectedModels={["model-a"]}
      readOnly
    />,
  );
  const document = parse(html);

  expect(html).toContain("Filter models");
  expect(html).not.toContain("Add custom model");
  expect(html).not.toContain("All on");
  expect(html).not.toContain("All off");
  expect(html).not.toContain("Fetch models");
  expect(document.querySelector(".switch")?.hasAttribute("disabled")).toBe(
    true,
  );
  expect(document.querySelector(".pws-model-chip-main")).not.toBeNull();
});

test("read-only Codex provider details render the connected Codex account pool without mutation controls", () => {
  const codexController: CodexAccountPoolController = {
    accounts: [
      {
        id: "codex-main",
        email: "main@example.com",
        alias: "Primary Codex",
        plan: "plus",
        isMain: true,
        paused: false,
        hasCredential: true,
        quota: null,
      },
      {
        id: "codex-extra",
        email: "pool@example.com",
        plan: "pro",
        isMain: false,
        paused: true,
        hasCredential: true,
        quota: null,
      },
    ],
    activeId: "__main__",
    loadState: "ready",
    switchingId: null,
    pauseUpdatingId: null,
    pausingExhausted: false,
    activeNeedsReauth: false,
    load: async () => true,
    switchAccount: async () => ({ ok: true, activeId: "__main__" }),
    setAccountPaused: async () => ({ ok: true }),
    pauseExhaustedAccounts: async () => ({ ok: true, pausedCount: 0 }),
    saveAlias: async () => ({ ok: true }),
    removeAccount: async () => ({ ok: true }),
    syncAfterAccountAdded: async () => ({ ok: true }),
    pauseRefresh: () => ({ __brand: "codex-pool-pause" }),
    resumeRefresh: noop,
    subscribeLoadObserver: () => noop,
    readLastThreshold: () => undefined,
    readLastActive: () => undefined,
  };

  const html = renderMarkup(
    <ProviderDetails
      item={{
        name: "openai",
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
      }}
      availableModels={[]}
      hasLiveModels={false}
      selectedModels={[]}
      onDeselect={noop}
      apiBase="http://localhost"
      accounts={[]}
      accountLoadState="ready"
      authHandlers={mutationHandlers}
      codexController={codexController}
      readOnly
    />,
  );

  expect(html).toContain("Primary Codex");
  expect(html).toContain("main@example.com");
  expect(html).toContain("pool@example.com");
  expect(html).toContain("plus");
  expect(html).toContain("pro");
  expect(html).not.toContain("No accounts connected");
  expect(html).not.toContain("Add account");
  expect(html).not.toContain("Remove provider");
});

test("read-only OAuth panel omits not-logged-in status while accounts are still loading", () => {
  const html = renderMarkup(
    <ProviderDetails
      item={oauthItem}
      availableModels={[]}
      hasLiveModels={false}
      selectedModels={[]}
      onDeselect={noop}
      apiBase="http://localhost"
      accounts={[]}
      accountLoadState="loading"
      authHandlers={mutationHandlers}
      readOnly
    />,
  );

  expect(html).toContain("Loading accounts");
  expect(html).not.toContain("Not logged in");
});

test("read-only OAuth panel renders ordinal labels for accounts without alias or email", () => {
  const html = renderMarkup(
    <ProviderDetails
      item={oauthItem}
      availableModels={[]}
      hasLiveModels={false}
      selectedModels={[]}
      onDeselect={noop}
      apiBase="http://localhost"
      accounts={[
        { id: "acct-1", active: true },
        { id: "acct-2", active: false },
      ]}
      accountLoadState="ready"
      authHandlers={mutationHandlers}
      readOnly
    />,
  );

  expect(html).toContain("Account 1");
  expect(html).toContain("Account 2");
});

test("provider empty state hides add-provider tiles when no add handler exists", () => {
  const html = renderMarkup(
    <ProviderWorkspaceShell
      providers={{}}
      apiBase="http://localhost"
      defaultProvider=""
      selectedName={null}
      onSelect={noop}
    />,
  );

  expect(html).toContain("Connect your first provider");
  expect(html).not.toContain("Browse free providers");
  expect(html).not.toContain("Connect an account");
  expect(html).not.toContain("Add a custom endpoint");
});
