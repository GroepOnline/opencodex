import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { useT } from "../src/i18n/shared";
import AddProviderModal from "../src/components/AddProviderModal";
import { AddProviderOAuthPane } from "../src/components/add-provider-oauth-pane";
import ProviderAuthPanel from "../src/components/provider-workspace/ProviderAuthPanel";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";
import type { ProviderAuthHandlers } from "../src/components/provider-workspace/types";
import {
  OAUTH_LOGIN_POLL_INTERVAL_MS,
  useOAuthLoginSession,
} from "../src/hooks/useOAuthLoginSession";
import { useProvidersOAuth } from "../src/pages/use-providers-oauth";
import type { OAuthAccount, OAuthStatus } from "../src/pages/providers-shared";

import { seedDicts } from "./helpers/locales";

await seedDicts();

const globals = [
  "document",
  "window",
  "navigator",
  "localStorage",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

let previous: Record<(typeof globals)[number], unknown>;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;
let originalFetch: typeof globalThis.fetch;
let clipboardWrites: string[] = [];

const PRESETS = [
  {
    id: "github-copilot",
    label: "GitHub Copilot",
    adapter: "openai-chat",
    baseUrl: "https://api.githubcopilot.com",
    auth: "oauth",
    oauthProvider: "github-copilot",
  },
  {
    id: "kimi",
    label: "Kimi",
    adapter: "openai-chat",
    baseUrl: "https://api.moonshot.ai/v1",
    auth: "oauth",
    oauthProvider: "kimi",
  },
  {
    id: "kiro",
    label: "Kiro",
    adapter: "openai-chat",
    baseUrl: "https://codewhisperer.us-east-1.amazonaws.com",
    auth: "oauth",
    oauthProvider: "kiro",
  },
];

beforeEach(() => {
  previous = Object.fromEntries(
    globals.map((k) => [k, Reflect.get(globalThis, k)]),
  ) as typeof previous;
  originalFetch = globalThis.fetch;
  win = new Window({ url: "http://localhost/" });
  Object.defineProperty(win.navigator, "language", {
    configurable: true,
    value: "en-US",
  });
  clipboardWrites = [];
  Object.defineProperty(win.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        clipboardWrites.push(text);
      },
    },
  });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
  });
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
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
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: originalFetch,
  });
  await win.happyDOM?.close?.();
});

async function flush(ms = 30) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

function clickButton(fragment: string) {
  const el = Array.from(host.querySelectorAll("button, [role='button']")).find(
    (node) => (node.textContent ?? "").includes(fragment),
  );
  expect(el).toBeTruthy();
  (el as HTMLElement).dispatchEvent(
    new win.MouseEvent("click", { bubbles: true }),
  );
}

async function startGithubCopilotLogin() {
  await act(async () => {
    clickButton("Log in with GitHub Copilot");
  });
  await flush();
  const checkbox = host.querySelector(
    "input[type='checkbox']",
  ) as HTMLInputElement | null;
  if (checkbox) {
    await act(async () => {
      checkbox.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    });
    await flush(10);
    await act(async () => {
      clickButton("Continue with OAuth");
    });
    await flush();
  }
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    win.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new win.Event("input", { bubbles: true }));
}

function installStatefulOAuthFetch(options: {
  loginResponses: Record<
    string,
    { url?: string; instructions?: string; deviceCode?: string }
  >;
  statusResponse?: () => Record<string, unknown>;
  codeHandler?: (body: { provider?: string; input?: string }) => Response;
}) {
  const activeProviders = new Set<string>();
  const cancelCalls: string[] = [];
  const loginCalls: Array<{
    provider?: string;
    addAccount?: boolean;
    accountId?: string;
    reauth?: boolean;
  }> = [];
  const codeCalls: Array<{ provider?: string; input?: string }> = [];

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/oauth/providers") {
        return Response.json({
          providers: ["github-copilot", "kimi", "kiro", "anthropic"],
        });
      }
      if (url.pathname === "/api/provider-presets") {
        return Response.json({ providers: PRESETS });
      }
      if (url.pathname === "/api/usage") {
        return Response.json({ providers: [] });
      }
      if (url.pathname === "/api/oauth/login" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          provider?: string;
          addAccount?: boolean;
          accountId?: string;
          reauth?: boolean;
        };
        loginCalls.push(body);
        const provider = body.provider ?? "";
        if (activeProviders.has(provider)) {
          return Response.json(
            { error: "Login already in progress" },
            { status: 409 },
          );
        }
        activeProviders.add(provider);
        return Response.json(options.loginResponses[provider] ?? {});
      }
      if (url.pathname === "/api/oauth/login/cancel" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          provider?: string;
        };
        const provider = body.provider ?? "";
        cancelCalls.push(provider);
        activeProviders.delete(provider);
        return Response.json({ ok: true, cancelled: true });
      }
      if (url.pathname === "/api/oauth/login/code" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          provider?: string;
          input?: string;
        };
        codeCalls.push(body);
        if (options.codeHandler) return options.codeHandler(body);
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/oauth/status" && method === "GET") {
        const provider = url.searchParams.get("provider") ?? "";
        const payload = options.statusResponse
          ? options.statusResponse()
          : { loggedIn: false };
        if (payload.done === true || payload.loggedIn === true) {
          activeProviders.delete(provider);
        }
        return Response.json(payload);
      }
      return Response.json({});
    },
  });

  return { activeProviders, cancelCalls, loginCalls, codeCalls };
}

const noop = () => undefined;
const asyncNoop = async () => undefined;

