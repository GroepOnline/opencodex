import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act, StrictMode } from "react";
import type { Root } from "react-dom/client";
import AddCodexAccountModal from "../src/components/AddCodexAccountModal";
import {
  createCodexOAuthTransport,
  POLL_TICK_TIMEOUT_MS,
} from "../src/hooks/codexOAuthTransport";
import {
  defaultOAuthLoginTransport,
  OAUTH_LOGIN_POLL_INTERVAL_MS,
  useOAuthLoginSession,
  type OAuthLoginTransport,
} from "../src/hooks/useOAuthLoginSession";
import { LanguageProvider } from "../src/i18n/provider";
import { useI18n, type TFn } from "../src/i18n/shared";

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

type FetchCall = {
  path: string;
  method: string;
  body: unknown;
  signal?: AbortSignal | null;
};

let calls: FetchCall[] = [];
let statusHolders: { resolve: (value: Response) => void }[] = [];
let loginCount = 0;

function parseBody(init?: RequestInit): unknown {
  if (typeof init?.body !== "string" || !init.body) return null;
  try {
    return JSON.parse(init.body) as unknown;
  } catch {
    return init.body;
  }
}

async function flush(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

function findButton(label: string): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll("button")).find(
    (btn) => btn.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;
}

function clickEl(el: HTMLElement) {
  el.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    win.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new win.Event("input", { bubbles: true }));
}

beforeEach(() => {
  previous = Object.fromEntries(
    globals.map((k) => [k, Reflect.get(globalThis, k)]),
  ) as typeof previous;
  win = new Window({ url: "http://localhost/" });
  Object.defineProperty(win.navigator, "language", {
    configurable: true,
    value: "en-US",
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

  originalFetch = globalThis.fetch;
  calls = [];
  statusHolders = [];
  loginCount = 0;

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      calls.push({
        path: `${url.pathname}${url.search}`,
        method,
        body: parseBody(init),
        signal: init?.signal ?? null,
      });

      if (url.pathname === "/api/codex-auth/login" && method === "POST") {
        loginCount += 1;
        return Response.json({
          url: "https://auth.example/login",
          flowId: `flow-${loginCount}`,
        });
      }
      if (url.pathname === "/api/codex-auth/login/cancel") {
        return Response.json({ ok: true, cancelled: true });
      }
      if (url.pathname === "/api/codex-auth/login-status") {
        return await new Promise<Response>((resolve) => {
          statusHolders.push({ resolve });
        });
      }
      return Response.json({});
    },
  });

  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(host as never);
});

afterEach(async () => {
  for (const holder of statusHolders.splice(0)) {
    holder.resolve(Response.json({ status: "pending" }));
  }
  if (root) {
    const current = root;
    await act(async () => {
      current.unmount();
    });
    root = null;
  }
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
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

async function mountModal(opts?: {
  isStrict?: boolean;
  reauthAccountId?: string;
  onClose?: () => void;
  onAdded?: () => void;
}) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    const tree = (
      <LanguageProvider>
        <AddCodexAccountModal
          apiBase=""
          reauthAccountId={opts?.reauthAccountId}
          onClose={opts?.onClose ?? (() => undefined)}
          onAdded={opts?.onAdded ?? (() => undefined)}
        />
      </LanguageProvider>
    );
    root.render(opts?.isStrict ? <StrictMode>{tree}</StrictMode> : tree);
  });
}

test("StrictMode remount clears the reauth latch and starts OAuth again", async () => {
  await mountModal({ isStrict: true, reauthAccountId: "acct-1" });
  await flush(60);

  const loginPosts = calls.filter(
    (c) => c.path === "/api/codex-auth/login" && c.method === "POST",
  );
  // Dev StrictMode: setup → cleanup (clears startedReauthRef) → setup again.
  expect(loginPosts.length).toBeGreaterThanOrEqual(2);
  expect(loginCount).toBeGreaterThanOrEqual(2);
  expect(loginPosts[0]?.body).toEqual({ id: "acct-1", reauth: true });
});

