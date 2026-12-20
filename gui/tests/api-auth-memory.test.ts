import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  buildOidcLoginUrl,
  cancelAdminTokenRequest,
  dismissPermissionDenied,
  getAdminTokenRequestState,
  getOidcSessionExpired,
  getPermissionDeniedState,
  installApiAuthFetch,
  reopenAdminTokenRequest,
  resetApiAuthFetchForTests,
  submitAdminToken,
  settleAdminTokenRequestOnUnmount,
  subscribeAdminTokenRequest,
  subscribeOidcSessionExpired,
  subscribePermissionDenied,
} from "../src/api";
import {
  capturePermissionDeniedInspection,
  inspectForbiddenResponse,
} from "../src/api-permission-denied";

function bindTokenDialogResponder(respond: () => string | null): () => void {
  return subscribeAdminTokenRequest(() => {
    if (!getAdminTokenRequestState().open) return;
    const value = respond();
    if (value) submitAdminToken(value);
    else cancelAdminTokenRequest();
  });
}

const LEGACY_TOKEN_KEY = "opencodex-api-token";
const globals = [
  "document",
  "window",
  "navigator",
  "sessionStorage",
  "fetch",
] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;
let originalPrompt: typeof window.prompt;

beforeEach(() => {
  previousGlobals = Object.fromEntries(
    globals.map((key) => [key, Reflect.get(globalThis, key)]),
  ) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
    fetch: { configurable: true, value: testWindow.fetch.bind(testWindow) },
  });
  originalPrompt = window.prompt;
  resetApiAuthFetchForTests();
  sessionStorage.clear();
});

afterEach(() => {
  window.prompt = originalPrompt;
  resetApiAuthFetchForTests();
  testWindow.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: previousGlobals[key],
    });
  }
});

async function installMockAuthFetch(handler: typeof fetch): Promise<void> {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: handler,
  });
  Object.defineProperty(window, "fetch", {
    configurable: true,
    value: handler,
  });
  installApiAuthFetch();
  // installApiAuthFetch replaces window.fetch — keep globalThis in sync for bare `fetch()`.
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: window.fetch,
  });
}

test("installApiAuthFetch deletes legacy sessionStorage token without reading it", () => {
  sessionStorage.setItem(LEGACY_TOKEN_KEY, "legacy-secret");
  let getItemCalls = 0;
  const storage = sessionStorage;
  const originalGetItem = storage.getItem.bind(storage);
  storage.getItem = ((key: string) => {
    getItemCalls += 1;
    return originalGetItem(key);
  }) as typeof storage.getItem;

  try {
    installApiAuthFetch();
    expect(getItemCalls).toBe(0);
    expect(originalGetItem(LEGACY_TOKEN_KEY)).toBeNull();
  } finally {
    storage.getItem = originalGetItem;
  }
});

test("prompted API tokens stay memory-only and are not written to sessionStorage", async () => {
  sessionStorage.setItem(LEGACY_TOKEN_KEY, "legacy-secret");

  let authorized = false;
  const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (headers.get("X-OpenCodex-API-Key") === "fresh-token") {
      authorized = true;
      return new Response("{}", { status: 200 });
    }
    return new Response("unauthorized", { status: 401 });
  }) as typeof fetch;
  const unsubscribe = bindTokenDialogResponder(() => "fresh-token");

  await installMockAuthFetch(mockFetch);

  const res = await fetch("/api/config");
  expect(res.status).toBe(200);
  expect(authorized).toBe(true);
  expect(sessionStorage.getItem(LEGACY_TOKEN_KEY)).toBeNull();
  expect(sessionStorage.length).toBe(0);
  unsubscribe();
});

test("cross-origin /api/* requests do not receive the API key or token prompt", async () => {
  let promptCalls = 0;
  let phase: "seed" | "cross" = "seed";
  const seenHeaders: Array<string | null> = [];
  const stateful = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seenHeaders.push(headers.get("X-OpenCodex-API-Key"));
    if (phase === "seed") {
      if (headers.get("X-OpenCodex-API-Key") === "local-token")
        return new Response("{}", { status: 200 });
      return new Response("unauthorized", { status: 401 });
    }
    return new Response("unauthorized", { status: 401 });
  }) as typeof fetch;
  const unsubscribe = bindTokenDialogResponder(() => {
    promptCalls += 1;
    return "local-token";
  });
  await installMockAuthFetch(stateful);

  expect((await fetch("/api/config")).status).toBe(200);
  expect(promptCalls).toBe(1);

  phase = "cross";
  const beforeCrossPrompts = promptCalls;
  seenHeaders.length = 0;
  const cross = await fetch("https://evil.example/api/config");
  expect(cross.status).toBe(401);
  expect(seenHeaders).toEqual([null]);
  expect(promptCalls).toBe(beforeCrossPrompts);
  unsubscribe();
});

