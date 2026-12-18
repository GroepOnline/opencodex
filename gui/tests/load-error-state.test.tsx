import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactElement } from "react";
import type { Root } from "react-dom/client";
import { LoadErrorState } from "../src/components/primitives/load-error-state";
import { LanguageProvider } from "../src/i18n/provider";
import ApiKeys from "../src/pages/ApiKeys";
import ClaudeCode from "../src/pages/ClaudeCode";
import Combos from "../src/pages/Combos";
import Providers from "../src/pages/Providers";
import Startup from "../src/pages/Startup";
import Storage from "../src/pages/Storage";
import Subagents from "../src/pages/Subagents";
import { seedDicts } from "./helpers/locales";

await seedDicts();

const GLOBALS = [
  "document",
  "window",
  "navigator",
  "localStorage",
  "sessionStorage",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

const originalFetch = globalThis.fetch;
let previousDescriptors: Partial<
  Record<(typeof GLOBALS)[number], PropertyDescriptor>
>;
let testWindow: Window;

beforeEach(() => {
  previousDescriptors = {};
  for (const key of GLOBALS) {
    previousDescriptors[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  }
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperty(testWindow.navigator, "language", {
    configurable: true,
    value: "en-US",
  });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  testWindow.sessionStorage.clear();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  testWindow.close();
  for (const key of GLOBALS) {
    const desc = previousDescriptors[key];
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

async function flush(ms = 10): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => testWindow.setTimeout(resolve, ms));
    await Promise.resolve();
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1500,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitFor timed out");
    }
    await flush(10);
  }
}

async function mount(
  element: ReactElement,
): Promise<{ container: HTMLElement; unmount: () => Promise<void> }> {
  const container = testWindow.document.createElement(
    "div",
  ) as unknown as HTMLElement;
  testWindow.document.body.appendChild(container as never);
  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider>{element}</LanguageProvider>);
  });
  await flush(15);
  return {
    container,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function findRetryButton(
  container: HTMLElement,
): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (btn) => btn.textContent?.trim() === "Retry",
  );
}

describe("LoadErrorState primitive", () => {
  test("panel variant renders role=alert, title, detail, and disabled-while-retrying Retry button", async () => {
    let retries = 0;
    const mounted = await mount(
      <LoadErrorState
        title="Could not load settings"
        detail="HTTP 403 Forbidden"
        onRetry={() => {
          retries += 1;
        }}
      />,
    );
    try {
      const alert = mounted.container.querySelector('[role="alert"]');
      expect(alert).toBeTruthy();
      expect(alert?.textContent).toContain("Could not load settings");
      expect(alert?.textContent).toContain("HTTP 403 Forbidden");
      const retry = findRetryButton(mounted.container);
      expect(retry).toBeTruthy();
      expect(retry?.disabled).toBe(false);
      await act(async () => {
        retry!.click();
      });
      expect(retries).toBe(1);
    } finally {
      await mounted.unmount();
    }
  });

  test("inline variant deduplicates identical detail and disables Retry when isRetrying is true", async () => {
    const mounted = await mount(
      <LoadErrorState
        variant="inline"
        title="Failed to load config"
        detail="Failed to load config"
        isRetrying={true}
        onRetry={() => {
          /* noop */
        }}
      />,
    );
    try {
      const alert = mounted.container.querySelector('[role="alert"]');
      expect(alert).toBeTruthy();
      expect(alert?.className).toContain("notice-err");
      expect(
        mounted.container.querySelector(".load-error-inline__detail"),
      ).toBeNull();
      const retry = findRetryButton(mounted.container);
      expect(retry?.disabled).toBe(true);
    } finally {
      await mounted.unmount();
    }
  });
});