test("slow login-status polls stay single-flight, pass reauth=1, and abort on unmount", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const pollCallbacks: (() => void)[] = [];
  const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === OAUTH_LOGIN_POLL_INTERVAL_MS) {
      pollCallbacks.push(() => callback(...args));
      return pollCallbacks.length as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(callback, delay, ...args);
  }) as typeof setTimeout);

  try {
    await mountModal({ reauthAccountId: "acct-1" });
    await flush(30);

    // Release the first poll interval so the first login-status request starts.
    expect(pollCallbacks.length).toBe(1);
    await act(async () => {
      pollCallbacks.shift()?.();
      await Promise.resolve();
    });
    await flush(20);

    // No second poll timer is even scheduled while the first poll is still held.
    const statusCalls = calls.filter((c) =>
      c.path.includes("/api/codex-auth/login-status"),
    );
    expect(statusCalls.length).toBe(1);
    expect(statusHolders.length).toBe(1);
    expect(statusCalls[0]?.path).toContain("flowId=flow-1");
    expect(statusCalls[0]?.path).toContain("accountId=acct-1");
    expect(statusCalls[0]?.path).toContain("reauth=1");

    const inFlightSignal = statusCalls[0]?.signal;
    expect(inFlightSignal).toBeTruthy();

    if (root) {
      const current = root;
      await act(async () => {
        current.unmount();
      });
      root = null;
    }

    expect(inFlightSignal!.aborted).toBe(true);

    // Resolving the aborted holder must not open a second poll after cleanup.
    for (const holder of statusHolders.splice(0)) {
      holder.resolve(Response.json({ status: "pending" }));
    }
    await flush(20);
    const statusAfter = calls.filter((c) =>
      c.path.includes("/api/codex-auth/login-status"),
    );
    expect(statusAfter.length).toBe(1);
  } finally {
    timeoutSpy.mockRestore();
  }
});

test("re-auth error recovery hides spinner on start error and retries in place", async () => {
  let attempt = 0;
  let closed = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      calls.push({
        path: `${url.pathname}${url.search}`,
        method,
        body: parseBody(init),
        signal: init?.signal ?? null,
      });

      if (url.pathname === "/api/codex-auth/login" && method === "POST") {
        attempt += 1;
        if (attempt === 1) {
          return Response.json(
            { error: "Upstream OAuth temporarily unavailable" },
            { status: 500 },
          );
        }
        return Response.json({
          url: "https://auth.example/retry-login",
          flowId: "flow-retry",
        });
      }
      if (url.pathname === "/api/codex-auth/login/cancel") {
        return Response.json({ ok: true, cancelled: true });
      }
      if (url.pathname === "/api/codex-auth/login-status") {
        return await new Promise<Response>((resolve) => {
          statusHolders.push({ resolve });
        });
      }
      return Response.json({});
    },
  });

  await mountModal({
    reauthAccountId: "acct-1",
    onClose: () => {
      closed += 1;
    },
  });
  await flush(40);

  expect(host.querySelector(".spinner")).toBeNull();
  expect(host.querySelector(".oauth-session-panel")).toBeNull();
  expect(host.querySelector(".notice-err")?.textContent).toContain(
    "Upstream OAuth temporarily unavailable",
  );
  const retryBtn = findButton("Retry");
  const cancelBtn = findButton("Cancel");
  expect(retryBtn).toBeTruthy();
  expect(cancelBtn).toBeTruthy();
  expect(closed).toBe(0);

  await act(async () => {
    clickEl(retryBtn!);
  });
  await flush(40);

  const loginPosts = calls.filter(
    (c) => c.path === "/api/codex-auth/login" && c.method === "POST",
  );
  expect(loginPosts.length).toBe(2);
  expect(loginPosts[1]?.body).toEqual({ id: "acct-1", reauth: true });
  expect(host.querySelector(".notice-err")).toBeNull();
  expect(host.querySelector(".oauth-session-panel")).toBeTruthy();
  expect(host.textContent).toContain("https://auth.example/retry-login");
});