test("concurrent 401s share one token prompt and all retry with the stored token", async () => {
  // Repro for #647: many /api/* requests start without a token (dashboard fan-out).
  // Delivering 401s one-by-one after each auth cycle finishes verifies each continuation
  // reuses the in-memory token from an earlier request instead of opening another dialog.
  let promptCalls = 0;
  const release401: Array<() => void> = [];
  const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    // Session re-bootstrap probe: this fixture never mints sessions, so fail it fast
    // instead of letting it join the release queue below.
    if (
      new URL(
        _input instanceof Request ? _input.url : String(_input),
        "http://localhost/",
      ).pathname === "/"
    ) {
      return new Response("unauthorized", { status: 401 });
    }
    if (headers.get("X-OpenCodex-API-Key") === "shared-token") {
      return new Response("{}", { status: 200 });
    }
    await new Promise<void>((resolve) => {
      release401.push(resolve);
    });
    return new Response("unauthorized", { status: 401 });
  }) as typeof fetch;
  const unsubscribe = bindTokenDialogResponder(() => {
    promptCalls += 1;
    return "shared-token";
  });
  await installMockAuthFetch(mockFetch);

  const endpoints = [
    "/api/config",
    "/api/providers",
    "/api/models",
    "/api/selected-models",
    "/api/disabled-models",
    "/api/effort-caps",
    "/api/sidecar-settings",
    "/api/injection-model",
    "/api/v2",
    "/api/keys",
    "/api/provider-presets",
    "/api/key-providers",
    "/api/oauth/providers",
    "/api/codex-auth/accounts",
  ];
  const pending = endpoints.map((path) => fetch(path).then((r) => r.status));
  // Let every request reach the 401 gate before any response is delivered.
  for (let i = 0; i < 20 && release401.length < endpoints.length; i += 1) {
    await Promise.resolve();
  }
  expect(release401.length).toBe(endpoints.length);

  for (let i = 0; i < endpoints.length; i += 1) {
    const done = pending[i]!;
    let settled = false;
    void done.then(() => {
      settled = true;
    });
    release401.shift()!();
    for (let spin = 0; spin < 50 && !settled; spin += 1) {
      await Promise.resolve();
    }
    expect(settled).toBe(true);
  }

  const statuses = await Promise.all(pending);
  expect(promptCalls).toBe(1);
  expect([...new Set(statuses)]).toEqual([200]);
  unsubscribe();
});

test("stale concurrent 401 does not clear a token refreshed by another request", async () => {
  // Codex/CodeRabbit race: request A prompts and stores T2; request B still holding stale T1
  // must not wipe T2 (clearTokenIfCurrent) before its re-read / shared gate join.
  let promptCalls = 0;
  let acceptV1 = true;
  let nextToken = "token-v1";
  const release401: Array<() => void> = [];
  const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const key = headers.get("X-OpenCodex-API-Key");
    if (key === "token-v2") return new Response("{}", { status: 200 });
    if (acceptV1 && key === "token-v1")
      return new Response("{}", { status: 200 });
    if (key === "token-v1") {
      await new Promise<void>((resolve) => {
        release401.push(resolve);
      });
      return new Response("unauthorized", { status: 401 });
    }
    return new Response("unauthorized", { status: 401 });
  }) as typeof fetch;
  const unsubscribe = bindTokenDialogResponder(() => {
    promptCalls += 1;
    return nextToken;
  });
  await installMockAuthFetch(mockFetch);
  expect((await fetch("/api/config")).status).toBe(200);
  expect(promptCalls).toBe(1);

  acceptV1 = false;
  promptCalls = 0;
  nextToken = "token-v2";

  const pending = [fetch("/api/config"), fetch("/api/providers")].map((p) =>
    p.then((r) => r.status),
  );
  for (let i = 0; i < 20 && release401.length < 2; i += 1) {
    await Promise.resolve();
  }
  expect(release401.length).toBe(2);

  for (let i = 0; i < 2; i += 1) {
    const done = pending[i]!;
    let settled = false;
    void done.then(() => {
      settled = true;
    });
    release401.shift()!();
    for (let spin = 0; spin < 50 && !settled; spin += 1) {
      await Promise.resolve();
    }
    expect(settled).toBe(true);
  }

  const statuses = await Promise.all(pending);
  expect(promptCalls).toBe(1);
  expect([...new Set(statuses)]).toEqual([200]);
  unsubscribe();
});