async function mountAddModal(
  onClose: () => void = noop,
  onAdded: (n: string) => void = noop,
) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <AddProviderModal
          apiBase=""
          existingNames={[]}
          initialTier="paid"
          onClose={onClose}
          onAdded={onAdded}
        />
      </LanguageProvider>,
    );
  });
  await flush(40);
}

test("GitHub Copilot onboarding renders instructions, copyable deviceCode, LoginUrlBlock, manual paste, and Cancel", async () => {
  const { cancelCalls } = installStatefulOAuthFetch({
    loginResponses: {
      "github-copilot": {
        url: "https://github.com/login/device",
        instructions: "Enter code: ABCD-1234",
        deviceCode: "ABCD-1234",
      },
    },
  });

  await mountAddModal();
  await act(async () => {
    clickButton("GitHub Copilot");
  });
  await flush();
  await startGithubCopilotLogin();

  expect(host.textContent).toContain("Enter code: ABCD-1234");
  expect(host.querySelector(".pwi-device-code")?.textContent).toBe("ABCD-1234");
  expect(host.querySelector(".login-url-block-text")?.textContent).toBe(
    "https://github.com/login/device",
  );
  expect(
    host.querySelector("input[placeholder='Paste redirect URL or code']"),
  ).toBeTruthy();

  const copyCodeBtn = host.querySelector(
    ".pwi-device-code-wrap button",
  ) as HTMLButtonElement;
  expect(copyCodeBtn).toBeTruthy();
  await act(async () => {
    copyCodeBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(clipboardWrites).toEqual(["ABCD-1234"]);
  expect(host.textContent).toContain("Code copied");

  await act(async () => {
    clickButton("Cancel");
  });
  await flush();
  expect(cancelCalls).toEqual(["github-copilot"]);
  expect(host.textContent).toContain("Log in with GitHub Copilot");

  // Retrying immediately succeeds without HTTP 409.
  await startGithubCopilotLogin();
  expect(host.querySelector(".pwi-device-code")?.textContent).toBe("ABCD-1234");
});

test("Kimi onboarding preserves instructions when url is truthy", async () => {
  installStatefulOAuthFetch({
    loginResponses: {
      kimi: {
        url: "https://auth.kimi.test/verify?user_code=KIMI-8888",
        instructions: "Enter code: KIMI-8888",
      },
    },
  });

  await mountAddModal();
  await act(async () => {
    clickButton("Kimi");
  });
  await flush();
  await act(async () => {
    clickButton("Log in with Kimi");
  });
  await flush();

  expect(host.textContent).toContain("Enter code: KIMI-8888");
  expect(host.querySelector(".login-url-block-text")?.textContent).toBe(
    "https://auth.kimi.test/verify?user_code=KIMI-8888",
  );
});

test("AddProviderModal cancels active server login on Back, API-key switch, modal close, unmount, and poll timeout", async () => {
  const { cancelCalls } = installStatefulOAuthFetch({
    loginResponses: {
      "github-copilot": {
        url: "https://github.com/login/device",
        instructions: "Enter code: RETRY-1",
        deviceCode: "RETRY-1",
      },
    },
  });

  let closedCount = 0;
  await mountAddModal(() => {
    closedCount += 1;
  });

  // 1. Back cancels login, allowing immediate retry without 409
  await act(async () => {
    clickButton("GitHub Copilot");
  });
  await flush();
  await startGithubCopilotLogin();
  await act(async () => {
    clickButton("Back");
  });
  await flush();
  expect(cancelCalls).toEqual(["github-copilot"]);

  // 2. Switch to API key cancels login
  await act(async () => {
    clickButton("GitHub Copilot");
  });
  await flush();
  await startGithubCopilotLogin();
  await act(async () => {
    clickButton("Use an API key instead");
  });
  await flush();
  expect(cancelCalls).toEqual(["github-copilot", "github-copilot"]);

  // 3. Close button cancels login
  await act(async () => {
    clickButton("Use OAuth login");
  });
  await flush();
  await startGithubCopilotLogin();
  const closeBtn = host.querySelector(
    "button[aria-label='Close']",
  ) as HTMLButtonElement;
  expect(closeBtn).toBeTruthy();
  await act(async () => {
    closeBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
  });
  await flush();
  expect(closedCount).toBe(1);
  expect(cancelCalls).toEqual([
    "github-copilot",
    "github-copilot",
    "github-copilot",
  ]);

  // 4. Unmount cancels login
  await startGithubCopilotLogin();
  const current = root!;
  root = null;
  await act(async () => {
    current.unmount();
  });
  await flush();
  expect(cancelCalls).toEqual([
    "github-copilot",
    "github-copilot",
    "github-copilot",
    "github-copilot",
  ]);
});

test("AddProviderModal cancels active login on poll timeout and allows immediate retry", async () => {
  const { cancelCalls } = installStatefulOAuthFetch({
    loginResponses: {
      "github-copilot": {
        url: "https://github.com/login/device",
        instructions: "Enter code: TIME-1",
        deviceCode: "TIME-1",
      },
    },
    statusResponse: () => ({ loggedIn: false }),
  });

  const realSetTimeout = globalThis.setTimeout;
  const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === OAUTH_LOGIN_POLL_INTERVAL_MS) {
      queueMicrotask(() => callback(...args));
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(callback, delay, ...args);
  }) as typeof setTimeout);

  try {
    await mountAddModal();
    await act(async () => {
      clickButton("GitHub Copilot");
    });
    await flush();
    await startGithubCopilotLogin();
    await flush(80);

    expect(cancelCalls).toContain("github-copilot");
    expect(host.textContent).toContain("timed out");
  } finally {
    timeoutSpy.mockRestore();
  }
});

