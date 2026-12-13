import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n";
import SessionIdentity from "../src/app/header/SessionIdentity";
import SessionExpiredBanner from "../src/app/SessionExpiredBanner";

const globals = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "IS_REACT_ACT_ENVIRONMENT",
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
          : key === "window"
            ? win
            : Reflect.get(win, key),
    });
  }
  localStorage.setItem("opencodex.lang", "en");
  host = document.createElement("div");
  document.body.append(host);
  root = (await import("react-dom/client")).createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  win.close();
  for (const key of globals) {
    const descriptor = previous.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

describe("SessionIdentity account menu", () => {
  test("opens on click, shows signed-in status and Sign out link to /oauth/logout, and closes on Escape or outside click", async () => {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <SessionIdentity email="alex@chefgroep.nl" source="oidc" />
        </LanguageProvider>,
      );
    });

    const trigger = host.querySelector(
      "button.session-identity-trigger",
    ) as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[role="menu"]')).toBeNull();

    // Open menu
    await act(async () => {
      trigger?.click();
    });
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    const menu = host.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(menu?.textContent).toContain("alex@chefgroep.nl");
    expect(menu?.textContent).toContain("Signed in via ChefGroep Auth");

    const signOut = menu?.querySelector(
      'a[role="menuitem"]',
    ) as HTMLAnchorElement | null;
    expect(signOut).not.toBeNull();
    expect(signOut?.getAttribute("href")).toBe("/oauth/logout");
    expect(signOut?.textContent).toContain("Sign out");

    // Escape closes menu
    await act(async () => {
      document.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }) as unknown as KeyboardEvent,
      );
    });
    expect(host.querySelector('[role="menu"]')).toBeNull();
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");

    // Re-open and close on outside click
    await act(async () => {
      trigger?.click();
    });
    expect(host.querySelector('[role="menu"]')).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(
        new win.MouseEvent("mousedown", {
          bubbles: true,
        }) as unknown as MouseEvent,
      );
    });
    expect(host.querySelector('[role="menu"]')).toBeNull();
  });

  test("renders nothing when email is null", async () => {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <SessionIdentity email={null} />
        </LanguageProvider>,
      );
    });
    expect(host.innerHTML).toBe("");
  });
});

describe("SessionExpiredBanner", () => {
  test("renders non-blocking recovery banner with Sign in again link preserving return_to", async () => {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <SessionExpiredBanner signInHref="/oauth/login?return_to=%2F%23providers" />
        </LanguageProvider>,
      );
    });

    const banner = host.querySelector('[role="alert"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain(
      "Your ChefGroep Auth session expired. Sign in again to continue.",
    );
    const link = banner?.querySelector(
      "a.session-expired-action",
    ) as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe(
      "/oauth/login?return_to=%2F%23providers",
    );
    expect(link?.textContent).toBe("Sign in again");
  });
});