test("re-auth handles 409 cancel-and-retry handshake and shows recovery view on repeated 409", async () => {
  const loginResponses: Response[] = [
    Response.json({ error: "already in progress" }, { status: 409 }),
    Response.json({ error: "already in progress" }, { status: 409 }),
    Response.json({ error: "already in progress" }, { status: 409 }),
    Response.json({
      url: "https://auth.example/after-409",
      flowId: "flow-409",
    }),
  ];

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      calls.push({
        path: `${url.pathname}${url.search}`,
        method,
        body: parseBody(init),
        signal: init?.signal ?? null,
      });

      if (url.pathname === "/api/codex-auth/login" && method === "POST") {
        return (
          loginResponses.shift() ??
          Response.json({ url: "https://auth.example/fallback", flowId: "f" })
        );
      }
      if (url.pathname === "/api/codex-auth/login/cancel") {
        return Response.json({ ok: true, cancelled: true });
      }
      if (url.pathname === "/api/codex-auth/login-status") {
        return await new Promise<Response>((resolve) => {
          statusHolders.push({ resolve });
        });
      }
      return Response.json({});
    },
  });

  await mountModal({ reauthAccountId: "acct-409" });
  await flush(40);

  // Repeated 409: spinner hidden, error notice shown, Retry available.
  expect(host.querySelector(".spinner")).toBeNull();
  expect(host.querySelector(".notice-err")).toBeTruthy();
  const retryBtn = findButton("Retry");
  expect(retryBtn).toBeTruthy();

  // Clicking Retry triggers 409 -> cancel -> 200 handshake.
  await act(async () => {
    clickEl(retryBtn!);
  });
  await flush(40);

  expect(host.querySelector(".oauth-session-panel")).toBeTruthy();
  expect(host.textContent).toContain("https://auth.example/after-409");
});

test("re-auth shows recovery view on polled error, expired, and 300s timeout", async () => {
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

  let mode: "error" | "expired" | "timeout" = "error";
  let added = 0;

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      calls.push({
        path: `${url.pathname}${url.search}`,
        method,
        body: parseBody(init),
        signal: init?.signal ?? null,
      });

      if (url.pathname === "/api/codex-auth/login" && method === "POST") {
        loginCount += 1;
        return Response.json({
          url: "https://auth.example/reauth",
          flowId: `flow-${loginCount}`,
        });
      }
      if (url.pathname === "/api/codex-auth/login/cancel") {
        return Response.json({ ok: true, cancelled: true });
      }
      if (url.pathname === "/api/codex-auth/login-status") {
        if (mode === "error") {
          return Response.json({
            status: "error",
            error: "OAuth callback denied",
          });
        }
        if (mode === "expired") {
          return Response.json({ status: "expired" });
        }
        return Response.json({ status: "pending" });
      }
      return Response.json({});
    },
  });

  try {
    await mountModal({
      reauthAccountId: "acct-1",
      onAdded: () => {
        added += 1;
      },
    });
    await flush(50);

    // 1. Polled "error"
    expect(added).toBe(0);
    expect(host.querySelector(".spinner")).toBeNull();
    expect(host.querySelector(".notice-err")?.textContent).toContain(
      "OAuth callback denied",
    );
    expect(findButton("Retry")).toBeTruthy();

    // 2. Retry -> polled "expired" (never treated as success)
    mode = "expired";
    await act(async () => {
      clickEl(findButton("Retry")!);
    });
    await flush(50);

    expect(added).toBe(0);
    expect(host.querySelector(".spinner")).toBeNull();
    expect(host.querySelector(".notice-err")?.textContent).toContain(
      "Login failed",
    );
    expect(findButton("Retry")).toBeTruthy();

    // 3. Retry -> 300s timeout (150 pending polls -> cancel -> timeout error)
    mode = "timeout";
    await act(async () => {
      clickEl(findButton("Retry")!);
    });
    await flush(120);

    expect(added).toBe(0);
    expect(host.querySelector(".spinner")).toBeNull();
    expect(host.querySelector(".notice-err")?.textContent).toContain(
      "timed out",
    );
    expect(findButton("Retry")).toBeTruthy();
    const cancelCalls = calls.filter(
      (c) => c.path === "/api/codex-auth/login/cancel",
    );
    expect(cancelCalls.length).toBeGreaterThanOrEqual(1);
  } finally {
    timeoutSpy.mockRestore();
  }
});