test("manual code submission updates message and status atomically without stale closure", async () => {
  let attempt = 0;
  const { codeCalls } = installStatefulOAuthFetch({
    loginResponses: {
      kiro: {
        url: "",
        instructions: "Paste a Kiro access token below.",
      },
    },
    codeHandler: () => {
      attempt += 1;
      if (attempt === 1) {
        return Response.json({ error: "invalid code" }, { status: 409 });
      }
      return Response.json({ ok: true });
    },
  });

  await mountAddModal();
  await act(async () => {
    clickButton("Kiro");
  });
  await flush();
  await act(async () => {
    clickButton("Log in with Kiro");
  });
  await flush();

  const input = host.querySelector(
    "input[placeholder='Paste redirect URL or code']",
  ) as HTMLInputElement;
  expect(input).toBeTruthy();

  // First submission fails -> role="alert" with error text
  await act(async () => {
    setInputValue(input, "bad-token");
  });
  await act(async () => {
    clickButton("Submit");
  });
  await flush();

  const errEl = host.querySelector(".oauth-session-manual-feedback");
  expect(errEl?.getAttribute("role")).toBe("alert");
  expect(errEl?.textContent).toContain("invalid code");
  expect(codeCalls[0]).toMatchObject({ provider: "kiro", input: "bad-token" });
  expect(typeof codeCalls[0]?.flowId).toBe("string");

  // Second submission succeeds -> role="status" with ok text and cleared input
  await act(async () => {
    setInputValue(input, "aoa_valid_token");
  });
  await act(async () => {
    clickButton("Submit");
  });
  await flush();

  const okEl = host.querySelector(".oauth-session-manual-feedback");
  expect(okEl?.getAttribute("role")).toBe("status");
  expect(okEl?.textContent).toContain("Code submitted");
  expect(input.value).toBe("");
  expect(codeCalls[1]).toMatchObject({
    provider: "kiro",
    input: "aoa_valid_token",
  });
  expect(codeCalls[1]?.flowId).toBe(codeCalls[0]?.flowId);
});

test("ProviderAuthPanel renders Kiro instructions, manual token paste, Submit, and Cancel without empty URL block", async () => {
  const { codeCalls } = installStatefulOAuthFetch({
    loginResponses: {},
  });
  const cancelled: string[] = [];
  const item: WorkspaceItem = {
    name: "kiro",
    adapter: "openai-chat",
    baseUrl: "https://codewhisperer.us-east-1.amazonaws.com",
    authMode: "oauth",
  };
  const handlers: ProviderAuthHandlers = {
    onLogin: noop,
    onCancelLogin: (provider) => {
      cancelled.push(provider);
    },
    onLogout: noop,
    onReauth: noop,
    onSwitchAccount: noop,
    onRemoveAccount: noop,
    onAddApiKey: async () => true,
    onSwitchApiKey: noop,
    onRemoveApiKey: noop,
    onEditAlias: noop,
  };

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <ProviderAuthPanel
          item={item}
          apiBase=""
          busy
          loginHint={{
            provider: "kiro",
            url: "",
            instructions:
              "No kiro-cli token found. Paste a Kiro access token below (starts with 'aoa').",
          }}
          authHandlers={handlers}
        />
      </LanguageProvider>,
    );
  });

  expect(host.textContent).toContain("No kiro-cli token found.");
  expect(host.querySelector(".login-url-block")).toBeNull();

  const input = host.querySelector(
    "input[placeholder='Paste redirect URL or code']",
  ) as HTMLInputElement;
  expect(input).toBeTruthy();

  await act(async () => {
    setInputValue(input, "aoa_workspace_token");
  });
  await act(async () => {
    clickButton("Submit");
  });
  await flush();

  expect(codeCalls).toEqual([
    { provider: "kiro", input: "aoa_workspace_token" },
  ]);
  expect(host.textContent).toContain("Code submitted");

  await act(async () => {
    clickButton("Cancel");
  });
  expect(cancelled).toEqual(["kiro"]);
});

