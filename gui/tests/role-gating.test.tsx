import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { setActiveLocale } from "../src/i18n/shared";
import {
  RoleGate,
  RoleProvider,
  useCanPerform,
  useManagementRole,
} from "../src/role-context";
import type { ManagementRole } from "../src/session-identity";
import DangerZone from "../src/features/system/components/DangerZone";
import MemoryObservabilityCard from "../src/components/MemoryObservabilityCard";
import { ResponseCachePanel } from "../src/ops-panels";
import { seedDicts } from "./helpers/locales";

await seedDicts();

const globals = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;
const previous = new Map<string, PropertyDescriptor | undefined>();
const originalFetch = globalThis.fetch;
let win: Window;
let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  win = new Window({ url: "http://localhost/#dashboard" });
  for (const key of globals) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value:
        key === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : key === "window"
            ? win
            : Reflect.get(win, key),
    });
  }
  localStorage.setItem("ocx-lang", "en");
  setActiveLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = (await import("react-dom/client")).createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  globalThis.fetch = originalFetch;
  setActiveLocale("en");
  win.close();
  for (const key of globals) {
    const descriptor = previous.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function RoleProbe() {
  const role = useManagementRole();
  const canViewer = useCanPerform("viewer");
  const canOperator = useCanPerform("operator");
  const canOwner = useCanPerform("owner");
  return (
    <div data-testid="probe">
      {`${role ?? "local"}:${canViewer}:${canOperator}:${canOwner}`}
    </div>
  );
}

const noop = () => undefined;

describe("RoleProvider, RoleGate, and useCanPerform", () => {
  test("enforces tier hierarchy and defaults to unrestricted when role is null", async () => {
    const cases: [ManagementRole | null, string][] = [
      [null, "local:true:true:true"],
      ["viewer", "viewer:true:false:false"],
      ["operator", "operator:true:true:false"],
      ["owner", "owner:true:true:true"],
    ];

    for (const [role, expected] of cases) {
      await act(async () => {
        root.render(
          <LanguageProvider>
            <RoleProvider role={role}>
              <RoleProbe />
            </RoleProvider>
          </LanguageProvider>,
        );
      });
      expect(host.querySelector('[data-testid="probe"]')?.textContent).toBe(
        expected,
      );
    }
  });

  test("RoleGate disables nested controls and renders accessible explanation when denied", async () => {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <RoleProvider role="viewer">
            <RoleGate requiredRole="operator" showHint>
              <button type="button">Clear cache</button>
            </RoleGate>
          </RoleProvider>
        </LanguageProvider>,
      );
    });

    const fieldset = host.querySelector(
      "fieldset",
    ) as HTMLFieldSetElement | null;
    expect(fieldset?.disabled).toBe(true);
    const hint = host.querySelector(".role-gate-hint");
    expect(hint?.textContent).toContain("Operator");
    expect(fieldset?.getAttribute("aria-describedby")).toBe(
      hint?.getAttribute("id") ?? null,
    );
  });

  test("RoleGate passes through cleanly when allowed", async () => {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <RoleProvider role="owner">
            <RoleGate requiredRole="owner">
              <button type="button">Stop proxy</button>
            </RoleGate>
          </RoleProvider>
        </LanguageProvider>,
      );
    });

    expect(host.querySelector("fieldset")).toBeNull();
    expect(host.querySelector(".role-gate-hint")).toBeNull();
    const btn = host.querySelector("button") as HTMLButtonElement | null;
    expect(btn?.disabled).toBe(false);
  });
});

describe("Component role gating and 403 decoding", () => {
  test("DangerZone disables Stop proxy for viewer and operator, enables for owner and local", async () => {
    for (const [role, shouldDisable] of [
      ["viewer", true],
      ["operator", true],
      ["owner", false],
      [null, false],
    ] as [ManagementRole | null, boolean][]) {
      await act(async () => {
        root.render(
          <LanguageProvider>
            <RoleProvider role={role}>
              <DangerZone apiBase="" onStopped={noop} />
            </RoleProvider>
          </LanguageProvider>,
        );
      });

      const btn = host.querySelector("button") as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      expect(btn?.disabled).toBe(shouldDisable);
      if (shouldDisable) {
        expect(btn?.getAttribute("title")).toContain("Owner");
        expect(host.textContent).toContain("Owner");
      }
    }
  });

  test("MemoryObservabilityCard gates Drain & restart at owner tier and surfaces 403 error", async () => {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.includes("/api/system/memory")) {
        return Response.json({
          rssBytes: 64 * 1024 * 1024,
          heapUsedBytes: 32 * 1024 * 1024,
          heapTotalBytes: 48 * 1024 * 1024,
          externalBytes: 0,
          arrayBuffersBytes: 0,
          uptimeSec: 120,
          activeTurnCount: 0,
          limits: {
            rssSoftLimitBytes: 512 * 1024 * 1024,
            rssHardLimitBytes: 1024 * 1024 * 1024,
          },
          watchdogState: "normal",
        });
      }
      if (url.includes("/api/system/restart") && init?.method === "POST") {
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
      return Response.json({});
    }) as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <RoleProvider role="operator">
            <MemoryObservabilityCard apiBase="" />
          </RoleProvider>
        </LanguageProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const operatorBtn = host.querySelector(
      "button",
    ) as HTMLButtonElement | null;
    expect(operatorBtn?.disabled).toBe(true);
    expect(operatorBtn?.getAttribute("title")).toContain("Owner");

    // When allowed (e.g. role drift where server still returns 403), 403 error surfaces cleanly
    await act(async () => {
      root.render(
        <LanguageProvider>
          <RoleProvider role="owner">
            <MemoryObservabilityCard apiBase="" />
          </RoleProvider>
        </LanguageProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    win.confirm = () => true;
    const ownerBtn = host.querySelector("button") as HTMLButtonElement | null;
    expect(ownerBtn?.disabled).toBe(false);
    await act(async () => {
      ownerBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.querySelector(".mem-card-error")?.textContent).toContain(
      "Owner",
    );
  });

  test("ResponseCachePanel disables clear for viewer and surfaces 403 error on POST failure", async () => {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (
        url.includes("/api/response-cache/clear") &&
        init?.method === "POST"
      ) {
        return Response.json(
          {
            error: "Insufficient management role",
            code: "insufficient_role",
            requiredRole: "operator",
            role: "viewer",
          },
          { status: 403 },
        );
      }
      return Response.json({
        enabled: true,
        size: 5,
        maxEntries: 100,
        ttlMs: 60_000,
        stats: {
          hits: 3,
          misses: 2,
          stores: 5,
          evictions: 0,
          expired: 0,
          tooLarge: 0,
        },
      });
    }) as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <RoleProvider role="viewer">
            <ResponseCachePanel apiBase="" onCleared={noop} />
          </RoleProvider>
        </LanguageProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const viewerClearBtn = host.querySelector(
      "button",
    ) as HTMLButtonElement | null;
    expect(viewerClearBtn?.disabled).toBe(true);
    expect(viewerClearBtn?.getAttribute("title")).toContain("Operator");

    await act(async () => {
      root.render(
        <LanguageProvider>
          <RoleProvider role="operator">
            <ResponseCachePanel apiBase="" onCleared={noop} />
          </RoleProvider>
        </LanguageProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const opClearBtn = host.querySelector("button") as HTMLButtonElement | null;
    expect(opClearBtn?.disabled).toBe(false);
    await act(async () => {
      opClearBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "Operator",
    );
  });
});