test("Cancel awaits server confirmation, fences late poll responses, and surfaces network error on failure", async () => {
  let cancelMode: "fail" | "hold" | "confirm" = "fail";
  let resolveCancel: ((res: Response) => void) | null = null;
  let closed = 0;

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      calls.push({
        path: `${url.pathname}${url.search}`,
        method,
        body: parseBody(init),
        signal: init?.signal ?? null,
      });

      if (url.pathname === "/api/codex-auth/login" && method === "POST") {
        return Response.json({
          url: "https://auth.example/cancel-test",
          flowId: "flow-cancel-1",
        });
      }
      if (url.pathname === "/api/codex-auth/login/cancel") {
        if (cancelMode === "fail") {
          throw new TypeError("network unavailable");
        }
        if (cancelMode === "hold") {
          return await new Promise<Response>((resolve) => {
            resolveCancel = resolve;
          });
        }
        return Response.json({ ok: true, cancelled: true });
      }
      if (url.pathname === "/api/codex-auth/login-status") {
        return Response.json({ status: "pending" });
      }
      return Response.json({});
    },
  });

  await mountModal({
    reauthAccountId: "acct-1",
    onClose: () => {
      closed += 1;
    },
  });
  await flush(40);
  expect(host.querySelector(".oauth-session-panel")).toBeTruthy();

  // 1. Cancel fails over the network -> session stays visible and shows network error.
  await act(async () => {
    clickEl(findButton("Cancel")!);
  });
  await flush(40);

  expect(closed).toBe(0);
  expect(host.querySelector(".oauth-session-panel")).toBeTruthy();
  expect(
    host.querySelector(".oauth-session-manual-feedback--err")?.textContent,
  ).toContain("Network error");

  // 2. Cancel held in flight -> late status poll is fenced; closes only after server confirms.
  cancelMode = "hold";
  await act(async () => {
    clickEl(findButton("Cancel")!);
  });
  await flush(20);
  expect(closed).toBe(0);
  expect(host.querySelector(".oauth-session-panel")).toBeTruthy();

  await act(async () => {
    resolveCancel?.(Response.json({ ok: true, cancelled: true }));
  });
  await flush(40);

  expect(closed).toBe(1);
  const cancelCalls = calls.filter(
    (c) => c.path === "/api/codex-auth/login/cancel",
  );
  expect(cancelCalls.at(-1)?.body).toEqual({ flowId: "flow-cancel-1" });
});

test("Cancel accepts terminal expired status when cancel transport fails", async () => {
  let closed = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/codex-auth/login" && method === "POST") {
        return Response.json({
          url: "https://auth.example/cancel-fallback",
          flowId: "flow-fallback",
        });
      }
      if (url.pathname === "/api/codex-auth/login/cancel") {
        throw new TypeError("network unavailable");
      }
      if (url.pathname === "/api/codex-auth/login-status") {
        return Response.json({ status: "expired" });
      }
      return Response.json({});
    },
  });

  await mountModal({
    reauthAccountId: "acct-1",
    onClose: () => {
      closed += 1;
    },
  });
  await flush(40);

  await act(async () => {
    clickEl(findButton("Cancel")!);
  });
  await flush(40);

  expect(closed).toBe(1);
});

test("manual redirect code submits with server-issued flowId and renders inline feedback", async () => {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      calls.push({
        path: `${url.pathname}${url.search}`,
        method,
        body: parseBody(init),
        signal: init?.signal ?? null,
      });

      if (url.pathname === "/api/codex-auth/login" && method === "POST") {
        return Response.json({
          url: "https://auth.example/manual-code",
          flowId: "server-flow-99",
        });
      }
      if (url.pathname === "/api/codex-auth/login/code" && method === "POST") {
        return Response.json({ ok: true }, { status: 202 });
      }
      if (url.pathname === "/api/codex-auth/login/cancel") {
        return Response.json({ ok: true, cancelled: true });
      }
      if (url.pathname === "/api/codex-auth/login-status") {
        return await new Promise<Response>((resolve) => {
          statusHolders.push({ resolve });
        });
      }
      return Response.json({});
    },
  });

  await mountModal({ reauthAccountId: "acct-1" });
  await flush(40);

  const input = host.querySelector(
    ".oauth-session-manual-input",
  ) as HTMLInputElement | null;
  expect(input).toBeTruthy();

  await act(async () => {
    setInputValue(input!, "http://localhost:1455/auth/callback?code=abc123");
  });
  await act(async () => {
    clickEl(findButton("Submit")!);
  });
  await flush(40);

  const codeCalls = calls.filter(
    (c) => c.path === "/api/codex-auth/login/code" && c.method === "POST",
  );
  expect(codeCalls.length).toBe(1);
  expect(codeCalls[0]?.body).toEqual({
    flowId: "server-flow-99",
    input: "http://localhost:1455/auth/callback?code=abc123",
  });
  expect(host.querySelector(".oauth-session-manual-feedback--ok")).toBeTruthy();
});