test("canceling the token dialog suppresses the current 401 burst and allows reopening without page reload", async () => {
  let promptCalls = 0;
  const dialogAnswer: string | null = null;
  const release401: Array<() => void> = [];
  const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const pathname = new URL(
      _input instanceof Request ? _input.url : String(_input),
      "http://localhost/",
    ).pathname;
    if (pathname === "/") {
      return new Response("unauthorized", { status: 401 });
    }
    if (pathname === "/api/health") {
      return new Response("{}", { status: 200 });
    }
    if (headers.get("X-OpenCodex-API-Key") === "recovered-token") {
      return new Response("{}", { status: 200 });
    }
    await new Promise<void>((resolve) => {
      release401.push(resolve);
    });
    return new Response("unauthorized", { status: 401 });
  }) as typeof fetch;
  const unsubscribe = bindTokenDialogResponder(() => {
    promptCalls += 1;
    return dialogAnswer;
  });
  await installMockAuthFetch(mockFetch);

  const endpoints = [
    "/api/config",
    "/api/providers",
    "/api/models",
    "/api/keys",
  ];
  const pending = endpoints.map((path) => fetch(path).then((r) => r.status));
  for (let i = 0; i < 20 && release401.length < endpoints.length; i += 1) {
    await Promise.resolve();
  }
  expect(release401.length).toBe(endpoints.length);

  for (let i = 0; i < endpoints.length; i += 1) {
    const done = pending[i]!;
    let settled = false;
    void done.then(() => {
      settled = true;
    });
    release401.shift()!();
    for (let spin = 0; spin < 50 && !settled; spin += 1) {
      await Promise.resolve();
    }
    expect(settled).toBe(true);
  }

  const statuses = await Promise.all(pending);
  expect(promptCalls).toBe(1);
  expect([...new Set(statuses)]).toEqual([401]);
  expect(getAdminTokenRequestState()).toEqual({
    open: false,
    cancelled: true,
  });

  // An unrelated 200 OK API response must not clear cancelled or reopen the dialog on subsequent 401s.
  const okAfterCancel = await fetch("/api/health");
  expect(okAfterCancel.status).toBe(200);
  expect(getAdminTokenRequestState()).toEqual({
    open: false,
    cancelled: true,
  });
  const staggered401 = fetch("/api/config").then((r) => r.status);
  for (let i = 0; i < 20 && release401.length < 1; i += 1) {
    await Promise.resolve();
  }
  release401.shift()!();
  expect(await staggered401).toBe(401);
  expect(promptCalls).toBe(1);
  expect(getAdminTokenRequestState()).toEqual({
    open: false,
    cancelled: true,
  });

  // Operator clicks Unlock to reopen the dialog without reloading the page.
  unsubscribe();
  reopenAdminTokenRequest();
  expect(getAdminTokenRequestState()).toEqual({
    open: true,
    cancelled: false,
  });
  submitAdminToken("recovered-token");
  expect(getAdminTokenRequestState()).toEqual({
    open: false,
    cancelled: false,
  });
  const recovered = await fetch("/api/config");
  expect(recovered.status).toBe(200);
});

test("data-plane requests never receive the management token or prompt", async () => {
  let promptCalls = 0;
  let phase: "seed" | "cross" = "seed";
  const seenHeaders: Array<string | null> = [];
  const stateful = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seenHeaders.push(headers.get("X-OpenCodex-API-Key"));
    if (phase === "seed") {
      if (headers.get("X-OpenCodex-API-Key") === "local-token")
        return new Response("{}", { status: 200 });
      return new Response("unauthorized", { status: 401 });
    }
    return new Response("unauthorized", { status: 401 });
  }) as typeof fetch;
  const unsubscribe = bindTokenDialogResponder(() => {
    promptCalls += 1;
    return "local-token";
  });
  await installMockAuthFetch(stateful);

  expect((await fetch("/v1/models")).status).toBe(401);
  expect(seenHeaders).toEqual([null]);
  expect(promptCalls).toBe(0);

  phase = "cross";
  const beforeCrossPrompts = promptCalls;
  seenHeaders.length = 0;
  const cross = await fetch("https://evil.example/v1/models");
  expect(cross.status).toBe(401);
  expect(seenHeaders).toEqual([null]);
  expect(promptCalls).toBe(beforeCrossPrompts);
  unsubscribe();
});

