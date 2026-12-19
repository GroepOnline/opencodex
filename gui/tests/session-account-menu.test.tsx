import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import SessionIdentity from "../src/app/header/SessionIdentity";
import SessionExpiredBanner from "../src/app/SessionExpiredBanner";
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
  localStorage.setItem("ocx-lang", "en");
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
          <SessionIdentity email="operator@example.test" source="oidc" />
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
    expect(menu?.textContent).toContain("operator@example.test");
    expect(menu?.textContent).toContain("Signed in via ChefGroep Auth");
    expect(menu?.querySelector("hr")).not.toBeNull();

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
    expect(document.activeElement).toBe(trigger);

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

  test("opens in Dutch from the keyboard, focuses Sign out and closes on focus leaving", async () => {
    localStorage.setItem("ocx-lang", "nl");
    await act(async () => {
      root.render(
        <LanguageProvider>
          <SessionIdentity email="operator@example.test" source="cf-access" />
          <button type="button" id="next">
            Next
          </button>
        </LanguageProvider>,
      );
    });

    const trigger = host.querySelector("button.session-identity-trigger")!;
    expect(trigger.getAttribute("aria-label")).toBe(
      "Accountmenu voor operator@example.test",
    );
    await act(async () => {
      trigger.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
        }) as unknown as KeyboardEvent,
      );
    });
    const menu = host.querySelector('[role="menu"]');
    expect(menu?.id).toBe(trigger.getAttribute("aria-controls"));
    expect(menu?.textContent).toContain("Ingelogd via Cloudflare Access");
    const signOut = menu?.querySelector('[role="menuitem"]');
    expect(signOut?.textContent).toBe("Uitloggen");
    expect(signOut?.getAttribute("href")).toBe("/cdn-cgi/access/logout");
    expect(document.activeElement).toBe(signOut);

    const next = host.querySelector<HTMLButtonElement>("#next")!;
    await act(async () => next.focus());
    expect(document.activeElement).toBe(next);
    expect(host.querySelector('[role="menu"]')).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  test("omits Sign out item when source is none", async () => {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <SessionIdentity email="operator@example.test" source="none" />
        </LanguageProvider>,
      );
    });

    const trigger = host.querySelector(
      "button.session-identity-trigger",
    ) as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.click();
    });
    const menu = host.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(menu?.textContent).toContain("operator@example.test");
    expect(menu?.querySelector('[role="menuitem"]')).toBeNull();
  });

  test("renders expired badge and Sign in again link when session is expired", async () => {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <SessionIdentity
            email="operator@example.test"
            source="oidc"
            expired
            signInHref="/oauth/login?return_to=%2F%23providers"
          />
        </LanguageProvider>,
      );
    });

    const trigger = host.querySelector(
      "button.session-identity-trigger",
    ) as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(trigger?.className).toContain("session-identity--expired");
    expect(trigger?.textContent).toContain("Session expired");

    await act(async () => {
      trigger?.click();
    });
    const menu = host.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(menu?.textContent).toContain("Session expired");
    const signIn = menu?.querySelector(
      'a[role="menuitem"]',
    ) as HTMLAnchorElement | null;
    expect(signIn).not.toBeNull();
    expect(signIn?.getAttribute("href")).toBe(
      "/oauth/login?return_to=%2F%23providers",
    );
    expect(signIn?.textContent).toContain("Sign in again");
  });

  test("drops an open menu when the signed-in account changes", async () => {
    const renderIdentity = (email: string) =>
      act(async () => {
        root.render(
          <LanguageProvider>
            <SessionIdentity email={email} />
          </LanguageProvider>,
        );
      });

    await renderIdentity("first@example.test");
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector('[role="menu"]')).not.toBeNull();
    await renderIdentity("second@example.test");
    expect(host.textContent).toContain("second@example.test");
    expect(host.querySelector('[role="menu"]')).toBeNull();
    expect(host.querySelector("button")?.getAttribute("aria-expanded")).toBe(
      "false",
    );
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

  test("renders active role badge in trigger and popover for viewer, operator, and owner", async () => {
    for (const [role, expectedLabel] of [
      ["viewer", "Viewer"],
      ["operator", "Operator"],
      ["owner", "Owner"],
    ] as const) {
      await act(async () => {
        root.render(
          <LanguageProvider>
            <SessionIdentity
              email={`${role}@example.test`}
              source="oidc"
              role={role}
            />
          </LanguageProvider>,
        );
      });

      const trigger = host.querySelector<HTMLButtonElement>(
        "button.session-identity-trigger",
      );
      expect(trigger?.getAttribute("aria-label")).toBe(
        `Account menu for ${role}@example.test (${expectedLabel})`,
      );
      const triggerBadge = host.querySelector(
        `button.session-identity-trigger .session-role-badge--${role}`,
      );
      expect(triggerBadge).not.toBeNull();
      expect(triggerBadge?.textContent).toBe(expectedLabel);
      expect(triggerBadge?.getAttribute("aria-hidden")).toBe("true");
      expect(triggerBadge?.getAttribute("aria-label")).toBeNull();

      await act(async () => {
        trigger?.click();
      });
      const popoverBadge = host.querySelector(
        `[role="menu"] .session-popover-role.session-role-badge--${role}`,
      );
      expect(popoverBadge).not.toBeNull();
      expect(popoverBadge?.textContent).toBe(expectedLabel);
    }
  });

  test("hides role badge in both trigger and popover when session is expired", async () => {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <SessionIdentity
            email="owner@example.test"
            source="oidc"
            role="owner"
            expired
            signInHref="/oauth/login"
          />
        </LanguageProvider>,
      );
    });

    expect(host.querySelector(".session-role-badge")).toBeNull();
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>("button.session-identity-trigger")
        ?.click();
    });
    expect(host.querySelector('[role="menu"] .session-role-badge')).toBeNull();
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