test("useProvidersOAuth preserves multi-account add, reauth identity checks, and refreshes on completion", async () => {
  let statusPayload: OAuthStatus & { accounts?: OAuthAccount[] } = {
    loggedIn: true,
    done: true,
    activeAccountId: "acct-2",
    accounts: [
      { id: "acct-1", active: false, needsReauth: false },
      { id: "acct-2", active: true, needsReauth: false },
    ],
  };

  const { loginCalls } = installStatefulOAuthFetch({
    loginResponses: {
      anthropic: { url: "https://claude.ai/oauth/authorize" },
    },
    statusResponse: () => statusPayload as Record<string, unknown>,
  });

  const realSetTimeout = globalThis.setTimeout;
  const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === OAUTH_LOGIN_POLL_INTERVAL_MS) {
      queueMicrotask(() => callback(...args));
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(callback, delay, ...args);
  }) as typeof setTimeout);

  const notifications: Array<{ msg: string; ok: boolean }> = [];
  let configRefreshes = 0;
  let quotaRefreshes = 0;
  let modelRefreshes = 0;
  const accountRefreshes: string[][] = [];
  let hookApi: ReturnType<typeof useProvidersOAuth> | null = null;

  function Harness() {
    const t = useT();
    const [, setStatus] = useState("");
    const [, setOauthStatus] = useState<Record<string, OAuthStatus>>({});
    const api = useProvidersOAuth({
      apiBase: "",
      t,
      accountSets: {
        anthropic: { accounts: [{ id: "acct-1", active: true }] },
      },
      setStatus,
      setOauthStatus,
      notify: (msg, ok) => notifications.push({ msg, ok }),
      fetchConfig: async () => {
        configRefreshes += 1;
      },
      fetchOauth: asyncNoop,
      fetchAccountSets: async (providers) => {
        accountRefreshes.push(providers);
      },
      fetchProviderQuotas: async () => {
        quotaRefreshes += 1;
      },
      bumpModelsRefresh: () => {
        modelRefreshes += 1;
      },
    });
    hookApi = api;
    return null;
  }

  try {
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(host);
      root.render(
        <LanguageProvider>
          <Harness />
        </LanguageProvider>,
      );
    });

    // 1. Multi-account add + targeted reauth succeeds when account exists and needsReauth is false
    await act(async () => {
      await hookApi!.loginOAuth("anthropic", true, "acct-2");
    });

    expect(loginCalls[0]).toMatchObject({
      provider: "anthropic",
      addAccount: true,
      accountId: "acct-2",
      reauth: true,
    });
    expect(typeof loginCalls[0]?.flowId).toBe("string");
    expect(notifications[0]?.ok).toBe(true);
    expect(configRefreshes).toBe(1);
    expect(quotaRefreshes).toBe(1);
    expect(modelRefreshes).toBe(1);
    expect(accountRefreshes).toEqual([["anthropic"]]);

    // 2. Targeted reauth fails when target account still has needsReauth: true
    statusPayload = {
      loggedIn: true,
      done: true,
      activeAccountId: "acct-1",
      accounts: [
        { id: "acct-1", active: true, needsReauth: false },
        { id: "acct-2", active: false, needsReauth: true },
      ],
    };
    await act(async () => {
      await hookApi!.loginOAuth("anthropic", true, "acct-2");
    });
    expect(notifications[1]?.ok).toBe(false);
    expect(notifications[1]?.msg).toContain(
      "Signed-in account did not match the selected account",
    );
    expect(configRefreshes).toBe(1);

    // 3. Add-account login without reauthTargetId succeeds even if active account needsReauth
    statusPayload = {
      loggedIn: true,
      done: true,
      activeAccountId: "acct-1",
      accounts: [
        { id: "acct-1", active: true, needsReauth: true },
        { id: "acct-2", active: false, needsReauth: false },
      ],
    };
    await act(async () => {
      await hookApi!.loginOAuth("anthropic", true);
    });
    expect(notifications[2]?.ok).toBe(true);
    expect(configRefreshes).toBe(2);

    // 4. Ordinary sign-in fails closed when the resulting active account still needs reauth
    statusPayload = {
      loggedIn: true,
      done: true,
      activeAccountId: "acct-1",
      accounts: [
        { id: "acct-1", active: true, needsReauth: true },
        { id: "acct-2", active: false, needsReauth: false },
      ],
    };
    await act(async () => {
      await hookApi!.loginOAuth("anthropic");
    });
    expect(notifications[3]?.ok).toBe(false);
    expect(notifications[3]?.msg).toContain(
      "Signed-in account did not match the selected account",
    );
    expect(configRefreshes).toBe(2);
  } finally {
    timeoutSpy.mockRestore();
  }
});

test("useOAuthLoginSession isolates cancelLogin(other) from active manual code and guards stale submitManualCode finally", async () => {
  const debugLogs: unknown[][] = [];
  const debugSpy = spyOn(console, "debug").mockImplementation((...args) => {
    debugLogs.push(args);
  });

  let resolveFirstCode: ((res: Response) => void) | null = null;
  let resolveSecondCode: ((res: Response) => void) | null = null;
  let codeCallCount = 0;

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/oauth/login" && method === "POST") {
        return Response.json({
          url: "https://example.test/oauth",
          instructions: "Paste code below",
        });
      }
      if (url.pathname === "/api/oauth/login/cancel" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          provider?: string;
        };
        if (body.provider === "other-provider") {
          return Response.json({ error: "not found" }, { status: 404 });
        }
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/oauth/login/code" && method === "POST") {
        codeCallCount += 1;
        if (codeCallCount === 1) {
          return await new Promise<Response>((resolve) => {
            resolveFirstCode = resolve;
          });
        }
        return await new Promise<Response>((resolve) => {
          resolveSecondCode = resolve;
        });
      }
      if (url.pathname === "/api/oauth/status" && method === "GET") {
        return Response.json({ loggedIn: false });
      }
      return Response.json({});
    },
  });

  let sessionApi: ReturnType<typeof useOAuthLoginSession> | null = null;
  function SessionHarness() {
    const t = useT();
    const api = useOAuthLoginSession({ apiBase: "", t });
    sessionApi = api;
    return null;
  }

  try {
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(host);
      root.render(
        <LanguageProvider>
          <SessionHarness />
        </LanguageProvider>,
      );
    });

    // Start login for provider A (kiro)
    act(() => {
      void sessionApi!.startLogin({ provider: "kiro" });
    });
    await flush();

    // User enters manual code for kiro
    await act(async () => {
      sessionApi!.setManualCode("aoa_active_code");
    });

    // Cancelling an unrelated provider must NOT clear kiro's manual code, and logs non-OK cancel
    await act(async () => {
      await sessionApi!.cancelLogin("other-provider");
    });
    expect(sessionApi!.busyProvider).toBe("kiro");
    expect(sessionApi!.manualCode).toBe("aoa_active_code");
    expect(
      debugLogs.some(
        (args) =>
          String(args[0]).includes("cancel login") &&
          args[1] === "other-provider",
      ),
    ).toBe(true);

    // Start first manual code submission (leaves fetch pending)
    act(() => {
      void sessionApi!.submitManualCode("kiro");
    });
    await flush(10);
    expect(sessionApi!.manualCodeBusy).toBe(true);

    // Cancel and restart login for kiro, then start a second manual code submission
    await act(async () => {
      await sessionApi!.cancelLogin("kiro");
    });
    act(() => {
      void sessionApi!.startLogin({ provider: "kiro" });
    });
    await flush();
    await act(async () => {
      sessionApi!.setManualCode("aoa_second_code");
    });
    act(() => {
      void sessionApi!.submitManualCode("kiro");
    });
    await flush(10);
    expect(sessionApi!.manualCodeBusy).toBe(true);

    // Resolving the stale first submission must NOT clear manualCodeBusy of the second
    await act(async () => {
      resolveFirstCode?.(Response.json({ ok: true }));
    });
    await flush(10);
    expect(sessionApi!.manualCodeBusy).toBe(true);

    // Resolving the active second submission clears manualCodeBusy and sets feedback
    await act(async () => {
      resolveSecondCode?.(Response.json({ ok: true }));
    });
    await flush(10);
    expect(sessionApi!.manualCodeBusy).toBe(false);
    expect(sessionApi!.manualCodeFeedback?.ok).toBe(true);
  } finally {
    debugSpy.mockRestore();
  }
});