function injectSessionMeta(token: string, csrf: string, origin: string): void {
  for (const [name, content] of [
    ["opencodex-session-token", token],
    ["opencodex-session-csrf", csrf],
    ["opencodex-session-origin", origin],
  ] as const) {
    const meta = document.createElement("meta");
    meta.setAttribute("name", name);
    meta.setAttribute("content", content);
    document.head.appendChild(meta);
  }
}

function sessionDocumentHtml(
  token: string,
  csrf: string,
  origin: string,
): string {
  return [
    "<!doctype html><html><head>",
    `<meta name="opencodex-session-token" content="${token}">`,
    `<meta name="opencodex-session-csrf" content="${csrf}">`,
    `<meta name="opencodex-session-origin" content="${origin}">`,
    "</head><body></body></html>",
  ].join("");
}

test("expired session silently re-bootstraps from the served document without prompting", async () => {
  // Regression for the post-security-hardening UX bug: loopback sessions expire after the
  // 5-minute TTL (or die on proxy restart), and the dashboard used to demand an admin token
  // the user never chose. The fetch wrapper must renew the session from a freshly served
  // document instead — token entry is not part of the default loopback experience.
  injectSessionMeta("ocx_session_stale", "stale-csrf", "http://localhost");

  let promptCalls = 0;
  let bootstrapFetches = 0;
  const seenApiKeys: Array<string | null> = [];
  const seenGuiOrigins: Array<string | null> = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input);
    const url = new URL(raw, "http://localhost/");
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (url.pathname === "/") {
      bootstrapFetches += 1;
      return new Response(
        sessionDocumentHtml(
          "ocx_session_fresh",
          "fresh-csrf",
          "http://localhost",
        ),
        {
          status: 200,
          headers: { "Content-Type": "text/html" },
        },
      );
    }
    seenApiKeys.push(headers.get("X-OpenCodex-API-Key"));
    seenGuiOrigins.push(headers.get("X-OpenCodex-GUI-Origin"));
    if (
      headers.get("X-OpenCodex-API-Key") === "ocx_session_fresh" &&
      headers.get("X-OpenCodex-GUI-Origin") === "http://localhost"
    ) {
      return new Response("{}", { status: 200 });
    }
    return new Response("unauthorized", { status: 401 });
  }) as typeof fetch;
  const unsubscribe = bindTokenDialogResponder(() => {
    promptCalls += 1;
    return null;
  });
  await installMockAuthFetch(mockFetch);

  const res = await fetch("/api/config");
  expect(res.status).toBe(200);
  expect(promptCalls).toBe(0);
  expect(bootstrapFetches).toBe(1);
  expect(seenApiKeys).toEqual(["ocx_session_stale", "ocx_session_fresh"]);
  expect(seenGuiOrigins).toEqual(["http://localhost", "http://localhost"]);
  unsubscribe();
});

test("a session minted for another origin is rejected and the token modal fallback stays", async () => {
  // Non-loopback dashboards never get server-minted sessions; a re-bootstrap document whose
  // origin does not match must not be trusted, and the operator-only modal remains.
  let promptCalls = 0;
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input);
    const url = new URL(raw, "http://localhost/");
    const headers = new Headers(init?.headers);
    if (url.pathname === "/") {
      return new Response(
        sessionDocumentHtml(
          "ocx_session_foreign",
          "foreign-csrf",
          "http://192.0.2.10:10100",
        ),
        {
          status: 200,
          headers: { "Content-Type": "text/html" },
        },
      );
    }
    if (headers.get("X-OpenCodex-API-Key") === "manual-admin-token")
      return new Response("{}", { status: 200 });
    return new Response("unauthorized", { status: 401 });
  }) as typeof fetch;
  const unsubscribe = bindTokenDialogResponder(() => {
    promptCalls += 1;
    return "manual-admin-token";
  });
  await installMockAuthFetch(mockFetch);

  const res = await fetch("/api/config");
  expect(res.status).toBe(200);
  expect(promptCalls).toBe(1);
  unsubscribe();
});