test("adding a new Codex account transitions to OAuthLoginSessionPanel and returns to pick step on cancel or error", async () => {
  await mountModal();
  await flush(20);

  const idInput = host.querySelector(
    "#codex-account-id-input",
  ) as HTMLInputElement | null;
  expect(idInput).toBeTruthy();

  await act(async () => {
    setInputValue(idInput!, "codex-team");
  });
  const oauthBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("OAuth Login"),
  ) as HTMLButtonElement | undefined;
  expect(oauthBtn).toBeTruthy();

  await act(async () => {
    clickEl(oauthBtn!);
  });
  await flush(40);

  const loginPosts = calls.filter(
    (c) => c.path === "/api/codex-auth/login" && c.method === "POST",
  );
  expect(loginPosts.length).toBe(1);
  expect(loginPosts[0]?.body).toEqual({ id: "codex-team" });
  expect(host.querySelector(".oauth-session-panel")).toBeTruthy();

  // Cancel returns to pick step with cancellation error preserved.
  await act(async () => {
    clickEl(findButton("Cancel")!);
  });
  await flush(40);

  expect(host.querySelector(".oauth-session-panel")).toBeNull();
  expect(host.querySelector("#codex-account-id-input")).toBeTruthy();
  expect(host.querySelector(".notice-err")?.textContent).toContain("cancelled");
});

test("codexOAuthTransport.start rejects replies missing url or flowId and scopes 409 cancel with error handling", async () => {
  const t = ((key: string) => key) as TFn;
  const transport = createCodexOAuthTransport(t);
  const controller = new AbortController();

  // 1. Missing url and flowId -> rejected with clear error and isCancelAfterError.
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => Response.json({}),
  });
  const emptyReply = await transport.start({
    apiBase: "",
    provider: "codex",
    flowId: "",
    accountId: "acct-1",
    isReauth: true,
    signal: controller.signal,
  });
  expect(emptyReply).toEqual({
    ok: false,
    error: "codexAuth.loginFailed",
    isCancelAfterError: true,
  });

  // 2. Missing flowId with url -> rejected instead of reporting success.
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => Response.json({ url: "https://auth.example/no-flow" }),
  });
  const noFlowReply = await transport.start({
    apiBase: "",
    provider: "codex",
    flowId: "",
    signal: controller.signal,
  });
  expect(noFlowReply).toEqual({
    ok: false,
    error: "codexAuth.loginFailed",
    isCancelAfterError: true,
  });

  // 3. 409 cancel-and-retry scopes cancel body with flowId & accountId.
  const recorded: FetchCall[] = [];
  let attempt = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      recorded.push({
        path: `${url.pathname}${url.search}`,
        method: init?.method ?? "GET",
        body: parseBody(init),
      });
      if (url.pathname === "/api/codex-auth/login") {
        attempt += 1;
        if (attempt === 1) {
          return Response.json(
            { error: "already in progress", flowId: "stale-flow-7" },
            { status: 409 },
          );
        }
        return Response.json({
          url: "https://auth.example/scoped-ok",
          flowId: "fresh-flow-8",
        });
      }
      return Response.json({ ok: true, cancelled: true });
    },
  });
  const retryOk = await transport.start({
    apiBase: "",
    provider: "codex",
    flowId: "",
    accountId: "acct-scoped",
    isReauth: true,
    signal: controller.signal,
  });
  expect(retryOk).toMatchObject({
    ok: true,
    url: "https://auth.example/scoped-ok",
    flowId: "fresh-flow-8",
  });
  const cancelCall = recorded.find(
    (c) => c.path === "/api/codex-auth/login/cancel",
  );
  expect(cancelCall?.body).toEqual({
    flowId: "stale-flow-7",
    accountId: "acct-scoped",
  });

  // 4. 409 cancel network failure returns structured error instead of throwing.
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/codex-auth/login") {
        return Response.json({ error: "conflict" }, { status: 409 });
      }
      throw new TypeError("offline");
    },
  });
  const cancelFail = await transport.start({
    apiBase: "",
    provider: "codex",
    flowId: "",
    accountId: "acct-1",
    isReauth: true,
    signal: controller.signal,
  });
  expect(cancelFail).toEqual({ ok: false, error: "modal.networkError" });
});