test("ProviderAuthPanel local manual code submit ignores late responses after provider switch", async () => {
  let resolveCode: ((res: Response) => void) | null = null;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/oauth/login/code" && init?.method === "POST") {
        return await new Promise<Response>((resolve) => {
          resolveCode = resolve;
        });
      }
      return Response.json({});
    },
  });

  const kiroItem: WorkspaceItem = {
    name: "kiro",
    adapter: "openai-chat",
    baseUrl: "https://codewhisperer.us-east-1.amazonaws.com",
    authMode: "oauth",
  };
  const kimiItem: WorkspaceItem = {
    name: "kimi",
    adapter: "openai-chat",
    baseUrl: "https://api.moonshot.ai/v1",
    authMode: "oauth",
  };
  const handlers: ProviderAuthHandlers = {
    onLogin: noop,
    onCancelLogin: noop,
    onLogout: noop,
    onReauth: noop,
    onSwitchAccount: noop,
    onRemoveAccount: noop,
    onAddApiKey: async () => true,
    onSwitchApiKey: noop,
    onRemoveApiKey: noop,
    onEditAlias: noop,
  };

  const { createRoot } = await import("react-dom/client");
  const renderPanel = async (item: WorkspaceItem) => {
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <ProviderAuthPanel
            item={item}
            apiBase=""
            busy
            loginHint={{
              provider: item.name,
              url: "",
              instructions: `Paste code for ${item.name}`,
            }}
            authHandlers={handlers}
          />
        </LanguageProvider>,
      );
    });
  };

  await act(async () => {
    root = createRoot(host);
  });
  await renderPanel(kiroItem);

  const input = host.querySelector(
    "input[placeholder='Paste redirect URL or code']",
  ) as HTMLInputElement;
  await act(async () => {
    setInputValue(input, "aoa_stale_token");
  });
  act(() => {
    clickButton("Submit");
  });
  await flush(10);

  // Switch provider before the kiro code submission resolves
  await renderPanel(kimiItem);
  await act(async () => {
    resolveCode?.(Response.json({ error: "stale error" }, { status: 409 }));
  });
  await flush(10);

  // Kimi panel must NOT show kiro's stale error feedback
  expect(host.querySelector(".oauth-session-manual-feedback")).toBeNull();
  expect(host.textContent).not.toContain("stale error");
});

test("useOAuthLoginSession reports malformed successful start JSON as a start error", async () => {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/oauth/login" && init?.method === "POST") {
        return new Response("not-json", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return Response.json({});
    },
  });

  let sessionApi: ReturnType<typeof useOAuthLoginSession> | null = null;
  function SessionHarness() {
    const t = useT();
    sessionApi = useOAuthLoginSession({ apiBase: "", t });
    return null;
  }

  const startErrors: string[] = [];
  let networkErrors = 0;
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <SessionHarness />
      </LanguageProvider>,
    );
  });

  await act(async () => {
    await sessionApi!.startLogin({
      provider: "kiro",
      onStartError: (error) => startErrors.push(error),
      onNetworkError: () => {
        networkErrors += 1;
      },
    });
  });

  expect(startErrors).toHaveLength(1);
  expect(networkErrors).toBe(0);
  expect(sessionApi!.busyProvider).toBeNull();
  expect(sessionApi!.session).toBeNull();
});

test("useOAuthLoginSession best-effort cancels a start whose response is lost", async () => {
  const startBodies: Array<{ provider?: string; flowId?: string }> = [];
  const cancelBodies: Array<{ provider?: string; flowId?: string }> = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/oauth/login" && init?.method === "POST") {
        startBodies.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            provider?: string;
            flowId?: string;
          },
        );
        throw new TypeError("response lost");
      }
      if (
        url.pathname === "/api/oauth/login/cancel" &&
        init?.method === "POST"
      ) {
        cancelBodies.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            provider?: string;
            flowId?: string;
          },
        );
      }
      return Response.json({ ok: true });
    },
  });

  let sessionApi: ReturnType<typeof useOAuthLoginSession> | null = null;
  let networkErrors = 0;
  function SessionHarness() {
    const t = useT();
    sessionApi = useOAuthLoginSession({ apiBase: "", t });
    return null;
  }

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <SessionHarness />
      </LanguageProvider>,
    );
  });

  await act(async () => {
    await sessionApi!.startLogin({
      provider: "kiro",
      onNetworkError: () => {
        networkErrors += 1;
      },
    });
  });

  expect(networkErrors).toBe(1);
  expect(cancelBodies).toHaveLength(1);
  expect(cancelBodies[0]?.flowId).toBe(startBodies[0]?.flowId);
});

