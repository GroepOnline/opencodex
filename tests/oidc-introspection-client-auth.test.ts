import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initializeManagementAuthState,
  requireManagementAuth,
} from "../src/server/management-auth";
import {
  resetOidcStateForTests,
  setOidcFetchForTests,
  verifyOidcRequestDetailed,
} from "../src/server/oidc-auth";
import {
  clearOidcSessionStore,
  closeOidcSessionStore,
  getOidcSession,
  putOidcSession,
} from "../src/server/oidc-session-store";
import type { OcxConfig } from "../src/types";

const ISSUER = "https://auth.chefgroep.online/application/o/ocx/";
const INTROSPECT =
  "https://auth.chefgroep.online/application/o/ocx/introspect/";

function remoteConfig(): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "openai",
    providers: {},
  };
}

describe("OIDC introspection client auth error handling", () => {
  const savedEnv: Record<string, string | undefined> = {};
  let tempDir = "";

  beforeEach(() => {
    for (const key of [
      "OCX_CONFIG_DIR",
      "OIDC_ISSUER",
      "OIDC_CLIENT_ID",
      "OIDC_CLIENT_SECRET_FILE",
      "OIDC_REDIRECT_URI",
      "OIDC_ALLOWED_HOSTS",
      "OIDC_SESSION_REVALIDATE_TTL_MS",
      "OIDC_REQUIRED_GROUPS",
    ]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = mkdtempSync(join(tmpdir(), "ocx-oidc-introspect-"));
    const secretFile = join(tempDir, "oidc-client-secret");
    writeFileSync(secretFile, "ocx-secret\n", { mode: 0o600 });
    process.env.OCX_CONFIG_DIR = tempDir;
    process.env.OIDC_ISSUER = ISSUER;
    process.env.OIDC_CLIENT_ID = "ocx-client";
    process.env.OIDC_CLIENT_SECRET_FILE = secretFile;
    process.env.OIDC_REDIRECT_URI =
      "https://ocx.chefgroep.online/oauth/callback";
    process.env.OIDC_ALLOWED_HOSTS = "ocx.chefgroep.online";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    process.env.OIDC_REQUIRED_GROUPS = "ocx-admins";
    resetOidcStateForTests();
    clearOidcSessionStore();
  });

  afterEach(() => {
    resetOidcStateForTests();
    clearOidcSessionStore();
    closeOidcSessionStore();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test("introspection HTTP 401 and 403 surface client_auth_error, log operator error, skip transientErrorCount, and return 502", async () => {
    const config = remoteConfig();
    const state = initializeManagementAuthState(config);
    expect(state.available).toBe(true);

    for (const status of [401, 403] as const) {
      const token = `ocx_oidc_introspection_misconfig_${status}`;
      const now = Date.now();
      putOidcSession(
        token,
        {
          identity: {
            email: "operator@example.test",
            sub: "user-1",
            groups: ["ocx-admins"],
          },
          accessToken: `access-misconfig-${status}`,
          expiresAt: now + 120_000,
        },
        128,
        now,
      );
      setOidcFetchForTests(async (input) => {
        const url = String(input);
        if (url.includes(".well-known/openid-configuration")) {
          return Response.json({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}authorize/`,
            token_endpoint: `${ISSUER}token/`,
            jwks_uri: `${ISSUER}jwks/`,
            introspection_endpoint: INTROSPECT,
            userinfo_endpoint: `${ISSUER}userinfo/`,
          });
        }
        if (url === INTROSPECT) {
          return Response.json({ error: "invalid_client" }, { status });
        }
        if (url === `${ISSUER}userinfo/`) {
          return Response.json({
            sub: "user-1",
            groups: ["ocx-admins"],
          });
        }
        return new Response("missing", { status: 404 });
      });

      const loggedErrors: string[] = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        loggedErrors.push(
          typeof chunk === "string"
            ? chunk
            : Buffer.from(chunk).toString("utf8"),
        );
        return true;
      }) as typeof process.stderr.write;
      try {
        const detailed = await verifyOidcRequestDetailed(
          new Request("https://ocx.chefgroep.online/api/usage", {
            headers: {
              Host: "ocx.chefgroep.online",
              Authorization: `Bearer ${token}`,
            },
          }),
        );
        expect(detailed.status).toBe("upstream_unavailable");
        if (detailed.status === "upstream_unavailable") {
          expect(detailed.reason).toBe("client_auth_error");
          expect(detailed.httpStatus).toBe(status);
        }

        const stored = getOidcSession(token);
        expect(stored).not.toBeNull();
        expect(stored?.transientErrorCount ?? 0).toBe(0);

        const mgmtRes = await requireManagementAuth(
          new Request("https://ocx.chefgroep.online/api/usage", {
            headers: {
              Host: "ocx.chefgroep.online",
              Cookie: `ocx_oidc=${token}`,
            },
          }),
          state,
          config,
        );
        expect(mgmtRes?.status).toBe(502);
        expect(mgmtRes?.headers.get("Retry-After")).toBeNull();
        const body = (await mgmtRes?.json()) as { code?: string };
        expect(body.code).toBe("oidc_client_misconfigured");
      } finally {
        process.stderr.write = origWrite;
      }

      expect(
        loggedErrors.some(
          (line) =>
            line.includes(`HTTP ${status}`) &&
            line.includes("OIDC_CLIENT_ID") &&
            line.includes("OIDC_CLIENT_SECRET"),
        ),
      ).toBe(true);
    }
  });
});