test("structured OIDC 401 suppresses token dialog and notifies session-expired listeners", async () => {
  let promptCalls = 0;
  let notifyCount = 0;
  const unsubscribe = subscribeOidcSessionExpired(() => {
    notifyCount += 1;
  });
  const unsubscribeDialog = bindTokenDialogResponder(() => {
    promptCalls += 1;
    return "should-never-be-called";
  });

  const mockFetch = (async () =>
    Response.json(
      {
        error: "OIDC session expired",
        code: "oidc_session_expired",
        auth: "oidc",
        loginUrl: "/oauth/login",
      },
      { status: 401 },
    )) as typeof fetch;

  await installMockAuthFetch(mockFetch);
  const res = await fetch("/api/providers");
  expect(res.status).toBe(401);
  expect(promptCalls).toBe(0);
  expect(notifyCount).toBe(1);
  expect(getOidcSessionExpired()).toEqual({
    expired: true,
    loginUrl: "/oauth/login",
  });

  window.history.replaceState(null, "", "/#providers");
  expect(buildOidcLoginUrl()).toBe("/oauth/login?return_to=%2F%23providers");
  unsubscribe();
  unsubscribeDialog();
});

test("manual token recovery settles the original 401 when no dialog listener is installed", async () => {
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      "http://localhost/",
    );
    if (url.pathname === "/") {
      return new Response("unauthorized", { status: 401 });
    }
    return new Response("unauthorized", { status: 401 });
  }) as typeof fetch;
  await installMockAuthFetch(mockFetch);

  const res = await fetch("/api/config");
  expect(res.status).toBe(401);
  expect(getAdminTokenRequestState().open).toBe(false);
});

test("unmount settlement resolves waiters without marking user cancellation", async () => {
  const mockFetch = (async () =>
    new Response("unauthorized", { status: 401 })) as typeof fetch;
  const unsubscribe = subscribeAdminTokenRequest(() => {
    // Listener intentionally does not answer; unmount settlement owns settlement.
  });
  await installMockAuthFetch(mockFetch);

  const first = fetch("/api/config");
  for (let attempt = 0; attempt < 20; attempt++) {
    if (getAdminTokenRequestState().open) break;
    await Promise.resolve();
  }
  expect(getAdminTokenRequestState()).toEqual({ open: true, cancelled: false });

  settleAdminTokenRequestOnUnmount();
  expect(getAdminTokenRequestState()).toEqual({
    open: false,
    cancelled: false,
  });
  expect((await first).status).toBe(401);

  const second = fetch("/api/config");
  for (let attempt = 0; attempt < 20; attempt++) {
    if (getAdminTokenRequestState().open) break;
    await Promise.resolve();
  }
  expect(getAdminTokenRequestState()).toEqual({ open: true, cancelled: false });
  cancelAdminTokenRequest();
  expect((await second).status).toBe(401);
  unsubscribe();
});

test("test reset notifies current admin-token subscribers before clearing them", () => {
  const seen: { open: boolean; cancelled: boolean }[] = [];
  const unsubscribe = subscribeAdminTokenRequest(() => {
    seen.push({ ...getAdminTokenRequestState() });
  });
  reopenAdminTokenRequest();
  expect(seen.at(-1)).toEqual({ open: true, cancelled: false });

  resetApiAuthFetchForTests();
  expect(seen.at(-1)).toEqual({ open: false, cancelled: false });
  unsubscribe();
});

test("unmount settlement preserves an explicit user cancellation", () => {
  reopenAdminTokenRequest();
  cancelAdminTokenRequest();
  settleAdminTokenRequestOnUnmount();
  expect(getAdminTokenRequestState()).toEqual({
    open: false,
    cancelled: true,
  });
});

test("cancelling during session re-bootstrap prevents a late admin-token dialog", async () => {
  let resolveBootstrap: ((response: Response) => void) | undefined;
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      "http://localhost/",
    );
    if (url.pathname === "/") {
      return await new Promise<Response>((resolve) => {
        resolveBootstrap = resolve;
      });
    }
    return new Response("unauthorized", { status: 401 });
  }) as typeof fetch;
  const unsubscribe = subscribeAdminTokenRequest(() => {
    // Listener intentionally does not answer; cancellation owns settlement.
  });
  await installMockAuthFetch(mockFetch);

  const pending = fetch("/api/config");
  for (let attempt = 0; attempt < 10 && !resolveBootstrap; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(resolveBootstrap).toBeDefined();

  cancelAdminTokenRequest();
  resolveBootstrap!(new Response("unauthorized", { status: 401 }));
  const res = await pending;
  expect(res.status).toBe(401);
  expect(getAdminTokenRequestState().open).toBe(false);
  unsubscribe();
});