test("useOAuthLoginSession does not submit manual code without a matching active session", async () => {
  let codePosts = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/oauth/login/code" && init?.method === "POST") {
        codePosts += 1;
      }
      return Response.json({ ok: true });
    },
  });

  let sessionApi: ReturnType<typeof useOAuthLoginSession> | null = null;
  function SessionHarness() {
    const t = useT();
    sessionApi = useOAuthLoginSession({ apiBase: "", t });
    return null;
  }

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <SessionHarness />
      </LanguageProvider>,
    );
  });

  await act(async () => {
    sessionApi!.setManualCode("aoa_without_session");
  });
  await act(async () => {
    await sessionApi!.submitManualCode("kiro");
  });

  expect(codePosts).toBe(0);
  expect(sessionApi!.manualCodeBusy).toBe(false);
});

test("useOAuthLoginSession suppresses stale onCancelled after same-provider restart", async () => {
  let resolveCancel: ((res: Response) => void) | null = null;
  const loginBodies: Array<{ provider?: string; flowId?: string }> = [];
  const cancelBodies: Array<{ provider?: string; flowId?: string }> = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/oauth/login" && method === "POST") {
        loginBodies.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            provider?: string;
            flowId?: string;
          },
        );
        return Response.json({
          url: "https://example.test/oauth",
          instructions: "Paste code below",
        });
      }
      if (url.pathname === "/api/oauth/login/cancel" && method === "POST") {
        cancelBodies.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            provider?: string;
            flowId?: string;
          },
        );
        return await new Promise<Response>((resolve) => {
          resolveCancel = resolve;
        });
      }
      if (url.pathname === "/api/oauth/status" && method === "GET") {
        return Response.json({ loggedIn: false });
      }
      return Response.json({});
    },
  });

  let cancelled = 0;
  let sessionApi: ReturnType<typeof useOAuthLoginSession> | null = null;
  function SessionHarness() {
    const t = useT();
    sessionApi = useOAuthLoginSession({
      apiBase: "",
      t,
      onCancelled: () => {
        cancelled += 1;
      },
    });
    return null;
  }

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <SessionHarness />
      </LanguageProvider>,
    );
  });

  act(() => {
    void sessionApi!.startLogin({ provider: "kiro" });
  });
  await flush();

  let cancelPromise: Promise<void> | null = null;
  act(() => {
    cancelPromise = sessionApi!.cancelLogin("kiro");
  });
  await flush(10);
  expect(sessionApi!.busyProvider).toBe("kiro");
  act(() => {
    void sessionApi!.startLogin({ provider: "kiro" });
  });
  await flush(10);
  expect(loginBodies).toHaveLength(2);
  expect(cancelBodies).toHaveLength(1);
  expect(cancelBodies[0]?.flowId).toBeTruthy();
  expect(cancelBodies[0]?.flowId).toBe(loginBodies[0]?.flowId);
  expect(loginBodies[1]?.flowId).toBeTruthy();
  expect(loginBodies[1]?.flowId).not.toBe(loginBodies[0]?.flowId);

  await act(async () => {
    resolveCancel?.(Response.json({ ok: true, cancelled: true }));
    await cancelPromise;
  });
  await flush(10);

  expect(cancelled).toBe(0);
  expect(sessionApi!.busyProvider).toBe("kiro");
});

test("useOAuthLoginSession does not clear or report cancellation until the server confirms it", async () => {
  let cancelAttempts = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/oauth/login" && init?.method === "POST") {
        return Response.json({
          url: "https://example.test/oauth",
          instructions: "Paste code below",
        });
      }
      if (
        url.pathname === "/api/oauth/login/cancel" &&
        init?.method === "POST"
      ) {
        cancelAttempts += 1;
        if (cancelAttempts === 1) throw new TypeError("network unavailable");
        return Response.json({ ok: true, cancelled: true });
      }
      return Response.json({ loggedIn: false });
    },
  });

  let cancelled = 0;
  let sessionApi: ReturnType<typeof useOAuthLoginSession> | null = null;
  function SessionHarness() {
    const t = useT();
    sessionApi = useOAuthLoginSession({
      apiBase: "",
      t,
      onCancelled: () => {
        cancelled += 1;
      },
    });
    return null;
  }

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <SessionHarness />
      </LanguageProvider>,
    );
  });

  act(() => {
    void sessionApi!.startLogin({ provider: "kiro" });
  });
  await flush(10);
  expect(sessionApi!.busyProvider).toBe("kiro");
  expect(sessionApi!.session?.provider).toBe("kiro");

  await act(async () => {
    await sessionApi!.cancelLogin("kiro");
  });
  expect(cancelAttempts).toBe(1);
  expect(sessionApi!.busyProvider).toBe("kiro");
  expect(sessionApi!.session?.provider).toBe("kiro");
  expect(cancelled).toBe(0);

  await act(async () => {
    await sessionApi!.cancelLogin("kiro");
  });
  expect(cancelAttempts).toBe(2);
  expect(sessionApi!.busyProvider).toBeNull();
  expect(sessionApi!.session).toBeNull();
  expect(cancelled).toBe(1);
});