describe("Seven management pages error diagnostics and retry recovery", () => {
  test("ClaudeCode keeps PageHeader on 403 error, disables Retry in flight, and recovers", async () => {
    let attempts = 0;
    let resolveRetry: (() => void) | undefined;
    globalThis.fetch = (async (input) => {
      if (String(input).endsWith("/api/claude-code")) {
        attempts += 1;
        if (attempts === 1) {
          return Response.json(
            { error: "admin token required" },
            { status: 403 },
          );
        }
        await new Promise<void>((resolve) => {
          resolveRetry = resolve;
        });
        return Response.json({
          enabled: true,
          authMode: "proxy",
          autoConnectSupported: false,
          systemEnv: false,
          fastMode: null,
          maxContextTokens: null,
          autoContext: true,
          autoCompactWindow: null,
          injectAgents: true,
          smallFastModel: "",
          effectiveModelEnv: {},
          available: ["openai/gpt-5"],
          aliases: [],
          port: 10100,
          modelMap: {},
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const mounted = await mount(<ClaudeCode apiBase="http://localhost" />);
    try {
      await waitFor(() =>
        (mounted.container.textContent ?? "").includes("admin token required"),
      );
      expect(
        mounted.container.querySelector(".page-head h2")?.textContent,
      ).toContain("Claude Code");
      expect(
        mounted.container.querySelector('[role="alert"]')?.textContent,
      ).toContain("Failed to load Claude settings");

      const retry = findRetryButton(mounted.container);
      expect(retry).toBeTruthy();
      await act(async () => {
        retry!.click();
      });
      expect(findRetryButton(mounted.container)?.disabled).toBe(true);

      await act(async () => {
        resolveRetry?.();
      });
      await waitFor(() =>
        Boolean(mounted.container.querySelector(".claudecode-workspace-root")),
      );
      expect(mounted.container.textContent).not.toContain(
        "admin token required",
      );
    } finally {
      await mounted.unmount();
    }
  });

  test("Storage surfaces 500 server error, disables Retry in flight, and recovers", async () => {
    let attempts = 0;
    let resolveRetry: (() => void) | undefined;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.includes("/api/storage/cleanup-policy")) {
        return Response.json({
          enabled: false,
          trigger: { archivedBytesOver: 1024 },
          target: { removeOldestPercent: 25 },
          schedule: "manual",
          mode: "quarantine",
        });
      }
      if (url.includes("/api/storage/trash"))
        return Response.json({ entries: [] });
      if (url.endsWith("/api/storage")) {
        attempts += 1;
        if (attempts === 1) {
          return Response.json(
            { error: "disk scan permission denied" },
            { status: 500 },
          );
        }
        await new Promise<void>((resolve) => {
          resolveRetry = resolve;
        });
        return Response.json({
          codexHome: "/tmp/codex-home",
          generatedAt: Date.now(),
          total: { bytes: 1024, fileCount: 3 },
          buckets: [
            { key: "other", label: "Other", bytes: 1024, fileCount: 3 },
          ],
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const mounted = await mount(<Storage apiBase="http://localhost" />);
    try {
      await waitFor(() =>
        (mounted.container.textContent ?? "").includes(
          "disk scan permission denied",
        ),
      );
      const alert = mounted.container.querySelector('[role="alert"]');
      expect(alert).toBeTruthy();
      expect(alert?.textContent).toContain("disk scan permission denied");

      const retry = findRetryButton(mounted.container);
      expect(retry).toBeTruthy();
      await act(async () => {
        retry!.click();
      });
      expect(findRetryButton(mounted.container)?.disabled).toBe(true);

      await act(async () => {
        resolveRetry?.();
      });
      await waitFor(() =>
        (mounted.container.textContent ?? "").includes("/tmp/codex-home"),
      );
      expect(mounted.container.textContent).not.toContain(
        "disk scan permission denied",
      );
    } finally {
      await mounted.unmount();
    }
  });

  test("Startup surfaces /api/startup-health error detail and recovers on Retry", async () => {
    let attempts = 0;
    let resolveRetry: (() => void) | undefined;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith("/healthz"))
        return Response.json({ version: "1.5.33", uptime: 42 });
      if (url.endsWith("/api/settings")) return Response.json({});
      if (url.endsWith("/api/startup-health")) {
        attempts += 1;
        if (attempts === 1) {
          return Response.json(
            { error: "launchd probe failed" },
            { status: 500 },
          );
        }
        await new Promise<void>((resolve) => {
          resolveRetry = resolve;
        });
        return Response.json({
          status: "protected",
          routingKind: "opencodex-local",
          routingInjected: true,
          localRoutingDependency: true,
          autostartEnabled: true,
          rebootSafe: true,
          protection: "service",
          serviceInstalled: true,
          serviceViable: true,
          serviceEnabled: true,
          serviceRunning: true,
          serviceStale: false,
          serviceConflict: false,
          serviceSupported: true,
          shimInstalled: true,
          shimHealthy: true,
          shimCoverage: "full",
          platform: "darwin",
          recommendedCommand: "ocx doctor",
          diagnosticStale: false,
          commands: {
            installService: "ocx service install",
            installShim: "ocx shim install",
            restoreNative: "ocx restore",
          },
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const mounted = await mount(<Startup apiBase="http://localhost" />);
    try {
      await waitFor(() =>
        (mounted.container.textContent ?? "").includes("launchd probe failed"),
      );
      const alert = mounted.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain(
        "Could not read startup protection.",
      );
      expect(alert?.textContent).toContain("launchd probe failed");

      const retry = findRetryButton(mounted.container);
      expect(retry).toBeTruthy();
      await act(async () => {
        retry!.click();
      });
      expect(findRetryButton(mounted.container)?.disabled).toBe(true);

      await act(async () => {
        resolveRetry?.();
      });
      await waitFor(
        () =>
          !(mounted.container.textContent ?? "").includes(
            "launchd probe failed",
          ),
      );
      expect(attempts).toBeGreaterThanOrEqual(2);
    } finally {
      await mounted.unmount();
    }
  });

  test("ApiKeys preserves load, create, delete, and model errors with inline retry controls", async () => {
    let keyGets = 0;
    let modelGets = 0;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/v1/models")) {
        return new Response("unauthorized", { status: 401 });
      }
      if (url.endsWith("/api/models")) {
        modelGets += 1;
        if (modelGets === 1) {
          return Response.json(
            { error: "model registry offline" },
            { status: 503 },
          );
        }
        return Response.json([
          {
            provider: "openai",
            id: "gpt-5",
            namespaced: "openai/gpt-5",
            enabled: true,
          },
        ]);
      }
      if (url.endsWith("/api/keys") && method === "GET") {
        keyGets += 1;
        if (keyGets === 1) {
          return Response.json({ error: "keyring locked" }, { status: 403 });
        }
        return Response.json({
          keys: [
            {
              id: "k1",
              name: "ci-key",
              prefix: "ocx_ci",
              createdAt: "2026-01-01T00:00:00Z",
            },
          ],
          baseUrl: "http://127.0.0.1:10100/v1",
          endpoint: "http://127.0.0.1:10100/v1/responses",
          claudeCodeEnabled: true,
        });
      }
      if (url.endsWith("/api/keys") && method === "POST") {
        return Response.json({ error: "key quota exceeded" }, { status: 403 });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const mounted = await mount(<ApiKeys apiBase="http://localhost" />);
    try {
      await waitFor(() =>
        (mounted.container.textContent ?? "").includes("keyring locked"),
      );
      expect(mounted.container.textContent).toContain(
        "Could not load API keys.",
      );
      expect(mounted.container.textContent).toContain("model registry offline");

      // Retry keys from the inline error banner
      const retryButtons = [
        ...mounted.container.querySelectorAll<HTMLButtonElement>("button"),
      ].filter((btn) => btn.textContent?.trim() === "Retry");
      expect(retryButtons.length).toBeGreaterThanOrEqual(2);

      await act(async () => {
        retryButtons[0]!.click();
      });
      await waitFor(() =>
        (mounted.container.textContent ?? "").includes("ci-key"),
      );
      expect(mounted.container.textContent).not.toContain("keyring locked");

      // Retry models from the models panel
      const modelsRetry = findRetryButton(mounted.container);
      expect(modelsRetry).toBeTruthy();
      await act(async () => {
        modelsRetry!.click();
      });
      await waitFor(() =>
        (mounted.container.textContent ?? "").includes("openai/gpt-5"),
      );
      expect(mounted.container.textContent).not.toContain(
        "model registry offline",
      );

      // Create key error preserves server detail
      const generate = [
        ...mounted.container.querySelectorAll<HTMLButtonElement>("button"),
      ].find((btn) => btn.textContent?.includes("Generate"));
      expect(generate).toBeTruthy();
      await act(async () => {
        generate!.click();
      });
      await waitFor(() =>
        (mounted.container.textContent ?? "").includes("key quota exceeded"),
      );
      expect(mounted.container.textContent).toContain(
        "Could not create API key.",
      );
    } finally {
      await mounted.unmount();
    }
  });

  test("Providers preserves /api/config error detail and recovers on Retry", async () => {
    let configAttempts = 0;
    let resolveRetry: (() => void) | undefined;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith("/api/config")) {
        configAttempts += 1;
        if (configAttempts === 1) {
          return Response.json(
            { error: "config file corrupted" },
            { status: 500 },
          );
        }
        await new Promise<void>((resolve) => {
          resolveRetry = resolve;
        });
        return Response.json({
          defaultProvider: "openai",
          providers: {
            openai: { adapter: "openai", baseUrl: "https://api.openai.com/v1" },
          },
        });
      }
      if (url.includes("/api/availability"))
        return Response.json({ providers: [] });
      if (url.includes("/api/oauth/providers"))
        return Response.json({ providers: [] });
      if (url.includes("/api/provider-presets"))
        return Response.json({ providers: [] });
      if (url.includes("/api/usage")) return Response.json({ providers: [] });
      if (url.includes("/api/codex-auth"))
        return Response.json({ loggedIn: false, accounts: [] });
      if (url.includes("/api/provider-quotas"))
        return Response.json({ providers: [] });
      return Response.json({});
    }) as typeof fetch;

    const mounted = await mount(<Providers apiBase="http://localhost" />);
    try {
      await waitFor(() =>
        (mounted.container.textContent ?? "").includes("config file corrupted"),
      );
      const alert = mounted.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("Failed to load config");
      expect(alert?.textContent).toContain("config file corrupted");

      const retry = findRetryButton(mounted.container);
      expect(retry).toBeTruthy();
      await act(async () => {
        retry!.click();
      });
      expect(findRetryButton(mounted.container)?.disabled).toBe(true);

      await act(async () => {
        resolveRetry?.();
      });
      await waitFor(
        () =>
          !(mounted.container.textContent ?? "").includes(
            "config file corrupted",
          ),
      );
      expect(configAttempts).toBe(2);
    } finally {
      await mounted.unmount();
    }
  });

  test("Subagents preserves /api/subagent-models error detail and recovers on Retry", async () => {
    let attempts = 0;
    let resolveRetry: (() => void) | undefined;
    globalThis.fetch = (async (input) => {
      if (String(input).endsWith("/api/subagent-models")) {
        attempts += 1;
        if (attempts === 1) {
          return Response.json(
            { error: "subagent catalog denied" },
            { status: 403 },
          );
        }
        await new Promise<void>((resolve) => {
          resolveRetry = resolve;
        });
        return Response.json({
          available: ["openai/gpt-5"],
          chosen: ["openai/gpt-5"],
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const mounted = await mount(<Subagents apiBase="http://localhost" />);
    try {
      await waitFor(() =>
        (mounted.container.textContent ?? "").includes(
          "subagent catalog denied",
        ),
      );
      const alert = mounted.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("Failed to load models");
      expect(alert?.textContent).toContain("subagent catalog denied");

      const retry = findRetryButton(mounted.container);
      expect(retry).toBeTruthy();
      await act(async () => {
        retry!.click();
      });
      expect(findRetryButton(mounted.container)?.disabled).toBe(true);

      await act(async () => {
        resolveRetry?.();
      });
      await waitFor(() =>
        (mounted.container.textContent ?? "").includes("openai/gpt-5"),
      );
      expect(mounted.container.textContent).not.toContain(
        "subagent catalog denied",
      );
    } finally {
      await mounted.unmount();
    }
  });

  test("Combos identifies the failing endpoint among /api/combos, /api/config, and /api/models and recovers on Retry", async () => {
    let modelsAttempts = 0;
    let resolveRetry: (() => void) | undefined;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith("/api/combos")) {
        return Response.json({ combos: [] });
      }
      if (url.endsWith("/api/config")) {
        return Response.json({ providers: {} });
      }
      if (url.endsWith("/api/models")) {
        modelsAttempts += 1;
        if (modelsAttempts === 1) {
          return Response.json(
            { error: "catalog backend unreachable" },
            { status: 503 },
          );
        }
        await new Promise<void>((resolve) => {
          resolveRetry = resolve;
        });
        return Response.json([
          { provider: "openai", id: "gpt-5", namespaced: "openai/gpt-5" },
        ]);
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const mounted = await mount(<Combos apiBase="http://localhost" />);
    try {
      await waitFor(() =>
        (mounted.container.textContent ?? "").includes(
          "catalog backend unreachable",
        ),
      );
      const alert = mounted.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("Could not load combos.");
      expect(alert?.textContent).toContain(
        "/api/models: catalog backend unreachable",
      );

      const retry = findRetryButton(mounted.container);
      expect(retry).toBeTruthy();
      await act(async () => {
        retry!.click();
      });
      expect(findRetryButton(mounted.container)?.disabled).toBe(true);

      await act(async () => {
        resolveRetry?.();
      });
      await waitFor(
        () =>
          !(mounted.container.textContent ?? "").includes(
            "catalog backend unreachable",
          ),
      );
      expect(modelsAttempts).toBe(2);
    } finally {
      await mounted.unmount();
    }
  });
});