test("an older successful API response does not clear a newer OIDC expiry signal", async () => {
  let resolveSlow: ((response: Response) => void) | undefined;
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      "http://localhost/",
    );
    if (url.pathname === "/api/slow") {
      return await new Promise<Response>((resolve) => {
        resolveSlow = resolve;
      });
    }
    if (url.pathname === "/api/expired") {
      return Response.json(
        {
          error: "OIDC session expired",
          code: "oidc_session_expired",
          auth: "oidc",
          loginUrl: "/oauth/login",
        },
        { status: 401 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  await installMockAuthFetch(mockFetch);

  const slow = fetch("/api/slow");
  const expired = await fetch("/api/expired");
  expect(expired.status).toBe(401);
  expect(getOidcSessionExpired().expired).toBe(true);

  resolveSlow!(new Response("{}", { status: 200 }));
  expect((await slow).status).toBe(200);
  expect(getOidcSessionExpired()).toEqual({
    expired: true,
    loginUrl: "/oauth/login",
  });
});

test("installApiAuthFetch publishes and dismisses permission-denied state on 403 insufficient_role and oidc_forbidden", async () => {
  const seen: ReturnType<typeof getPermissionDeniedState>[] = [];
  const unsubscribe = subscribePermissionDenied(() => {
    seen.push(getPermissionDeniedState());
  });

  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      "http://localhost/",
    );
    if (url.pathname === "/api/stop") {
      return Response.json(
        {
          error: "Insufficient management role",
          code: "insufficient_role",
          requiredRole: "owner",
          role: "operator",
        },
        { status: 403 },
      );
    }
    if (url.pathname === "/api/usage") {
      return Response.json(
        {
          error: "OIDC access denied",
          code: "oidc_forbidden",
          auth: "oidc",
        },
        { status: 403 },
      );
    }
    return new Response("forbidden plain text", { status: 403 });
  }) as typeof fetch;

  await installMockAuthFetch(mockFetch);

  // Non-JSON 403 is ignored without throwing
  const plainRes = await fetch("/api/plain");
  expect(plainRes.status).toBe(403);
  expect(getPermissionDeniedState().denied).toBe(false);

  // Structured insufficient_role publishes banner state and keeps caller body readable
  const stopRes = await fetch("/api/stop", { method: "POST" });
  expect(stopRes.status).toBe(403);
  expect(await stopRes.json()).toMatchObject({ code: "insufficient_role" });
  expect(getPermissionDeniedState()).toEqual({
    denied: true,
    code: "insufficient_role",
    requiredRole: "owner",
    role: "operator",
  });

  dismissPermissionDenied();
  expect(getPermissionDeniedState()).toEqual({
    denied: false,
    code: null,
    requiredRole: null,
    role: null,
  });

  // Structured oidc_forbidden publishes revoked-access banner state
  const usageRes = await fetch("/api/usage");
  expect(usageRes.status).toBe(403);
  expect(getPermissionDeniedState()).toEqual({
    denied: true,
    code: "oidc_forbidden",
    requiredRole: null,
    role: null,
  });
  expect(seen.length).toBeGreaterThanOrEqual(3);
  unsubscribe();
});

test("dismissing the permission banner suppresses a 403 inspection already in flight", async () => {
  let resolveJson: ((payload: object) => void) | null = null;
  const jsonPromise = new Promise<object>((resolve) => {
    resolveJson = resolve;
  });
  const response = {
    status: 403,
    clone: () => ({ json: () => jsonPromise }),
  } as unknown as Response;

  const inspection = inspectForbiddenResponse(
    response,
    capturePermissionDeniedInspection(),
  );
  await Promise.resolve();
  dismissPermissionDenied();
  resolveJson?.({
    error: "Insufficient management role",
    code: "insufficient_role",
    requiredRole: "owner",
    role: "operator",
  });
  await inspection;

  expect(getPermissionDeniedState()).toEqual({
    denied: false,
    code: null,
    requiredRole: null,
    role: null,
  });
});

