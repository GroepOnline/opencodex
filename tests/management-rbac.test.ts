import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../src/config";
import { startServer } from "../src/server";
import {
  initializeManagementAuthState,
  issueGuiSession,
  requireManagementAuth,
  type ManagementAuthContext,
} from "../src/server/management-auth";
import {
  oidcGroupPolicyConfigured,
  readOidcRolePolicy,
  requiredManagementRoleForRoute,
  resolveOidcRoleFromGroups,
  roleSatisfies,
} from "../src/server/management-rbac";
import {
  resetOidcStateForTests,
  setVerifyOidcRequestForTests,
} from "../src/server/oidc-auth";
import type { OcxConfig } from "../src/types";

const previousHome = process.env.OPENCODEX_HOME;
const previousAdmin = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
const previousData = process.env.OPENCODEX_API_AUTH_TOKEN;
const envKeys = [
  "OIDC_ISSUER",
  "OIDC_CLIENT_ID",
  "OIDC_REDIRECT_URI",
  "OIDC_ALLOWED_HOSTS",
  "OIDC_OWNER_GROUPS",
  "OIDC_OPERATOR_GROUPS",
  "OIDC_VIEWER_GROUPS",
  "OIDC_REQUIRED_GROUPS",
  "OIDC_REQUIRED_GROUPS_ROLE",
] as const;
const previousEnv = Object.fromEntries(
  envKeys.map((key) => [key, process.env[key]]),
);

let testHome = "";

function remoteConfig(): OcxConfig {
  return {
    port: 0,
    hostname: "0.0.0.0",
    defaultProvider: "test",
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "https://example.test/v1",
        disabled: true,
        models: ["gpt-test"],
      },
    },
  };
}

function loopbackConfig(): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "test",
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "https://example.test/v1",
        disabled: true,
        models: ["gpt-test"],
      },
    },
  };
}

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "ocx-rbac-"));
  process.env.OPENCODEX_HOME = testHome;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "admin-secret";
  process.env.OPENCODEX_API_AUTH_TOKEN = "data-secret";
  resetOidcStateForTests();
  for (const key of envKeys) delete process.env[key];
});