test("codexOAuthTransport.pollStatus preserves scope without flowId, avoids substring/idle false cancels, handles network errors and timeout fallback", async () => {
  const t = ((key: string) => key) as TFn;
  const transport = createCodexOAuthTransport(t);
  const controller = new AbortController();
  const seenUrls: string[] = [];

  // 1. No flowId still keeps accountId & reauth=1; empty accountId omits reauth=1.
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      return Response.json({ status: "pending" });
    },
  });
  await transport.pollStatus({
    apiBase: "",
    provider: "codex",
    flowId: "",
    accountId: "acct-scope",
    isReauth: true,
    signal: controller.signal,
  });
  await transport.pollStatus({
    apiBase: "",
    provider: "codex",
    flowId: "flow-only",
    accountId: "",
    isReauth: true,
    signal: controller.signal,
  });
  expect(seenUrls[0]).toBe(
    "/api/codex-auth/login-status?accountId=acct-scope&reauth=1",
  );
  expect(seenUrls[1]).toBe("/api/codex-auth/login-status?flowId=flow-only");

  // 2. Error containing "cancel" is NOT treated as user cancellation; idle is NOT cancelled.
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () =>
      Response.json({
        status: "error",
        error: "token refresh cancelled by provider",
      }),
  });
  const nonUserCancel = await transport.pollStatus({
    apiBase: "",
    provider: "codex",
    flowId: "f1",
    signal: controller.signal,
  });
  expect(nonUserCancel?.isCancelled).toBe(false);
  expect(transport.isTerminalCancelStatus?.(nonUserCancel!)).toBe(false);

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => Response.json({ status: "idle" }),
  });
  const idleStatus = await transport.pollStatus({
    apiBase: "",
    provider: "codex",
    flowId: "f1",
    signal: controller.signal,
  });
  expect(idleStatus).toEqual({ loggedIn: false });
  expect(transport.isTerminalCancelStatus?.(idleStatus!)).toBe(false);

  // 3. Explicit cancelled status / code IS treated as cancellation.
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () =>
      Response.json({ status: "error", code: "cancelled", error: "Stopped" }),
  });
  const explicitCancel = await transport.pollStatus({
    apiBase: "",
    provider: "codex",
    flowId: "f1",
    signal: controller.signal,
  });
  expect(explicitCancel?.isCancelled).toBe(true);
  expect(transport.isTerminalCancelStatus?.(explicitCancel!)).toBe(true);

  // 4. Network failure returns null instead of throwing.
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => {
      throw new TypeError("network reset");
    },
  });
  const netFail = await transport.pollStatus({
    apiBase: "",
    provider: "codex",
    flowId: "f1",
    signal: controller.signal,
  });
  expect(netFail).toBeNull();

  // 5. Fallback per-tick timeout aborts fetch when AbortSignal.any is unavailable.
  const originalAny = AbortSignal.any;
  const realSetTimeout = globalThis.setTimeout;
  const fallbackTimers: (() => void)[] = [];
  const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === POLL_TICK_TIMEOUT_MS) {
      fallbackTimers.push(() => callback(...args));
      return 999 as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(callback, delay, ...args);
  }) as typeof setTimeout);
  try {
    Object.defineProperty(AbortSignal, "any", {
      configurable: true,
      value: undefined,
    });
    let observedSignal: AbortSignal | undefined;
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async (_input: RequestInfo | URL, init?: RequestInit) => {
        observedSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_resolve, reject) => {
          observedSignal?.addEventListener("abort", () => {
            reject(observedSignal?.reason ?? new Error("aborted"));
          });
        });
      },
    });
    const pendingPoll = transport.pollStatus({
      apiBase: "",
      provider: "codex",
      flowId: "f-timeout",
      signal: controller.signal,
    });
    expect(fallbackTimers.length).toBe(1);
    fallbackTimers.shift()?.();
    const timedOut = await pendingPoll;
    expect(observedSignal?.aborted).toBe(true);
    expect(timedOut).toBeNull();
  } finally {
    timeoutSpy.mockRestore();
    Object.defineProperty(AbortSignal, "any", {
      configurable: true,
      value: originalAny,
    });
  }
});

test("codexOAuthTransport.submitCode returns structured errors on empty statusText and network failure", async () => {
  const t = ((key: string) => key) as TFn;
  const transport = createCodexOAuthTransport(t);

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => new Response("", { status: 502, statusText: "" }),
  });
  const emptyStatusErr = await transport.submitCode({
    apiBase: "",
    provider: "codex",
    flowId: "f1",
    input: "code-123",
  });
  expect(emptyStatusErr).toEqual({
    ok: false,
    error: "codexAuth.loginFailed",
  });

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => {
      throw new TypeError("socket closed");
    },
  });
  const netErr = await transport.submitCode({
    apiBase: "",
    provider: "codex",
    flowId: "f1",
    input: "code-123",
  });
  expect(netErr).toEqual({
    ok: false,
    error: "modal.networkError",
  });
});

