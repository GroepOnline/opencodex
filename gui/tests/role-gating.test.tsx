import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import {
  ManagementRoleContext,
  roleSatisfies,
  type ManagementRole,
} from "../src/management-role";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { ResponseCachePanel } from "../src/ops-panels";
import DangerZone from "../src/features/system/components/DangerZone";
import PermissionDeniedBanner from "../src/app/PermissionDeniedBanner";
import { seedDicts } from "./helpers/locales";

await seedDicts();

const globals = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "fetch",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;
const previous = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  win = new Window({ url: "http://localhost/#systeem" });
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
  host = document.createElement("div");
  document.body.append(host);
  root = (await import("react-dom/client")).createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  clearClientResourceStoresForTests();
  win.close();
  for (const key of globals) {
    const descriptor = previous.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

describe("roleSatisfies hierarchy", () => {
  test("enforces viewer < operator < owner, keeps explicit loopback null unrestricted and denies unknown or unresolved null roles", () => {
    expect(roleSatisfies(null, "owner")).toBe(false);
    expect(roleSatisfies(null, "owner", "unknown")).toBe(false);
    expect(roleSatisfies(null, "owner", "none")).toBe(true);
    expect(roleSatisfies(null, "owner", "cf-access")).toBe(false);
    expect(roleSatisfies(null, "viewer", "oidc")).toBe(false);
    expect(roleSatisfies(null, "owner", "oidc")).toBe(false);
    expect(roleSatisfies("viewer", "viewer")).toBe(true);
    expect(roleSatisfies("viewer", "operator")).toBe(false);
    expect(roleSatisfies("viewer", "owner")).toBe(false);
    expect(roleSatisfies("operator", "operator")).toBe(true);
    expect(roleSatisfies("operator", "owner")).toBe(false);
    expect(roleSatisfies("owner", "owner")).toBe(true);
  });
});

describe("Role-gated controls", () => {
  const renderWithRole = async (role: ManagementRole | null) => {
    globalThis.fetch = (async () =>
      Response.json({
        enabled: true,
        size: 3,
        ttlMs: 60_000,
        maxEntries: 100,
        maxBodyBytes: 65_536,
        persist: false,
        stats: {
          hits: 4,
          misses: 2,
          stores: 2,
          evictions: 0,
          expired: 0,
          tooLarge: 0,
        },
      })) as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <ManagementRoleContext
            value={{ role, source: role ? "oidc" : "none" }}
          >
            <ResponseCachePanel apiBase="" />
            <DangerZone />
          </ManagementRoleContext>
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
  };

  test("viewer sees ResponseCachePanel clear and DangerZone stop disabled with role tooltips", async () => {
    await renderWithRole("viewer");

    const clearBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Clear cache"),
    );
    const stopBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Stop"),
    );

    expect(clearBtn).toBeDefined();
    expect(clearBtn?.disabled).toBe(true);
    expect(clearBtn?.getAttribute("title")).toBe("Requires Operator role");

    expect(stopBtn).toBeDefined();
    expect(stopBtn?.disabled).toBe(true);
    expect(stopBtn?.getAttribute("title")).toBe("Requires Owner role");
  });

  test("operator has cache clear enabled while DangerZone stop stays disabled with owner tooltip", async () => {
    await renderWithRole("operator");

    const clearBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Clear cache"),
    );
    const stopBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Stop"),
    );

    expect(clearBtn?.disabled).toBe(false);
    expect(clearBtn?.getAttribute("title")).toBeNull();

    expect(stopBtn?.disabled).toBe(true);
    expect(stopBtn?.getAttribute("title")).toBe("Requires Owner role");
  });

  test("owner and loopback null sessions have both controls enabled", async () => {
    for (const role of ["owner", null] as const) {
      await renderWithRole(role);
      const clearBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Clear cache"),
      );
      const stopBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Stop"),
      );
      expect(clearBtn?.disabled).toBe(false);
      expect(stopBtn?.disabled).toBe(false);
    }
  });

  test("does not show clear-failed error when cache clear succeeds and follow-up refresh fails", async () => {
    let refreshCount = 0;
    let clearedCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/response-cache/clear")) {
        return new Response(null, { status: 200 });
      }
      refreshCount += 1;
      if (refreshCount === 1) {
        return Response.json({
          enabled: true,
          size: 3,
          ttlMs: 60_000,
          maxEntries: 100,
          maxBodyBytes: 65_536,
          persist: false,
          stats: {
            hits: 4,
            misses: 2,
            stores: 2,
            evictions: 0,
            expired: 0,
            tooLarge: 0,
          },
        });
      }
      return new Response("upstream error", { status: 500 });
    }) as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <ManagementRoleContext value={{ role: "operator", source: "oidc" }}>
            <ResponseCachePanel
              apiBase=""
              onCleared={() => {
                clearedCount += 1;
              }}
            />
          </ManagementRoleContext>
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const clearBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Clear cache"),
    );
    await act(async () => {
      clearBtn?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(clearedCount).toBe(1);
    expect(host.textContent).not.toContain("Failed to clear");
  });

  test("DangerZone reports actual HTTP 500 status when stop fails without server message", async () => {
    globalThis.fetch = (async () =>
      new Response("", { status: 500 })) as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <ManagementRoleContext value={{ role: "owner", source: "oidc" }}>
            <DangerZone />
          </ManagementRoleContext>
        </LanguageProvider>,
      );
    });

    const stopBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Stop"),
    );
    await act(async () => {
      stopBtn?.click();
    });
    const confirmBtn = Array.from(document.querySelectorAll("button")).find(
      (btn) => btn !== stopBtn && btn.textContent?.includes("Stop"),
    );
    await act(async () => {
      confirmBtn?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(host.textContent).toContain("HTTP 500");
    expect(host.textContent).not.toContain("HTTP 403");
  });

  test("a missing ManagementRoleContext provider fails privileged controls closed", async () => {
    globalThis.fetch = (async () =>
      Response.json({
        enabled: true,
        size: 3,
        ttlMs: 60_000,
        maxEntries: 100,
        maxBodyBytes: 65_536,
        persist: false,
        stats: {
          hits: 4,
          misses: 2,
          stores: 2,
          evictions: 0,
          expired: 0,
          tooLarge: 0,
        },
      })) as typeof fetch;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <ResponseCachePanel apiBase="" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const clearBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Clear cache"),
    );
    expect(clearBtn?.disabled).toBe(true);
    expect(clearBtn?.getAttribute("title")).toBe("Requires Operator role");
  });

  test("an in-flight pre-clear poll cannot overwrite fresh post-clear stats", async () => {
    const cacheView = (hits: number): object => ({
      enabled: true,
      size: 3,
      ttlMs: 60_000,
      maxEntries: 100,
      maxBodyBytes: 65_536,
      persist: false,
      stats: {
        hits,
        misses: 2,
        stores: 2,
        evictions: 0,
        expired: 0,
        tooLarge: 0,
      },
    });
    let cacheReads = 0;
    let resolveStalePoll: ((response: Response) => void) | null = null;
    const stalePoll = new Promise<Response>((resolve) => {
      resolveStalePoll = resolve;
    });
    const intervalCallbacks: (() => void)[] = [];
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    globalThis.setInterval = ((callback: () => void) => {
      intervalCallbacks.push(callback);
      return 1 as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = (() => undefined) as typeof clearInterval;

    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/response-cache/clear")) {
          return new Response(null, { status: 200 });
        }
        cacheReads += 1;
        if (cacheReads === 1) return Response.json(cacheView(7));
        if (cacheReads === 2) return stalePoll;
        return Response.json(cacheView(41));
      }) as typeof fetch;

      await act(async () => {
        root.render(
          <LanguageProvider>
            <ManagementRoleContext value={{ role: "operator", source: "oidc" }}>
              <ResponseCachePanel apiBase="" />
            </ManagementRoleContext>
          </LanguageProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
      });
      const values = () =>
        Array.from(host.querySelectorAll(".stat-strip-waarde")).map(
          (node) => node.textContent,
        );
      expect(values()[2]).toBe("7");
      expect(intervalCallbacks).toHaveLength(1);

      await act(async () => {
        intervalCallbacks[0]?.();
      });
      const clearBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Clear cache"),
      );
      await act(async () => {
        clearBtn?.click();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(values()[2]).toBe("41");

      resolveStalePoll?.(Response.json(cacheView(7)));
      await act(async () => {
        await Promise.resolve();
      });
      expect(values()[2]).toBe("41");
    } finally {
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }
  });
});