afterEach(() => {
  resetOidcStateForTests();
  for (const key of envKeys) {
    const prev = previousEnv[key];
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousAdmin === undefined)
    delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previousAdmin;
  if (previousData === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
  else process.env.OPENCODEX_API_AUTH_TOKEN = previousData;
  if (testHome) rmSync(testHome, { recursive: true, force: true });
  testHome = "";
});

describe("management RBAC policy", () => {
  test("fails closed when no OIDC group or role policy is configured", () => {
    expect(oidcGroupPolicyConfigured()).toBe(false);
    expect(readOidcRolePolicy().isConfigured).toBe(false);
    expect(
      resolveOidcRoleFromGroups(["owner", "operator", "viewer"]),
    ).toBeNull();
  });

  test("resolves highest role across tiered groups and OIDC_REQUIRED_GROUPS fallback", () => {
    process.env.OIDC_OWNER_GROUPS = "admins,ocx-owner";
    process.env.OIDC_OPERATOR_GROUPS = "ops,ocx-operator";
    process.env.OIDC_VIEWER_GROUPS = "readonly,ocx-viewer";

    expect(oidcGroupPolicyConfigured()).toBe(true);
    expect(resolveOidcRoleFromGroups(["readonly"])).toBe("viewer");
    expect(resolveOidcRoleFromGroups(["readonly", "ops"])).toBe("operator");
    expect(resolveOidcRoleFromGroups(["readonly", "ops", "admins"])).toBe(
      "owner",
    );
    expect(resolveOidcRoleFromGroups(["unrecognized"])).toBeNull();
    expect(resolveOidcRoleFromGroups([])).toBeNull();

    // Backward-compatible OIDC_REQUIRED_GROUPS defaults to owner and honors OIDC_REQUIRED_GROUPS_ROLE
    delete process.env.OIDC_OWNER_GROUPS;
    delete process.env.OIDC_OPERATOR_GROUPS;
    delete process.env.OIDC_VIEWER_GROUPS;
    process.env.OIDC_REQUIRED_GROUPS = "legacy-team";
    expect(resolveOidcRoleFromGroups(["legacy-team"])).toBe("owner");

    process.env.OIDC_REQUIRED_GROUPS_ROLE = "operator";
    expect(resolveOidcRoleFromGroups(["legacy-team"])).toBe("operator");

    // Invalid OIDC_REQUIRED_GROUPS_ROLE fails closed
    process.env.OIDC_REQUIRED_GROUPS_ROLE = "superadmin";
    expect(oidcGroupPolicyConfigured()).toBe(false);
    expect(resolveOidcRoleFromGroups(["legacy-team"])).toBeNull();
  });

  test("maps viewer, operator, owner, parameterized, and unmapped routes accurately", () => {
    expect(requiredManagementRoleForRoute("GET", "/metrics")).toBe("viewer");
    expect(requiredManagementRoleForRoute("GET", "/api/whoami")).toBe("viewer");
    expect(requiredManagementRoleForRoute("GET", "/api/provenance")).toBe(
      "viewer",
    );
    expect(requiredManagementRoleForRoute("GET", "/api/metrics/json")).toBe(
      "viewer",
    );
    expect(requiredManagementRoleForRoute("GET", "/api/system/memory")).toBe(
      "viewer",
    );
    expect(requiredManagementRoleForRoute("GET", "/api/logs")).toBe("viewer");
    expect(requiredManagementRoleForRoute("GET", "/api/usage")).toBe("viewer");

    expect(
      requiredManagementRoleForRoute("POST", "/api/response-cache/clear"),
    ).toBe("operator");
    expect(
      requiredManagementRoleForRoute("POST", "/api/providers/models/refresh"),
    ).toBe("operator");
    expect(requiredManagementRoleForRoute("PUT", "/api/router")).toBe(
      "operator",
    );

    expect(requiredManagementRoleForRoute("POST", "/api/stop")).toBe("owner");
    expect(requiredManagementRoleForRoute("POST", "/api/system/restart")).toBe(
      "owner",
    );
    expect(requiredManagementRoleForRoute("POST", "/api/providers")).toBe(
      "owner",
    );
    expect(requiredManagementRoleForRoute("PUT", "/api/config")).toBe("owner");
    expect(requiredManagementRoleForRoute("PUT", "/api/settings")).toBe(
      "owner",
    );
    expect(requiredManagementRoleForRoute("POST", "/api/keys")).toBe("owner");
    expect(
      requiredManagementRoleForRoute("PUT", "/api/custom-models/my-model"),
    ).toBe("owner");
    expect(
      requiredManagementRoleForRoute("DELETE", "/api/custom-models/my-model"),
    ).toBe("owner");

    // Unmapped management routes default fail-closed to owner
    expect(requiredManagementRoleForRoute("POST", "/api/future-unmapped")).toBe(
      "owner",
    );
    expect(requiredManagementRoleForRoute("GET", "/api/future-unmapped")).toBe(
      "owner",
    );

    expect(roleSatisfies("viewer", "viewer")).toBe(true);
    expect(roleSatisfies("viewer", "operator")).toBe(false);
    expect(roleSatisfies("operator", "viewer")).toBe(true);
    expect(roleSatisfies("operator", "operator")).toBe(true);
    expect(roleSatisfies("operator", "owner")).toBe(false);
    expect(roleSatisfies("owner", "owner")).toBe(true);
  });

  test("enforces tiered viewer/operator/owner HTTP 403 and exposes role on GET /api/whoami on live server", async () => {
    process.env.OIDC_ISSUER =
      "https://auth.chefgroep.online/application/o/ocx/";
    process.env.OIDC_CLIENT_ID = "chefgroep-ocx-oidc";
    process.env.OIDC_REDIRECT_URI =
      "https://ocx.chefgroep.online/oauth/callback";
    process.env.OIDC_ALLOWED_HOSTS = "ocx.chefgroep.online";
    process.env.OIDC_OWNER_GROUPS = "owner";
    process.env.OIDC_OPERATOR_GROUPS = "operator";
    process.env.OIDC_VIEWER_GROUPS = "viewer";

    setVerifyOidcRequestForTests(async (req) => {
      const cookie = req.headers.get("cookie") ?? "";
      if (cookie.includes("role=viewer")) {
        return {
          email: "viewer@example.test",
          sub: "sub-viewer",
          groups: ["viewer"],
          role: "viewer",
        };
      }
      if (cookie.includes("role=operator")) {
        return {
          email: "operator@example.test",
          sub: "sub-operator",
          groups: ["operator"],
          role: "operator",
        };
      }
      if (cookie.includes("role=owner")) {
        return {
          email: "owner@example.test",
          sub: "sub-owner",
          groups: ["owner"],
          role: "owner",
        };
      }
      return null;
    });

    const config = remoteConfig();
    saveConfig(config);
    const server = startServer(0);
    try {
      const oidcHeaders = (
        role: "viewer" | "operator" | "owner",
        method = "GET",
      ) => ({
        Host: "ocx.chefgroep.online",
        "x-forwarded-proto": "https",
        Cookie: `ocx_oidc=ocx_oidc_test; role=${role}`,
        ...(method !== "GET" ? { Origin: "https://ocx.chefgroep.online" } : {}),
      });

      // Unauthenticated request gets 401
      const unauth = await fetch(new URL("/metrics", server.url), {
        headers: { Host: "ocx.chefgroep.online", "x-forwarded-proto": "https" },
      });
      expect(unauth.status).toBe(401);

      // Viewer: allowed on GET /metrics, GET /api/system/memory, GET /api/whoami
      const viewerMetrics = await fetch(new URL("/metrics", server.url), {
        headers: oidcHeaders("viewer"),
      });
      expect(viewerMetrics.status).toBe(200);

      const viewerMemory = await fetch(
        new URL("/api/system/memory", server.url),
        {
          headers: oidcHeaders("viewer"),
        },
      );
      expect(viewerMemory.status).toBe(200);

      const viewerWhoami = await fetch(new URL("/api/whoami", server.url), {
        headers: oidcHeaders("viewer"),
      });
      expect(viewerWhoami.status).toBe(200);
      const whoamiBody = (await viewerWhoami.json()) as Record<string, unknown>;
      expect(whoamiBody).toEqual({
        email: "viewer@example.test",
        source: "oidc",
        role: "viewer",
      });
      expect(JSON.stringify(whoamiBody)).not.toMatch(
        /groups|token|jwt|secret/i,
      );

      // Viewer: blocked with 403 on operational and owner routes
      const viewerClearCache = await fetch(
        new URL("/api/response-cache/clear", server.url),
        { method: "POST", headers: oidcHeaders("viewer", "POST") },
      );
      expect(viewerClearCache.status).toBe(403);
      const viewerDenyBody = (await viewerClearCache.json()) as Record<
        string,
        unknown
      >;
      expect(viewerDenyBody).toEqual({
        error: "Insufficient management role",
        code: "insufficient_role",
        requiredRole: "operator",
        role: "viewer",
      });
      expect(JSON.stringify(viewerDenyBody)).not.toMatch(
        /groups|token|jwt|secret/i,
      );

      const viewerStop = await fetch(new URL("/api/stop", server.url), {
        method: "POST",
        headers: oidcHeaders("viewer", "POST"),
      });
      expect(viewerStop.status).toBe(403);

      // Operator: allowed on POST /api/response-cache/clear, blocked with 403 on owner routes
      const operatorClearCache = await fetch(
        new URL("/api/response-cache/clear", server.url),
        { method: "POST", headers: oidcHeaders("operator", "POST") },
      );
      expect(operatorClearCache.status).toBe(200);

      for (const [method, path] of [
        ["POST", "/api/stop"],
        ["POST", "/api/system/restart"],
        ["POST", "/api/providers"],
        ["PUT", "/api/settings"],
        ["POST", "/api/keys"],
        ["POST", "/api/unmapped-endpoint"],
      ] as const) {
        const res = await fetch(new URL(path, server.url), {
          method,
          headers: {
            ...oidcHeaders("operator", method),
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        expect(res.status).toBe(403);
      }

      // Owner: passes auth on owner routes (e.g. unmapped route reaches 404, not 403)
      const ownerUnmapped = await fetch(
        new URL("/api/unmapped-endpoint", server.url),
        {
          method: "POST",
          headers: oidcHeaders("owner", "POST"),
        },
      );
      expect(ownerUnmapped.status).toBe(404);

      // Admin token retains full owner access and role: "owner" on /api/whoami
      const adminWhoami = await fetch(new URL("/api/whoami", server.url), {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-opencodex-api-key": "admin-secret",
        },
      });
      expect(adminWhoami.status).toBe(200);
      expect(await adminWhoami.json()).toEqual({
        email: null,
        source: "none",
        role: "owner",
      });

      const adminUnmapped = await fetch(
        new URL("/api/unmapped-endpoint", server.url),
        {
          method: "POST",
          headers: {
            Host: "ocx.chefgroep.online",
            "x-opencodex-api-key": "admin-secret",
          },
        },
      );
      expect(adminUnmapped.status).toBe(404);
    } finally {
      await server.stop(true);
    }
  });

  test("preserves loopback GUI sessions as owner-level principals", async () => {
    delete process.env.OPENCODEX_API_AUTH_TOKEN;
    const config = loopbackConfig();
    const state = initializeManagementAuthState(config);
    const guiSession = await issueGuiSession(
      new Request("http://127.0.0.1:10100/", {
        headers: { Host: "127.0.0.1:10100" },
      }),
      config,
      state,
    );
    expect(guiSession).not.toBeNull();
    expect(guiSession?.role).toBe("owner");

    const authCtx: ManagementAuthContext = {};
    const authErr = await requireManagementAuth(
      new Request("http://127.0.0.1:10100/api/stop", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:10100",
          Origin: "http://127.0.0.1:10100",
          "x-opencodex-gui-origin": "http://127.0.0.1:10100",
          "x-opencodex-csrf-token": guiSession!.csrfToken,
          Authorization: `Bearer ${guiSession!.token}`,
        },
      }),
      state,
      config,
      authCtx,
    );
    expect(authErr).toBeNull();
    expect(authCtx.principal).toEqual({
      role: "owner",
      source: "loopback-gui",
    });
  });

  test("preserves oidc-gui source, oidcIdentity, and live role revalidation for bearer-only OIDC GUI sessions", async () => {
    process.env.OIDC_ISSUER =
      "https://auth.chefgroep.online/application/o/ocx/";
    process.env.OIDC_CLIENT_ID = "chefgroep-ocx-oidc";
    process.env.OIDC_REDIRECT_URI =
      "https://ocx.chefgroep.online/oauth/callback";
    process.env.OIDC_ALLOWED_HOSTS = "ocx.chefgroep.online";
    process.env.OIDC_OWNER_GROUPS = "ocx-owner";
    process.env.OIDC_VIEWER_GROUPS = "ocx-viewer";

    setVerifyOidcRequestForTests(async (req) => {
      if (req.headers.get("authorization") === "Bearer id-token-only") {
        return {
          email: "bearer@example.test",
          sub: "sub-bearer-only",
          groups: ["ocx-owner"],
          role: "owner",
        };
      }
      return null;
    });

    const config = remoteConfig();
    const state = initializeManagementAuthState(config);
    const guiSession = await issueGuiSession(
      new Request("http://0.0.0.0:10100/", {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          Authorization: "Bearer id-token-only",
        },
      }),
      config,
      state,
    );
    expect(guiSession).not.toBeNull();
    expect(guiSession?.role).toBe("owner");
    expect(guiSession?.oidcSubject).toBe("sub-bearer-only");

    // Subsequent API call carries only the GUI session token (no browser OIDC cookie)
    const authCtx: ManagementAuthContext = {};
    const okErr = await requireManagementAuth(
      new Request("http://0.0.0.0:10100/api/whoami", {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          "x-opencodex-gui-origin": "https://ocx.chefgroep.online",
          Authorization: `Bearer ${guiSession!.token}`,
        },
      }),
      state,
      config,
      authCtx,
    );
    expect(okErr).toBeNull();
    expect(authCtx.principal?.source).toBe("oidc-gui");
    expect(authCtx.principal?.role).toBe("owner");
    expect(authCtx.oidcIdentity).toEqual({
      email: "bearer@example.test",
      sub: "sub-bearer-only",
      groups: ["ocx-owner"],
      role: "owner",
    });

    // Live policy demotion takes effect immediately on the bearer-only GUI session
    delete process.env.OIDC_OWNER_GROUPS;
    process.env.OIDC_VIEWER_GROUPS = "ocx-owner";
    const demotedPost = await requireManagementAuth(
      new Request("http://0.0.0.0:10100/api/stop", {
        method: "POST",
        headers: {
          Host: "ocx.chefgroep.online",
          Origin: "https://ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          "x-opencodex-gui-origin": "https://ocx.chefgroep.online",
          "x-opencodex-csrf-token": guiSession!.csrfToken,
          Authorization: `Bearer ${guiSession!.token}`,
        },
      }),
      state,
      config,
    );
    expect(demotedPost?.status).toBe(403);

    // Removing policy revokes the bearer-only GUI session immediately
    delete process.env.OIDC_VIEWER_GROUPS;
    const revokedGet = await requireManagementAuth(
      new Request("http://0.0.0.0:10100/api/whoami", {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          "x-opencodex-gui-origin": "https://ocx.chefgroep.online",
          Authorization: `Bearer ${guiSession!.token}`,
        },
      }),
      state,
      config,
    );
    expect(revokedGet?.status).toBe(403);
  });

  test("rejects a browser-backed GUI session if it expires or is revoked while OIDC verification is awaited", async () => {
    process.env.OIDC_ISSUER =
      "https://auth.chefgroep.online/application/o/ocx/";
    process.env.OIDC_CLIENT_ID = "chefgroep-ocx-oidc";
    process.env.OIDC_REDIRECT_URI =
      "https://ocx.chefgroep.online/oauth/callback";
    process.env.OIDC_ALLOWED_HOSTS = "ocx.chefgroep.online";
    process.env.OIDC_OWNER_GROUPS = "ocx-owner";

    const hooks: { onVerifyInFlight?: () => void } = {};
    setVerifyOidcRequestForTests(async () => {
      hooks.onVerifyInFlight?.();
      return {
        email: "owner@example.test",
        sub: "sub-race",
        groups: ["ocx-owner"],
        role: "owner",
      };
    });

    const config = remoteConfig();
    const state = initializeManagementAuthState(config);
    expect(state.available).toBe(true);
    if (!state.available) return;

    const guiSession = await issueGuiSession(
      new Request("http://0.0.0.0:10100/", {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          Cookie: "ocx_oidc=ocx_oidc_browser_race",
        },
      }),
      config,
      state,
    );
    expect(guiSession).not.toBeNull();

    // Simulate the GUI session being deleted/expired while OIDC verification is pending
    hooks.onVerifyInFlight = () => {
      state.sessions.delete(guiSession!.token);
    };

    const res = await requireManagementAuth(
      new Request("http://0.0.0.0:10100/api/whoami", {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          "x-opencodex-gui-origin": "https://ocx.chefgroep.online",
          Authorization: `Bearer ${guiSession!.token}`,
          Cookie: "ocx_oidc=ocx_oidc_browser_race",
        },
      }),
      state,
      config,
    );
    expect(res?.status).toBe(401);
  });

  test("logs a startup warning when OIDC is enabled without any group or role policy", async () => {
    process.env.OIDC_ISSUER =
      "https://auth.chefgroep.online/application/o/ocx/";
    process.env.OIDC_CLIENT_ID = "chefgroep-ocx-oidc";
    const config = remoteConfig();
    saveConfig(config);

    const warnings: string[] = [];
    const originalStderrWrite = process.stderr.write;
    let server: ReturnType<typeof startServer> | undefined;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      warnings.push(
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
      );
      return true;
    }) as typeof process.stderr.write;
    try {
      server = startServer(0);
      expect(
        warnings.some((line) =>
          line.includes("OIDC is configured without a group or role policy"),
        ),
      ).toBe(true);
    } finally {
      process.stderr.write = originalStderrWrite;
      if (server) {
        await server.stop(true);
      }
    }
  });
});