const IDENTITY_T = ((key: string) => key) as TFn;
const REJECTING_CANCEL_TRANSPORT: OAuthLoginTransport = {
  async start() {
    return { ok: true, url: "https://auth.example/custom", flowId: "f-1" };
  },
  async pollStatus() {
    return { loggedIn: false };
  },
  async submitCode() {
    return { ok: true };
  },
  async cancel() {
    throw new Error("cancel rejected");
  },
};

test("defaultOAuthLoginTransport recognizes cancelled: true and startLogin timeout fires even if custom cancel hangs or rejects", async () => {
  expect(
    defaultOAuthLoginTransport.isTerminalCancelStatus?.({
      loggedIn: false,
      isCancelled: true,
    }),
  ).toBe(true);
  expect(
    defaultOAuthLoginTransport.isTerminalCancelStatus?.({
      loggedIn: false,
      cancelled: true,
    } as never),
  ).toBe(true);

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
    let timedOutCount = 0;
    let hookApi: ReturnType<typeof useOAuthLoginSession> | null = null;
    function Harness() {
      hookApi = useOAuthLoginSession({
        apiBase: "",
        t: IDENTITY_T,
        transport: REJECTING_CANCEL_TRANSPORT,
      });
      return null;
    }
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(host);
      root.render(<Harness />);
    });
    await act(async () => {
      await hookApi!.startLogin({
        provider: "codex",
        maxPolls: 1,
        onTimeout: () => {
          timedOutCount += 1;
        },
      });
    });
    expect(timedOutCount).toBe(1);
  } finally {
    timeoutSpy.mockRestore();
  }
});

test("changing language mid-session does not restart active re-authentication", async () => {
  let switchLang: ((lang: "en" | "nl") => void) | null = null;
  function LangHarness() {
    const { setLocale } = useI18n();
    switchLang = (next) => setLocale(next);
    return (
      <AddCodexAccountModal
        apiBase=""
        reauthAccountId="acct-lang"
        onClose={() => undefined}
        onAdded={() => undefined}
      />
    );
  }
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <LangHarness />
      </LanguageProvider>,
    );
  });
  await flush(40);
  expect(loginCount).toBe(1);

  await act(async () => {
    switchLang?.("nl");
  });
  await flush(40);
  expect(loginCount).toBe(1);
});

test("dialog Escape closes cleanly even when silent cancel is unconfirmed and Submit stays disabled without flowId", async () => {
  let closed = 0;
  let resolveStart: ((res: Response) => void) | null = null;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/codex-auth/login" && method === "POST") {
        return await new Promise<Response>((resolve) => {
          resolveStart = resolve;
        });
      }
      if (url.pathname === "/api/codex-auth/login/cancel") {
        throw new TypeError("cancel unreachable");
      }
      if (url.pathname === "/api/codex-auth/login-status") {
        return Response.json({ status: "pending" });
      }
      return Response.json({});
    },
  });

  await mountModal({
    reauthAccountId: "acct-esc",
    onClose: () => {
      closed += 1;
    },
  });
  await flush(20);

  // Before start resolves (flowId === ""), Submit button stays disabled even with input text.
  const input = host.querySelector(
    ".oauth-session-manual-input",
  ) as HTMLInputElement | null;
  expect(input).toBeTruthy();
  await act(async () => {
    setInputValue(input!, "http://localhost:1455/auth/callback?code=early");
  });
  expect(findButton("Submit")?.disabled).toBe(true);

  // Resolve start so flowId is populated, then trigger dialog cancel (Escape).
  await act(async () => {
    resolveStart?.(
      Response.json({
        url: "https://auth.example/esc",
        flowId: "flow-esc-1",
      }),
    );
  });
  await flush(30);
  expect(findButton("Submit")?.disabled).toBe(false);

  const dialog = host.querySelector("dialog");
  expect(dialog).toBeTruthy();
  await act(async () => {
    dialog!.dispatchEvent(new win.Event("cancel", { cancelable: true }));
  });
  await flush(30);
  expect(closed).toBe(1);
});