describe("PermissionDeniedBanner", () => {
  test("renders required role copy and dismiss button for insufficient_role", async () => {
    let dismissed = false;
    await act(async () => {
      root.render(
        <LanguageProvider>
          <PermissionDeniedBanner
            state={{
              denied: true,
              code: "insufficient_role",
              requiredRole: "owner",
              role: "operator",
            }}
            onDismiss={() => {
              dismissed = true;
            }}
          />
        </LanguageProvider>,
      );
    });

    const banner = host.querySelector('[role="alert"]');
    expect(banner?.textContent).toContain(
      "This action requires the Owner role (your active role is Operator).",
    );
    const closeBtn = banner?.querySelector<HTMLButtonElement>(
      "button.permission-denied-dismiss",
    );
    expect(closeBtn).not.toBeNull();
    await act(async () => closeBtn?.click());
    expect(dismissed).toBe(true);
  });

  test("renders sign-out link for oidc_forbidden", async () => {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <PermissionDeniedBanner
            state={{
              denied: true,
              code: "oidc_forbidden",
              requiredRole: null,
              role: null,
            }}
            onDismiss={() => {
              /* noop */
            }}
          />
        </LanguageProvider>,
      );
    });

    const link = host.querySelector<HTMLAnchorElement>(
      'a.session-expired-action[href="/oauth/logout"]',
    );
    expect(link).not.toBeNull();
    expect(link?.textContent).toBe("Sign out and switch account");
  });

  test("does not label an unrecognized runtime role as Viewer", async () => {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <PermissionDeniedBanner
            state={{
              denied: true,
              code: "insufficient_role",
              requiredRole: "owner",
              role: "auditor" as unknown as ManagementRole,
            }}
            onDismiss={() => {
              /* noop */
            }}
          />
        </LanguageProvider>,
      );
    });

    const banner = host.querySelector('[role="alert"]');
    expect(banner?.textContent).toContain(
      "This action requires the Owner role.",
    );
    expect(banner?.textContent).not.toContain("Viewer");
  });
});