test("useOAuthLoginSession fences terminal polling while cancellation transport is in flight", async () => {
  let resolveCancel: ((res: Response) => void) | null = null;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/oauth/login" && init?.method === "POST") {
        return Response.json({
          url: "https://example.test/oauth",
          instructions: "Paste code below",
        });
      }
      if (
        url.pathname === "/api/oauth/login/cancel" &&
        init?.method === "POST"
      ) {
        return await new Promise<Response>((resolve) => {
          resolveCancel = resolve;
        });
      }
      if (url.pathname === "/api/oauth/status") {
        return Response.json({ error: "Login cancelled", done: true });
      }
      return Response.json({});
    },
  });

  let errors = 0;
  let cancelled = 0;
  let sessionApi: ReturnType<typeof useOAuthLoginSession> | null = null;
  function SessionHarness() {
    const t = useT();
    sessionApi = useOAuthLoginSession({
      apiBase: "",
      t,
      onCancelled: () => {
        cancelled += 1;
      },
    });
    return null;
  }

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <SessionHarness />
      </LanguageProvider>,
    );
  });

  act(() => {
    void sessionApi!.startLogin({
      provider: "kiro",
      onError: () => {
        errors += 1;
      },
    });
  });
  await flush(10);
  let cancelPromise: Promise<void> | null = null;
  act(() => {
    cancelPromise = sessionApi!.cancelLogin("kiro");
  });
  await flush(OAUTH_LOGIN_POLL_INTERVAL_MS + 100);

  expect(errors).toBe(0);
  expect(cancelled).toBe(0);

  await act(async () => {
    resolveCancel?.(Response.json({ ok: true, cancelled: true }));
    await cancelPromise;
  });

  expect(errors).toBe(0);
  expect(cancelled).toBe(1);
});

test("useOAuthLoginSession does not treat an unperformed cancel response as confirmation", async () => {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/oauth/login" && init?.method === "POST") {
        return Response.json({
          url: "https://example.test/oauth",
          instructions: "Paste code below",
        });
      }
      if (
        url.pathname === "/api/oauth/login/cancel" &&
        init?.method === "POST"
      ) {
        return Response.json({ ok: true, cancelled: false });
      }
      if (url.pathname === "/api/oauth/status") {
        return Response.json({ loggedIn: false });
      }
      return Response.json({});
    },
  });

  let cancelled = 0;
  let sessionApi: ReturnType<typeof useOAuthLoginSession> | null = null;
  function SessionHarness() {
    const t = useT();
    sessionApi = useOAuthLoginSession({
      apiBase: "",
      t,
      onCancelled: () => {
        cancelled += 1;
      },
    });
    return null;
  }

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <SessionHarness />
      </LanguageProvider>,
    );
  });

  act(() => {
    void sessionApi!.startLogin({ provider: "kiro" });
  });
  await flush(10);
  await act(async () => {
    await sessionApi!.cancelLogin("kiro");
  });

  expect(sessionApi!.busyProvider).toBe("kiro");
  expect(sessionApi!.session?.provider).toBe("kiro");
  expect(cancelled).toBe(0);
});

test("useOAuthLoginSession accepts terminal cancellation status when cancel transport fails", async () => {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/oauth/login" && init?.method === "POST") {
        return Response.json({
          url: "https://example.test/oauth",
          instructions: "Paste code below",
        });
      }
      if (
        url.pathname === "/api/oauth/login/cancel" &&
        init?.method === "POST"
      ) {
        throw new TypeError("network unavailable");
      }
      if (url.pathname === "/api/oauth/status") {
        return Response.json({ error: "Login cancelled", done: true });
      }
      return Response.json({});
    },
  });

  let errors = 0;
  let cancelled = 0;
  let sessionApi: ReturnType<typeof useOAuthLoginSession> | null = null;
  function SessionHarness() {
    const t = useT();
    sessionApi = useOAuthLoginSession({
      apiBase: "",
      t,
      onCancelled: () => {
        cancelled += 1;
      },
    });
    return null;
  }

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <SessionHarness />
      </LanguageProvider>,
    );
  });

  act(() => {
    void sessionApi!.startLogin({
      provider: "kiro",
      onError: () => {
        errors += 1;
      },
    });
  });
  await flush(10);
  act(() => {
    void sessionApi!.cancelLogin("kiro");
  });
  await flush(OAUTH_LOGIN_POLL_INTERVAL_MS + 100);

  expect(errors).toBe(0);
  expect(cancelled).toBe(1);
  expect(sessionApi!.busyProvider).toBeNull();
});

