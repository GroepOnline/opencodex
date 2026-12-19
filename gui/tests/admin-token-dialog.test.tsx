import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import AdminTokenDialog from "../src/app/AdminTokenDialog";
import AdminTokenBanner from "../src/app/AdminTokenBanner";
import { useShellStatus } from "../src/app/use-shell-status";
import { installApiAuthFetch, resetApiAuthFetchForTests } from "../src/api";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { seedDicts } from "./helpers/locales";

await seedDicts();

const globals = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "fetch",
  "IS_REACT_ACT_ENVIRONMENT",
  "__APP_VERSION__",
] as const;
const previous = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  win = new Window({ url: "http://localhost/#providers" });
  for (const key of globals) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value:
        key === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : key === "__APP_VERSION__"
            ? "1.5.28"
            : key === "window"
              ? win
              : Reflect.get(win, key),
    });
  }
  localStorage.setItem("ocx-lang", "en");
  resetApiAuthFetchForTests();
  clearClientResourceStoresForTests();
  host = document.createElement("div");
  document.body.append(host);
  root = (await import("react-dom/client")).createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  resetApiAuthFetchForTests();
  clearClientResourceStoresForTests();
  win.close();
  for (const key of globals) {
    const descriptor = previous.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

describe("AdminTokenDialog & AdminTokenBanner", () => {
  test("masks input as password, toggles visibility, submits trimmed token, and dismisses on Cancel/Escape", async () => {
    let submitted: string | null = null;
    let cancelled = 0;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <AdminTokenDialog
            open
            onSubmit={(token) => {
              submitted = token;
            }}
            onCancel={() => {
              cancelled += 1;
            }}
          />
        </LanguageProvider>,
      );
    });

    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Admin access required");
    expect(dialog?.textContent).not.toContain("OPENCODEX_ADMIN_AUTH_TOKEN");

    const input = host.querySelector(
      "input.admin-token-input",
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.type).toBe("password");

    const toggle = host.querySelector(
      "button.admin-token-toggle",
    ) as HTMLButtonElement;
    expect(toggle.getAttribute("aria-label")).toBe("Show token");
    await act(async () => {
      toggle.click();
    });
    expect(input.type).toBe("text");
    expect(toggle.getAttribute("aria-label")).toBe("Hide token");

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        win.HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(input, "  secret-admin-token  ");
      input.dispatchEvent(
        new win.Event("input", { bubbles: true }) as unknown as Event,
      );
    });

    const form = host.querySelector("form.admin-token-form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(
        new win.Event("submit", {
          bubbles: true,
          cancelable: true,
        }) as unknown as Event,
      );
    });
    expect(submitted).toBe("secret-admin-token");

    await act(async () => {
      document.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }) as unknown as KeyboardEvent,
      );
    });
    expect(cancelled).toBe(1);
  });

  test("clears typed token and reveal state when the open prop becomes false", async () => {
    const renderDialog = (open: boolean) => (
      <LanguageProvider>
        <AdminTokenDialog open={open} onSubmit={() => {}} onCancel={() => {}} />
      </LanguageProvider>
    );

    await act(async () => {
      root.render(renderDialog(true));
    });
    const input = host.querySelector(
      "input.admin-token-input",
    ) as HTMLInputElement;
    const toggle = host.querySelector(
      "button.admin-token-toggle",
    ) as HTMLButtonElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        win.HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(input, "secret-admin-token");
      input.dispatchEvent(
        new win.Event("input", { bubbles: true }) as unknown as Event,
      );
      toggle.click();
    });
    expect(input.type).toBe("text");

    await act(async () => {
      root.render(renderDialog(false));
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      root.render(renderDialog(true));
    });
    const reopenedInput = host.querySelector(
      "input.admin-token-input",
    ) as HTMLInputElement;
    const reopenedToggle = host.querySelector(
      "button.admin-token-toggle",
    ) as HTMLButtonElement;
    expect(reopenedInput.value).toBe("");
    expect(reopenedInput.type).toBe("password");
    expect(reopenedToggle.getAttribute("aria-label")).toBe("Show token");
  });

  test("AdminTokenBanner renders clickable Unlock recovery trigger", async () => {
    let unlocked = 0;
    await act(async () => {
      root.render(
        <LanguageProvider>
          <AdminTokenBanner
            onUnlock={() => {
              unlocked += 1;
            }}
          />
        </LanguageProvider>,
      );
    });

    const banner = host.querySelector('[role="alert"]');
    expect(banner?.textContent).toContain("Admin access is locked");
    const button = banner?.querySelector("button") as HTMLButtonElement;
    expect(button?.textContent).toBe("Unlock");
    await act(async () => {
      button.click();
    });
    expect(unlocked).toBe(1);
  });
});

describe("useShellStatus OIDC recovery sync", () => {
  test("reloads /api/whoami automatically when an expired OIDC session recovers", async () => {
    let whoamiCalls = 0;
    let phase: "initial" | "expired" | "recovered" = "initial";

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/healthz")) {
        return Response.json({ status: "ok", version: "1.5.28" });
      }
      if (url.includes("/api/whoami")) {
        whoamiCalls += 1;
        if (phase === "recovered") {
          return Response.json({
            email: "restored@example.test",
            source: "oidc",
          });
        }
        return Response.json({
          email: "initial@example.test",
          source: "oidc",
        });
      }
      if (url.includes("/api/providers")) {
        if (phase === "expired") {
          return Response.json(
            {
              code: "oidc_session_expired",
              auth: "oidc",
              loginUrl: "/oauth/login",
            },
            { status: 401 },
          );
        }
        return Response.json({ providers: [] }, { status: 200 });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch;

    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: mockFetch,
    });
    Object.defineProperty(window, "fetch", {
      configurable: true,
      value: mockFetch,
    });
    installApiAuthFetch();
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: window.fetch,
    });

    function Probe() {
      const status = useShellStatus();
      return <div data-testid="email">{status.identityEmail ?? "none"}</div>;
    }

    await act(async () => {
      root.render(<Probe />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(whoamiCalls).toBe(1);
    expect(host.textContent).toBe("initial@example.test");

    phase = "expired";
    await act(async () => {
      const res = await fetch("/api/providers");
      expect(res.status).toBe(401);
    });
    expect(whoamiCalls).toBe(1);

    phase = "recovered";
    await act(async () => {
      const res = await fetch("/api/providers");
      expect(res.status).toBe(200);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(whoamiCalls).toBe(2);
    expect(host.textContent).toBe("restored@example.test");
  });
});
