import { describe, expect, test } from "bun:test";
import {
  railStatusCls,
  statusLabel,
} from "../gui/src/components/provider-workspace/ProviderRail";
import type { WorkspaceItem } from "../gui/src/provider-workspace/catalog";
import type { TFn } from "../gui/src/i18n";

const t = ((key: string) =>
  ({
    "prov.disabledBadge": "Disabled",
    "pws.status.ready": "Ready",
    "pws.status.needsSetup": "Needs setup",
    "pws.status.needsAttention": "Needs attention",
  })[key] ?? key) as TFn;

function item(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    name: "example",
    adapter: "openai-chat",
    baseUrl: "https://api.example.com/v1",
    authMode: "key",
    hasApiKey: true,
    ...overrides,
  };
}

describe("provider rail status semantics", () => {
  test("maps visible labels and reinforcing dot classes from the same status", () => {
    expect(statusLabel(item(), t)).toBe("Ready");
    expect(railStatusCls(item())).toContain("--active");
    expect(statusLabel(item({ hasApiKey: false }), t)).toBe("Needs setup");
    expect(railStatusCls(item({ hasApiKey: false }))).toContain("--warning");
    expect(statusLabel(item({ disabled: true }), t)).toBe("Disabled");
    expect(railStatusCls(item({ disabled: true }))).toContain("--inactive");
  });

  test("oauth config-ready with activeNeedsReauth shows amber needs-attention rail status", () => {
    const reauth = item({
      authMode: "oauth",
      oauthAccountCount: 1,
      activeNeedsReauth: true,
    });
    expect(statusLabel(reauth, t)).toBe("Needs attention");
    expect(railStatusCls(reauth)).toContain("--warning");
    expect(railStatusCls(reauth)).not.toContain("--active");
  });

  test("oauth without accounts is needs-setup, not ready", () => {
    const empty = item({
      authMode: "oauth",
      hasApiKey: false,
      oauthAccountCount: 0,
    });
    expect(statusLabel(empty, t)).toBe("Needs setup");
    expect(railStatusCls(empty)).toContain("--warning");
    expect(railStatusCls(empty)).not.toContain("--active");
    const missing = item({ authMode: "oauth", hasApiKey: false });
    expect(statusLabel(missing, t)).toBe("Needs setup");
  });
});

describe("provider rail source contract", () => {
  test("has one page-owned action surface and one option focus model", async () => {
    const [shell, railList] = await Promise.all([
      Bun.file(
        "gui/src/components/provider-workspace/ProviderWorkspaceShell.tsx",
      ).text(),
      Bun.file(
        "gui/src/components/provider-workspace/ProviderWorkspaceRailList.tsx",
      ).text(),
    ]);
    const source = shell + railList;
    expect(source).not.toContain('className="pws-rail-header"');
    expect(source).not.toContain('className="pws-rail-title"');
    expect(source).not.toMatch(
      /className="pws-rail-list"[\s\S]{0,160}tabIndex=\{0\}/,
    );
    expect(shell).toContain('className="pws-shell-container"');
    expect(railList).toContain('className="pws-rail-group-label"');
    expect(railList).toContain('className="pws-rail-group-count"');
    expect(railList).toContain("railTabbableName");
    expect(railList).toContain("onFocus={() => onRailFocus(item.name)}");
    expect(shell).toContain("onRailFocus={setRailFocusName}");
  });

  test("uses icon, two-line copy, and trail without a chevron sibling", async () => {
    const rail = await Bun.file(
      "gui/src/components/provider-workspace/ProviderRail.tsx",
    ).text();
    expect(rail).toContain('className="providers-workspace-rail-copy"');
    expect(rail).toContain('className="providers-workspace-rail-primary"');
    expect(rail).toContain('className="providers-workspace-rail-secondary"');
    expect(rail).not.toContain("providers-workspace-rail-chevron");
    expect(rail).not.toContain("<IconChevron");
    expect(rail).toContain("title={nameTitle}");
  });

  test("pins no-wrap, token, container, and overflow protections", async () => {
    const css = await Bun.file(
      "gui/src/styles/provider-workspace-shell.css",
    ).text();
    expect(css).not.toContain("var(--fg");
    expect(css).toContain("container-name: provider-workspace");
    expect(css).toContain(".main-inner:has(.pws-shell-container)");
    expect(css).toMatch(
      /\.providers-workspace-rail-name-label\s*\{[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/s,
    );
    expect(css).toMatch(
      /\.providers-workspace-rail-secondary\s*\{[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/s,
    );
    expect(
      (css.match(/\.providers-workspace-rail-row\s*\{/g) ?? []).length,
    ).toBe(1);
  });

  test("redirects the legacy workspace subroute and normalizes unknown suffixes", async () => {
    const { resolveAppHashChange } = await import("../gui/src/app-routing");
    const legacy = resolveAppHashChange("providers/workspace");
    expect(legacy.route.view).toBe("leveranciers");
    expect(legacy.replaceTo).toBe("leveranciers");
    expect(resolveAppHashChange("providers/other").replaceTo).toBe(
      "leveranciers",
    );

    const routing = await Bun.file("gui/src/app-routing.ts").text();
    const routeState = await Bun.file("gui/src/use-app-route-state.ts").text();
    const app = await Bun.file("gui/src/App.tsx").text();
    expect(routing).toContain('"providers/workspace": "leveranciers"');
    expect(routeState).toContain("resolveAppHashChange");
    expect(app).toContain("useAppRouteState");
    expect(`${routing}\n${routeState}\n${app}`).not.toContain(
      "window.location.hash !== nextHash",
    );
  });
});