test("ProviderAuthPanel resets local manual code state at login session boundaries", async () => {
  let resolveCode: ((res: Response) => void) | null = null;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/oauth/login/code" && init?.method === "POST") {
        return await new Promise<Response>((resolve) => {
          resolveCode = resolve;
        });
      }
      return Response.json({});
    },
  });

  const item: WorkspaceItem = {
    name: "kiro",
    adapter: "openai-chat",
    baseUrl: "https://codewhisperer.us-east-1.amazonaws.com",
    authMode: "oauth",
  };
  const handlers: ProviderAuthHandlers = {
    onLogin: noop,
    onCancelLogin: noop,
    onLogout: noop,
    onReauth: noop,
    onSwitchAccount: noop,
    onRemoveAccount: noop,
    onAddApiKey: async () => true,
    onSwitchApiKey: noop,
    onRemoveApiKey: noop,
    onEditAlias: noop,
  };

  const { createRoot } = await import("react-dom/client");
  const renderPanel = async (busy: boolean) => {
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <ProviderAuthPanel
            item={item}
            apiBase=""
            busy={busy}
            loginHint={
              busy
                ? {
                    provider: item.name,
                    url: "",
                    instructions: "Paste code for kiro",
                  }
                : null
            }
            authHandlers={handlers}
          />
        </LanguageProvider>,
      );
    });
  };

  await act(async () => {
    root = createRoot(host);
  });
  await renderPanel(true);

  const input = host.querySelector(
    "input[placeholder='Paste redirect URL or code']",
  ) as HTMLInputElement;
  await act(async () => {
    setInputValue(input, "aoa_boundary_token");
  });
  act(() => {
    clickButton("Submit");
  });
  await flush(10);
  expect(input.disabled).toBe(true);

  await renderPanel(false);
  await renderPanel(true);
  await act(async () => {
    resolveCode?.(Response.json({ ok: true }));
  });
  await flush(10);

  const restartedInput = host.querySelector(
    "input[placeholder='Paste redirect URL or code']",
  ) as HTMLInputElement;
  expect(restartedInput.value).toBe("");
  expect(restartedInput.disabled).toBe(false);
  expect(host.querySelector(".oauth-session-manual-feedback")).toBeNull();
});

test("AddProviderOAuthPane keeps waiting feedback without a session and renders oauthMsg during an active session", async () => {
  const preset = {
    id: "kiro",
    label: "Kiro",
    adapter: "openai-chat",
    baseUrl: "https://codewhisperer.us-east-1.amazonaws.com",
    auth: "oauth" as const,
    oauthProvider: "kiro",
  };
  const props = {
    preset,
    oauthSupported: ["kiro"],
    oauthBusy: true,
    oauthMsg: "Check the browser before continuing",
    oauthMsgTone: "warn" as const,
    manualCode: "",
    manualCodeBusy: false,
    manualCodeFeedback: null,
    onRequestLogin: noop,
    onCancelLogin: noop,
    onUseApiKeyInstead: noop,
    onManualCodeChange: noop,
    onSubmitManualCode: noop,
    onBack: noop,
  };
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <AddProviderOAuthPane {...props} session={null} />
      </LanguageProvider>,
    );
  });

  expect(host.textContent).toContain("Waiting for browser");
  const button = host.querySelector("button.btn-primary") as HTMLButtonElement;
  expect(button.disabled).toBe(true);

  await act(async () => {
    root!.render(
      <LanguageProvider>
        <AddProviderOAuthPane
          {...props}
          session={{
            provider: "kiro",
            url: "https://example.test/oauth",
            instructions: "Paste the redirect",
            deviceCode: "",
          }}
        />
      </LanguageProvider>,
    );
  });

  expect(host.textContent).toContain("Check the browser before continuing");
  expect(host.textContent).toContain("Paste the redirect");
});

test("useOAuthLoginSession fences manual code and cancellation with the client flow id", async () => {
  const originalRandomUUID = crypto.randomUUID;
  Object.defineProperty(globalThis.crypto, "randomUUID", {
    configurable: true,
    value: () => {
      throw new Error("secure context unavailable");
    },
  });
  let resolveStart: ((res: Response) => void) | null = null;
  const startBodies: Array<{ provider?: string; flowId?: string }> = [];
  const cancelBodies: Array<{ provider?: string; flowId?: string }> = [];
  const codeBodies: Array<{
    provider?: string;
    input?: string;
    flowId?: string;
  }> = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/oauth/login" && method === "POST") {
        startBodies.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            provider?: string;
            flowId?: string;
          },
        );
        return await new Promise<Response>((resolve) => {
          resolveStart = resolve;
        });
      }
      if (url.pathname === "/api/oauth/login/cancel" && method === "POST") {
        cancelBodies.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            provider?: string;
            flowId?: string;
          },
        );
        return Response.json({ ok: true, cancelled: true });
      }
      if (url.pathname === "/api/oauth/login/code" && method === "POST") {
        codeBodies.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            provider?: string;
            input?: string;
            flowId?: string;
          },
        );
        return Response.json({ ok: true });
      }
      return Response.json({});
    },
  });

  let sessionApi: ReturnType<typeof useOAuthLoginSession> | null = null;
  function SessionHarness() {
    const t = useT();
    sessionApi = useOAuthLoginSession({ apiBase: "", t });
    return null;
  }

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <SessionHarness />
      </LanguageProvider>,
    );
  });

  act(() => {
    void sessionApi!.startLogin({ provider: "kiro" });
  });
  Object.defineProperty(globalThis.crypto, "randomUUID", {
    configurable: true,
    value: originalRandomUUID,
  });
  await flush(10);
  const flowId = startBodies[0]?.flowId;
  expect(flowId).toBeTruthy();

  await act(async () => {
    sessionApi!.setManualCode("aoa_flow_fenced");
  });
  await act(async () => {
    await sessionApi!.submitManualCode("kiro");
  });
  expect(codeBodies[0]?.flowId).toBe(flowId);

  let cancelPromise: Promise<void> | null = null;
  act(() => {
    cancelPromise = sessionApi!.cancelLogin("kiro");
  });
  await flush(10);
  expect(cancelBodies[0]?.flowId).toBe(flowId);

  await act(async () => {
    resolveStart?.(
      Response.json({
        url: "https://example.test/oauth",
        instructions: "Paste code below",
        flowId,
      }),
    );
    await cancelPromise;
  });
});