test("an older concurrent 403 cannot overwrite the newer 403 banner state", async () => {
  let resolveOlder: ((payload: object) => void) | null = null;
  let resolveNewer: ((payload: object) => void) | null = null;
  const olderJson = new Promise<object>((resolve) => {
    resolveOlder = resolve;
  });
  const newerJson = new Promise<object>((resolve) => {
    resolveNewer = resolve;
  });
  const responseFor = (promise: Promise<object>) =>
    ({
      status: 403,
      clone: () => ({ json: () => promise }),
    }) as unknown as Response;

  const olderToken = capturePermissionDeniedInspection();
  const newerToken = capturePermissionDeniedInspection();
  const olderInspection = inspectForbiddenResponse(
    responseFor(olderJson),
    olderToken,
  );
  const newerInspection = inspectForbiddenResponse(
    responseFor(newerJson),
    newerToken,
  );

  resolveNewer?.({
    code: "insufficient_role",
    requiredRole: "owner",
    role: "viewer",
  });
  await newerInspection;
  expect(getPermissionDeniedState()).toMatchObject({
    denied: true,
    requiredRole: "owner",
    role: "viewer",
  });

  resolveOlder?.({
    code: "insufficient_role",
    requiredRole: "operator",
    role: "owner",
  });
  await olderInspection;
  expect(getPermissionDeniedState()).toMatchObject({
    denied: true,
    requiredRole: "owner",
    role: "viewer",
  });
});

test("a token captured before dismissal suppresses its late 403 even when inspection starts later", async () => {
  const inspectionToken = capturePermissionDeniedInspection();
  dismissPermissionDenied();
  await inspectForbiddenResponse(
    {
      status: 403,
      clone: () => ({
        json: async () => ({
          code: "insufficient_role",
          requiredRole: "owner",
          role: "operator",
        }),
      }),
    } as unknown as Response,
    inspectionToken,
  );

  expect(getPermissionDeniedState()).toEqual({
    denied: false,
    code: null,
    requiredRole: null,
    role: null,
  });
});

test("resetApiAuthFetchForTests keeps mounted permission-denied subscribers notified on subsequent denials", async () => {
  const seen: ReturnType<typeof getPermissionDeniedState>[] = [];
  const unsubscribe = subscribePermissionDenied(() => {
    seen.push(getPermissionDeniedState());
  });

  resetApiAuthFetchForTests();

  const mockFetch = (async () =>
    Response.json(
      {
        error: "OIDC access denied",
        code: "oidc_forbidden",
      },
      { status: 403 },
    )) as typeof fetch;

  await installMockAuthFetch(mockFetch);
  const res = await fetch("/api/usage");
  expect(res.status).toBe(403);
  expect(
    seen.some((entry) => entry.denied && entry.code === "oidc_forbidden"),
  ).toBe(true);
  unsubscribe();
});

test("newer unrecognized or non-JSON 403s do not advance the watermark or hide an older valid denial", async () => {
  let resolveOlder: ((payload: object) => void) | null = null;
  const olderJson = new Promise<object>((resolve) => {
    resolveOlder = resolve;
  });
  const olderToken = capturePermissionDeniedInspection();
  const unrecognizedToken = capturePermissionDeniedInspection();
  const nonJsonToken = capturePermissionDeniedInspection();

  const olderInspection = inspectForbiddenResponse(
    {
      status: 403,
      clone: () => ({ json: () => olderJson }),
    } as unknown as Response,
    olderToken,
  );

  // Newer 403 with an unrecognized code resolves first.
  await inspectForbiddenResponse(
    Response.json({ code: "some_other_forbidden" }, { status: 403 }),
    unrecognizedToken,
  );
  // Newer 403 with a non-JSON body resolves next.
  await inspectForbiddenResponse(
    new Response("plain text forbidden", { status: 403 }),
    nonJsonToken,
  );
  expect(getPermissionDeniedState().denied).toBe(false);

  // Older valid permission denial must still apply.
  resolveOlder?.({
    code: "insufficient_role",
    requiredRole: "owner",
    role: "operator",
  });
  await olderInspection;
  expect(getPermissionDeniedState()).toEqual({
    denied: true,
    code: "insufficient_role",
    requiredRole: "owner",
    role: "operator",
  });
});
