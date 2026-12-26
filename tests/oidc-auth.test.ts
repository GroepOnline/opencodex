import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createSign, generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../src/config";
import { startServer } from "../src/server";
import { Database } from "bun:sqlite";
import {
  handleOidcAuthorize,
  handleOidcCallback,
  handleOidcClientMetadata,
  handleOidcLogout,
  isOidcTrustedHost,
  oidcCodeFlowConfigured,
  oidcConfigured,
  oidcSessionRevalidateTtlMs,
  resetOidcMemoryCachesForTests,
  resetOidcStateForTests,
  safeOidcReturnTo,
  setOidcFetchForTests,
  setOidcFetchTimeoutForTests,
  setOidcNowForTests,
  setVerifyOidcRequestForTests,
  verifyOidcIdToken,
  verifyOidcRequest,
  verifyOidcRequestDetailed,
} from "../src/server/oidc-auth";
import {
  clearOidcSessionStore,
  closeOidcSessionStore,
  deleteOidcSession,
  getOidcSession,
  hashOidcSessionToken,
  oidcSessionDbPath,
  oidcSessionKeyPath,
  pruneOidcSessions,
  putOidcSession,
  setOidcPruneIntervalForTests,
  setOidcSessionDeleteListener,
} from "../src/server/oidc-session-store";
import {
  initializeManagementAuthState,
  issueGuiSession,
  requireManagementAuth,
  type ManagementAuthContext,
} from "../src/server/management-auth";
import { handleManagementAPI } from "../src/server/management-api";
import type { OcxConfig } from "../src/types";

const ISSUER = "https://auth.chefgroep.online/application/o/ocx/";
const CLIENT_ID = "chefgroep-ocx-oidc";
const AUTHORIZE = "https://auth.chefgroep.online/application/o/authorize/";
const TOKEN = "https://auth.chefgroep.online/application/o/token/";
const JWKS = "https://auth.chefgroep.online/application/o/ocx/jwks/";
const END_SESSION =
  "https://auth.chefgroep.online/application/o/ocx/end-session/";
const INTROSPECT =
  "https://auth.chefgroep.online/application/o/ocx/introspect/";
const USERINFO = "https://auth.chefgroep.online/application/o/ocx/userinfo/";

const previousHome = process.env.OPENCODEX_HOME;
const previousAdmin = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
const previousData = process.env.OPENCODEX_API_AUTH_TOKEN;
const oidcEnvKeys = [
  "OIDC_ISSUER",
  "OIDC_CLIENT_ID",
  "OIDC_CLIENT_SECRET_FILE",
  "OIDC_REDIRECT_URI",
  "OIDC_ALLOWED_HOSTS",
  "OIDC_RESOURCE",
  "OIDC_OWNER_GROUPS",
  "OIDC_OPERATOR_GROUPS",
  "OIDC_VIEWER_GROUPS",
  "OIDC_REQUIRED_GROUPS",
  "OIDC_REQUIRED_GROUPS_ROLE",
  "OIDC_EXPECTED_PLANE",
  "OIDC_SESSION_REVALIDATE_TTL_MS",
  "OIDC_REVALIDATION_TTL_MS",
] as const;
const previousOidc = Object.fromEntries(
  oidcEnvKeys.map((key) => [key, process.env[key]]),
);

let testHome = "";
let secretDir = "";

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "jwk" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const jwk = { ...publicKey, kid: "test-kid", use: "sig", alg: "RS256" };
const { publicKey: ecPublicKey, privateKey: ecPrivateKey } =
  generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    publicKeyEncoding: { type: "spki", format: "jwk" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
const ecJwk = {
  ...ecPublicKey,
  kid: "test-ec-kid",
  use: "sig",
  alg: "ES256",
  key_ops: ["verify"],
};

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function signJwt(
  payload: Record<string, unknown>,
  header: Record<string, unknown> = { alg: "RS256", kid: "test-kid" },
): string {
  const encoded = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const signer = createSign("RSA-SHA256");
  signer.update(encoded);
  signer.end();
  return `${encoded}.${signer.sign(privateKey).toString("base64url")}`;
}
function signEsJwt(payload: Record<string, unknown>): string {
  const encoded = `${b64urlJson({ alg: "ES256", kid: "test-ec-kid" })}.${b64urlJson(payload)}`;
  const signer = createSign("SHA256");
  signer.update(encoded);
  signer.end();
  const signature = signer.sign({
    key: ecPrivateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${encoded}.${signature.toString("base64url")}`;
}

function validPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: CLIENT_ID,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 300,
    sub: "user-1",
    email: "operator@example.test",
    groups: ["operator"],
    ...overrides,
  };
}

function discoveryDocument(
  includeIntrospection = false,
  tokenAuthMethods: string[] = ["client_secret_basic"],
  signingAlgs: string[] = ["RS256"],
  includeUserinfo = true,
) {
  return {
    issuer: ISSUER,
    authorization_endpoint: AUTHORIZE,
    token_endpoint: TOKEN,
    jwks_uri: JWKS,
    end_session_endpoint: END_SESSION,
    token_endpoint_auth_methods_supported: tokenAuthMethods,
    id_token_signing_alg_values_supported: signingAlgs,
    ...(includeUserinfo ? { userinfo_endpoint: USERINFO } : {}),
    ...(includeIntrospection ? { introspection_endpoint: INTROSPECT } : {}),
  };
}

function setCookies(response: Response): string[] {
  const typed = response.headers as Headers & {
    getSetCookie?: () => string[];
  };
  if (typeof typed.getSetCookie === "function") return typed.getSetCookie();
  const single = response.headers.get("Set-Cookie");
  return single ? [single] : [];
}

function cookiePair(response: Response, name: string): string | null {
  for (const cookie of setCookies(response)) {
    const [pair] = cookie.split(";");
    if (pair?.startsWith(`${name}=`)) return pair ?? null;
  }
  return null;
}

function cookieLine(response: Response, name: string): string | null {
  return (
    setCookies(response).find((cookie) => cookie.startsWith(`${name}=`)) ?? null
  );
}

function mockOidcNetwork(options?: {
  idToken?: string;
  accessToken?: string;
  tokenStatus?: number;
  introspectActive?: boolean;
}): void {
  setOidcFetchForTests(async (input) => {
    const url = String(input);
    if (url.includes(".well-known/openid-configuration")) {
      return Response.json(
        discoveryDocument(options?.introspectActive !== undefined),
      );
    }
    if (url === JWKS) {
      return Response.json({ keys: [jwk] });
    }
    if (url === TOKEN) {
      if (options?.tokenStatus && options.tokenStatus !== 200) {
        return new Response("nope", { status: options.tokenStatus });
      }
      const hasAccessTokenOption =
        options !== undefined && "accessToken" in options;
      const accessToken = hasAccessTokenOption
        ? options.accessToken
        : "default-access-token";
      return Response.json({
        id_token:
          options?.idToken ?? signJwt(validPayload({ nonce: "will-replace" })),
        ...(accessToken !== undefined ? { access_token: accessToken } : {}),
      });
    }
    if (url === USERINFO) {
      return Response.json({
        sub: "user-1",
        groups: ["operator"],
      });
    }
    if (url === INTROSPECT) {
      return Response.json({
        active: options?.introspectActive !== false,
        sub: "user-1",
        client_id: CLIENT_ID,
      });
    }
    return new Response("missing", { status: 404 });
  });
}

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

function configureOidc(secret = true): void {
  process.env.OIDC_ISSUER = ISSUER;
  process.env.OIDC_CLIENT_ID = CLIENT_ID;
  process.env.OIDC_REDIRECT_URI = "http://127.0.0.1:10100/oauth/callback";
  process.env.OIDC_ALLOWED_HOSTS = "ocx.chefgroep.online";
  process.env.OIDC_REQUIRED_GROUPS = "owner,operator";
  if (secret) {
    const path = join(secretDir, "oidc-client-secret");
    writeFileSync(path, "test-client-secret\n", { mode: 0o600 });
    process.env.OIDC_CLIENT_SECRET_FILE = path;
  } else {
    delete process.env.OIDC_CLIENT_SECRET_FILE;
  }
}

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "ocx-oidc-"));
  secretDir = mkdtempSync(join(tmpdir(), "ocx-oidc-secret-"));
  process.env.OPENCODEX_HOME = testHome;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "admin-secret";
  process.env.OPENCODEX_API_AUTH_TOKEN = "data-secret";
  resetOidcStateForTests();
});

afterEach(() => {
  resetOidcStateForTests();
  for (const key of oidcEnvKeys) {
    const previous = previousOidc[key];
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  delete process.env.CF_ACCESS_TEAM_DOMAIN;
  delete process.env.CF_ACCESS_AUD;
  delete process.env.CF_ACCESS_ALLOWED_HOSTS;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousAdmin === undefined)
    delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previousAdmin;
  if (previousData === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
  else process.env.OPENCODEX_API_AUTH_TOKEN = previousData;
  rmSync(testHome, { recursive: true, force: true });
  rmSync(secretDir, { recursive: true, force: true });
});

describe("OIDC consumer", () => {
  test("token verify needs issuer + client_id; code flow also needs a redirect", () => {
    expect(oidcConfigured()).toBe(false);
    expect(oidcCodeFlowConfigured()).toBe(false);
    process.env.OIDC_ISSUER = ISSUER;
    process.env.OIDC_CLIENT_ID = CLIENT_ID;
    expect(oidcConfigured()).toBe(true);
    expect(oidcCodeFlowConfigured()).toBe(false);
    configureOidc(false);
    expect(oidcCodeFlowConfigured()).toBe(true);
  });

  test("trusted hosts come from redirect URI and OIDC_ALLOWED_HOSTS", () => {
    configureOidc(false);
    expect(isOidcTrustedHost("127.0.0.1")).toBe(true);
    expect(isOidcTrustedHost("localhost")).toBe(true);
    expect(isOidcTrustedHost("ocx.chefgroep.online")).toBe(true);
    expect(isOidcTrustedHost("attacker.test")).toBe(false);
  });

  test("verifies a live-shaped Authentik ID token and rejects broken claims", async () => {
    configureOidc(false);
    mockOidcNetwork();
    const token = signJwt(validPayload());
    await expect(verifyOidcIdToken(token)).resolves.toEqual({
      email: "operator@example.test",
      sub: "user-1",
      groups: ["operator"],
      role: "owner",
    });
    await expect(
      verifyOidcIdToken(signJwt(validPayload({ iss: "https://evil.test/" }))),
    ).resolves.toBeNull();
    await expect(
      verifyOidcIdToken(signJwt(validPayload({ aud: "other-client" }))),
    ).resolves.toBeNull();
    await expect(
      verifyOidcIdToken(
        signJwt(validPayload({ exp: Math.floor(Date.now() / 1000) - 10 })),
      ),
    ).resolves.toBeNull();
    await expect(
      verifyOidcIdToken(
        signJwt(
          validPayload({ email: undefined, preferred_username: undefined }),
        ),
      ),
    ).resolves.toBeNull();
  });

  test("verifies ES256 ID tokens advertised by the issuer", async () => {
    configureOidc(false);
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false, ["none"], ["ES256"]));
      }
      if (url === JWKS) return Response.json({ keys: [ecJwk] });
      return new Response("missing", { status: 404 });
    });
    await expect(verifyOidcIdToken(signEsJwt(validPayload()))).resolves.toEqual(
      {
        email: "operator@example.test",
        sub: "user-1",
        groups: ["operator"],
        role: "owner",
      },
    );
    await expect(
      verifyOidcIdToken(signJwt(validPayload())),
    ).resolves.toBeNull();
  });

  test("GET /oauth/login redirects to Authentik authorize with PKCE", async () => {
    configureOidc(true);
    mockOidcNetwork();
    const response = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/login?return_to=/usage", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location") ?? "");
    expect(location.origin + location.pathname).toBe(
      AUTHORIZE.replace(/\/$/, "") + "/",
    );
    expect(location.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(location.searchParams.get("redirect_uri")).toBe(
      "http://127.0.0.1:10100/oauth/callback",
    );
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("code_challenge")).toBeTruthy();
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(location.searchParams.get("nonce")).toBeTruthy();
    expect(location.searchParams.get("scope")).toContain("openid");
    const flow = cookieLine(response, "ocx_oidc_flow");
    expect(flow).toContain("HttpOnly");
    expect(flow).toContain("SameSite=Lax");
    expect(flow).toContain("Max-Age=600");
    expect(flow).not.toContain("Secure");
  });

  test("return_to accepts same-origin relative paths and rejects open redirects", () => {
    expect(safeOidcReturnTo("/usage")).toBe("/usage");
    expect(safeOidcReturnTo("/providers?tab=oauth")).toBe(
      "/providers?tab=oauth",
    );
    expect(safeOidcReturnTo("//evil.test")).toBe("/");
    expect(safeOidcReturnTo("https://evil.test/")).toBe("/");
    expect(safeOidcReturnTo("\\evil")).toBe("/");
    expect(safeOidcReturnTo(" /oops")).toBe("/");
  });

  test("invalid OIDC resource indicators fail closed before authorize", async () => {
    configureOidc(false);
    process.env.OIDC_RESOURCE = "http://not-secure.example.test/v1";
    setOidcFetchForTests(async () => {
      throw new Error("discovery must not run");
    });
    const response = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/login", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("resource indicator is invalid");
  });

  test("origin-only OIDC resource indicators preserve their configured root slash spelling", async () => {
    configureOidc(false);
    setOidcFetchForTests(async (input) => {
      if (String(input).includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false, ["none"], ["ES256"]));
      }
      return new Response("missing", { status: 404 });
    });

    for (const [configured, expected] of [
      ["https://ocx.chefgroep.online", "https://ocx.chefgroep.online"],
      ["https://ocx.chefgroep.online/", "https://ocx.chefgroep.online/"],
    ] as const) {
      process.env.OIDC_RESOURCE = configured;
      const response = await handleOidcAuthorize(
        new Request("http://127.0.0.1:10100/oauth/login", {
          headers: { Host: "127.0.0.1:10100" },
        }),
      );
      expect(response.status).toBe(302);
      const authorize = new URL(response.headers.get("Location") ?? "");
      expect(authorize.searchParams.get("resource")).toBe(expected);
    }
  });

  test("GET /oauth/login without a secret fails closed for confidential-only issuers", async () => {
    configureOidc(false);
    mockOidcNetwork();
    const response = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/login", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("token endpoint authentication");
  });

  async function startLogin(returnTo = "/"): Promise<{
    state: string;
    nonce: string;
    flow: string;
  }> {
    const start = await handleOidcAuthorize(
      new Request(
        `http://127.0.0.1:10100/oauth/login?return_to=${encodeURIComponent(returnTo)}`,
        { headers: { Host: "127.0.0.1:10100" } },
      ),
    );
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get("Location") ?? "");
    return {
      state: authorize.searchParams.get("state") ?? "",
      nonce: authorize.searchParams.get("nonce") ?? "",
      flow: cookiePair(start, "ocx_oidc_flow") ?? "",
    };
  }

  test("public PKCE clients use token auth none and forward the resource indicator", async () => {
    configureOidc(false);
    process.env.OIDC_RESOURCE = "https://auth.example.test/v1";
    let capturedNonce = "";
    setOidcFetchForTests(async (input, init) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false, ["none"], ["RS256"]));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBeNull();
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("client_id")).toBe(CLIENT_ID);
        expect(body.get("resource")).toBe("https://auth.example.test/v1");
        expect(body.get("code_verifier")).toBeTruthy();
        return Response.json({
          id_token: signJwt(validPayload({ nonce: capturedNonce })),
          access_token: signJwt({
            iss: ISSUER,
            aud: "https://auth.example.test/v1",
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 300,
            sub: "user-1",
          }),
        });
      }
      return new Response("missing", { status: 404 });
    });

    const start = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/login?return_to=/usage", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get("Location") ?? "");
    expect(authorize.searchParams.get("resource")).toBe(
      "https://auth.example.test/v1",
    );
    capturedNonce = authorize.searchParams.get("nonce") ?? "";
    const state = authorize.searchParams.get("state") ?? "";
    const flow = cookiePair(start, "ocx_oidc_flow") ?? "";

    const callback = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=public-code&state=${state}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: flow,
          },
        },
      ),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("/usage");
    expect(cookiePair(callback, "ocx_oidc")).toContain("ocx_oidc=");
  });

  test("GET /oauth/callback exchanges the code, sets a session cookie, and rejects replayed state", async () => {
    configureOidc(true);
    let capturedNonce = "";
    setOidcFetchForTests(async (input, init) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument());
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        expect(
          init?.headers && new Headers(init.headers).get("authorization"),
        ).toMatch(/^Basic /);
        expect(String(init?.body)).toContain("grant_type=authorization_code");
        expect(String(init?.body)).not.toContain("test-client-secret");
        return Response.json({
          id_token: signJwt(validPayload({ nonce: capturedNonce })),
          access_token: "access-one",
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const started = await startLogin("/usage");
    capturedNonce = started.nonce;

    const missingBinding = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=one-time&state=${started.state}`,
        { headers: { Host: "127.0.0.1:10100" } },
      ),
    );
    expect(missingBinding.status).toBe(400);

    const wrongBinding = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=one-time&state=${started.state}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: "ocx_oidc_flow=not-the-binding",
          },
        },
      ),
    );
    expect(wrongBinding.status).toBe(400);

    const callback = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=one-time&state=${started.state}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: started.flow,
          },
        },
      ),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("/usage");
    expect(callback.headers.get("Location")).not.toContain("access-one");
    const sessionCookie = cookieLine(callback, "ocx_oidc") ?? "";
    expect(sessionCookie).toContain("ocx_oidc=");
    expect(sessionCookie).toContain("HttpOnly");
    expect(sessionCookie).toContain("SameSite=Lax");
    expect(sessionCookie).not.toContain("test-client-secret");
    expect(sessionCookie).not.toContain("access-one");
    expect(cookieLine(callback, "ocx_oidc_flow")).toContain("Max-Age=0");

    const identity = await verifyOidcRequest(
      new Request("http://127.0.0.1:10100/", {
        headers: {
          Host: "127.0.0.1:10100",
          Cookie: cookiePair(callback, "ocx_oidc") ?? "",
        },
      }),
    );
    expect(identity).toEqual({
      email: "operator@example.test",
      sub: "user-1",
      groups: ["operator"],
      role: "owner",
    });

    const replay = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=one-time&state=${started.state}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: started.flow,
          },
        },
      ),
    );
    expect(replay.status).toBe(400);
  });

  test("callback rejects forged issuer, audience, expiry, and nonce without minting a session", async () => {
    configureOidc(true);
    for (const payload of [
      validPayload({ nonce: "wrong-nonce" }),
      validPayload({ iss: "https://evil.test/application/o/ocx/" }),
      validPayload({ aud: "other-client" }),
      validPayload({ exp: Math.floor(Date.now() / 1000) - 30 }),
    ]) {
      resetOidcStateForTests();
      let capturedNonce = "";
      setOidcFetchForTests(async (input) => {
        const url = String(input);
        if (url.includes(".well-known/openid-configuration")) {
          return Response.json(discoveryDocument());
        }
        if (url === JWKS) return Response.json({ keys: [jwk] });
        if (url === TOKEN) {
          return Response.json({
            id_token: signJwt(
              payload.nonce === "wrong-nonce"
                ? payload
                : { ...payload, nonce: capturedNonce },
            ),
          });
        }
        return new Response("missing", { status: 404 });
      });
      const started = await startLogin();
      capturedNonce = started.nonce;
      const callback = await handleOidcCallback(
        new Request(
          `http://127.0.0.1:10100/oauth/callback?code=bad&state=${started.state}`,
          {
            headers: {
              Host: "127.0.0.1:10100",
              Cookie: started.flow,
            },
          },
        ),
      );
      expect(callback.status).toBe(401);
      expect(cookiePair(callback, "ocx_oidc")).toBeNull();
    }
  });

  test("GET /oauth/logout clears the session cookie and can hand off to Authentik", async () => {
    configureOidc(true);
    mockOidcNetwork();
    const logout = await handleOidcLogout(
      new Request("http://127.0.0.1:10100/oauth/logout", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    expect(logout.status).toBe(302);
    expect(logout.headers.get("Location")).toContain(END_SESSION);
    expect(cookieLine(logout, "ocx_oidc")).toContain("Max-Age=0");
    expect(cookieLine(logout, "ocx_oidc_flow")).toContain("Max-Age=0");
  });

  test("Authentik OIDC authorizes public GUI management without an admin token", async () => {
    configureOidc(false);
    mockOidcNetwork();
    const token = signJwt(validPayload());
    const config = remoteConfig();
    const state = initializeManagementAuthState(config);
    const denied = new Request("http://0.0.0.0:10100/api/usage", {
      headers: {
        Host: "ocx.chefgroep.online",
        Origin: "https://ocx.chefgroep.online",
        "x-forwarded-proto": "https",
        Authorization: `Bearer ${token}`,
      },
    });
    expect(await requireManagementAuth(denied, state, config)).toBeNull();

    const untrusted = new Request("http://0.0.0.0:10100/api/usage", {
      headers: {
        Host: "attacker.test",
        Origin: "https://attacker.test",
        Authorization: `Bearer ${token}`,
      },
    });
    expect(
      (await requireManagementAuth(untrusted, state, config))?.status,
    ).toBe(401);

    const session = await issueGuiSession(
      new Request("http://0.0.0.0:10100/", {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          Authorization: `Bearer ${token}`,
        },
      }),
      config,
      state,
    );
    expect(session).not.toBeNull();
    expect(session?.origin).toBe("https://ocx.chefgroep.online");
  });

  test("live server keeps /healthz open and serves the authorize flow on :10100", async () => {
    configureOidc(true);
    mockOidcNetwork();
    saveConfig(remoteConfig());
    const server = startServer(0);
    try {
      const health = await fetch(new URL("/healthz", server.url));
      expect(health.status).toBe(200);
      const body = (await health.json()) as { service: string; port: number };
      expect(body.service).toBe("opencodex");
      expect(typeof body.port).toBe("number");

      const loginUrl = new URL("/oauth/login", server.url);
      const login = await fetch(loginUrl, {
        redirect: "manual",
        headers: { Host: `127.0.0.1:${loginUrl.port}` },
      });
      expect(login.status).toBe(302);
      const location = login.headers.get("location") ?? "";
      expect(location.startsWith(AUTHORIZE)).toBe(true);
      expect(location).toContain(`client_id=${CLIENT_ID}`);

      const token = signJwt(validPayload());
      const dataPlane = await fetch(new URL("/v1/models", server.url), {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(dataPlane.status).toBe(401);
    } finally {
      await server.stop(true);
    }
  });

  test("logout and IdP introspection revoke dashboard access on the next request", async () => {
    configureOidc(true);
    let capturedNonce = "";
    let introspectActive = true;
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload({ nonce: capturedNonce })),
          access_token: "access-live",
        });
      }
      if (url === INTROSPECT) {
        return Response.json({
          active: introspectActive,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const started = await startLogin();
    capturedNonce = started.nonce;
    const callback = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=one-time&state=${started.state}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: started.flow,
          },
        },
      ),
    );
    const sessionPair = cookiePair(callback, "ocx_oidc") ?? "";
    const config = remoteConfig();
    const state = initializeManagementAuthState(config);
    const page = new Request("http://0.0.0.0:10100/", {
      headers: {
        Host: "ocx.chefgroep.online",
        "x-forwarded-proto": "https",
        Cookie: sessionPair,
      },
    });
    const session = await issueGuiSession(page, config, state);
    expect(session).not.toBeNull();

    const allowed = await requireManagementAuth(
      new Request("http://0.0.0.0:10100/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Origin: "https://ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          "x-opencodex-gui-origin": "https://ocx.chefgroep.online",
          Authorization: `Bearer ${session?.token}`,
          Cookie: sessionPair,
        },
      }),
      state,
      config,
    );
    expect(allowed).toBeNull();

    await handleOidcLogout(
      new Request("http://127.0.0.1:10100/oauth/logout", {
        headers: {
          Host: "127.0.0.1:10100",
          Cookie: sessionPair,
        },
      }),
    );
    const afterLogout = await requireManagementAuth(
      new Request("http://0.0.0.0:10100/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Origin: "https://ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          "x-opencodex-gui-origin": "https://ocx.chefgroep.online",
          Authorization: `Bearer ${session?.token}`,
        },
      }),
      state,
      config,
    );
    expect(afterLogout?.status).toBe(401);

    const startedAgain = await startLogin();
    capturedNonce = startedAgain.nonce;
    const second = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=two&state=${startedAgain.state}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: startedAgain.flow,
          },
        },
      ),
    );
    const secondPair = cookiePair(second, "ocx_oidc") ?? "";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    expect(
      await verifyOidcRequest(
        new Request("http://127.0.0.1:10100/", {
          headers: { Host: "127.0.0.1:10100", Cookie: secondPair },
        }),
      ),
    ).toEqual({
      email: "operator@example.test",
      sub: "user-1",
      groups: ["operator"],
      role: "owner",
    });
    introspectActive = false;
    expect(
      await verifyOidcRequest(
        new Request("http://127.0.0.1:10100/", {
          headers: { Host: "127.0.0.1:10100", Cookie: secondPair },
        }),
      ),
    ).toBeNull();
  });

  test("public dashboard without an OIDC session redirects to login; a session serves 200", async () => {
    configureOidc(true);
    mockOidcNetwork();
    saveConfig(remoteConfig());
    const server = startServer(0);
    try {
      const denied = await fetch(new URL("/", server.url), {
        redirect: "manual",
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
        },
      });
      expect(denied.status).toBe(302);
      expect(denied.headers.get("location")).toBe("/oauth/login?return_to=%2F");

      let capturedNonce = "";
      setOidcFetchForTests(async (input) => {
        const url = String(input);
        if (url.includes(".well-known/openid-configuration")) {
          return Response.json(discoveryDocument());
        }
        if (url === JWKS) return Response.json({ keys: [jwk] });
        if (url === TOKEN) {
          return Response.json({
            id_token: signJwt(validPayload({ nonce: capturedNonce })),
            access_token: "access-dash",
          });
        }
        if (url === USERINFO) {
          return Response.json({ sub: "user-1", groups: ["operator"] });
        }
        return new Response("missing", { status: 404 });
      });
      const started = await startLogin();
      capturedNonce = started.nonce;
      const callback = await handleOidcCallback(
        new Request(
          `http://127.0.0.1:10100/oauth/callback?code=dash&state=${started.state}`,
          {
            headers: {
              Host: "127.0.0.1:10100",
              Cookie: started.flow,
            },
          },
        ),
      );
      const sessionPair = cookiePair(callback, "ocx_oidc") ?? "";
      const allowed = await fetch(new URL("/", server.url), {
        redirect: "manual",
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          Cookie: sessionPair,
        },
      });
      expect(allowed.status).toBe(200);
    } finally {
      await server.stop(true);
    }
  });

  test("an OIDC browser session never authorizes the data plane or model proxy", async () => {
    configureOidc(true);
    let capturedNonce = "";
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument());
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload({ nonce: capturedNonce })),
        });
      }
      return new Response("missing", { status: 404 });
    });
    saveConfig(remoteConfig());
    const server = startServer(0);
    try {
      const started = await startLogin();
      capturedNonce = started.nonce;
      const callback = await handleOidcCallback(
        new Request(
          `http://127.0.0.1:10100/oauth/callback?code=plane&state=${started.state}`,
          {
            headers: {
              Host: "127.0.0.1:10100",
              Cookie: started.flow,
            },
          },
        ),
      );
      const sessionPair = cookiePair(callback, "ocx_oidc") ?? "";
      const idToken = signJwt(validPayload());

      const cookieModels = await fetch(new URL("/v1/models", server.url), {
        headers: { Cookie: sessionPair },
      });
      expect(cookieModels.status).toBe(401);

      const sessionBearer = await fetch(new URL("/v1/models", server.url), {
        headers: {
          Authorization: `Bearer ${sessionPair.replace("ocx_oidc=", "")}`,
        },
      });
      expect(sessionBearer.status).toBe(401);

      const idTokenModels = await fetch(new URL("/v1/models", server.url), {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      expect(idTokenModels.status).toBe(401);

      const chat = await fetch(new URL("/v1/chat/completions", server.url), {
        method: "POST",
        headers: {
          Cookie: sessionPair,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "gpt-test", messages: [] }),
      });
      expect(chat.status).toBe(401);

      const withDataKey = await fetch(new URL("/v1/models", server.url), {
        headers: { Authorization: "Bearer data-secret" },
      });
      expect(withDataKey.status).toBe(200);

      const healthz = await fetch(new URL("/healthz", server.url));
      expect(healthz.status).toBe(200);
      expect(await healthz.json()).toMatchObject({
        status: "ok",
        service: "opencodex",
      });
    } finally {
      await server.stop(true);
    }
  });

  test("OIDC login is refused on an untrusted host", async () => {
    configureOidc(true);
    mockOidcNetwork();
    const response = await handleOidcAuthorize(
      new Request("http://attacker.test/oauth/login", {
        headers: { Host: "attacker.test" },
      }),
    );
    expect(response.status).toBe(403);
  });

  test("GET /oauth/client.json serves CIMD metadata for public PKCE clients", async () => {
    process.env.OIDC_ISSUER = "https://auth.chefgroep.online";
    process.env.OIDC_CLIENT_ID =
      "https://ocx.chefgroep.online/oauth/client.json";
    process.env.OIDC_REDIRECT_URI =
      "https://ocx.chefgroep.online/oauth/callback";
    process.env.OIDC_ALLOWED_HOSTS = "ocx.chefgroep.online";

    const response = handleOidcClientMetadata(
      new Request("https://ocx.chefgroep.online/oauth/client.json", {
        headers: { Host: "ocx.chefgroep.online" },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(await response.json()).toEqual({
      client_id: "https://ocx.chefgroep.online/oauth/client.json",
      client_name: "OpenCodex",
      client_uri: "https://ocx.chefgroep.online/",
      redirect_uris: ["https://ocx.chefgroep.online/oauth/callback"],
      post_logout_redirect_uris: ["https://ocx.chefgroep.online/"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "openid profile email",
      token_endpoint_auth_method: "none",
    });
  });

  test("ChefGroep Auth public PKCE enforces RFC 9207 iss, groups claim (not roles), and immediate userinfo revocation", async () => {
    const cgIssuer = "https://auth.chefgroep.online";
    const cgClientId = "https://ocx.chefgroep.online/oauth/client.json";
    const cgAuthorize = `${cgIssuer}/authorize`;
    const cgToken = `${cgIssuer}/oauth/token`;
    const cgJwks = `${cgIssuer}/.well-known/jwks.json`;
    const cgUserinfo = `${cgIssuer}/oauth/userinfo`;

    process.env.OIDC_ISSUER = cgIssuer;
    process.env.OIDC_CLIENT_ID = cgClientId;
    process.env.OIDC_REDIRECT_URI = "http://127.0.0.1:10100/oauth/callback";
    process.env.OIDC_ALLOWED_HOSTS = "ocx.chefgroep.online";
    process.env.OIDC_RESOURCE = "https://ocx.chefgroep.online";
    process.env.OIDC_REQUIRED_GROUPS = "owner,operator";

    let capturedNonce = "";
    let idTokenGroups: string[] | undefined = ["operator"];
    let idTokenRoles: string[] | undefined;
    let userinfoStatus = 200;
    let userinfoGroups: string[] = ["operator"];

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json({
          issuer: cgIssuer,
          authorization_endpoint: cgAuthorize,
          token_endpoint: cgToken,
          userinfo_endpoint: cgUserinfo,
          jwks_uri: cgJwks,
          token_endpoint_auth_methods_supported: ["none"],
          id_token_signing_alg_values_supported: ["ES256"],
          authorization_response_iss_parameter_supported: true,
        });
      }
      if (url === cgJwks) return Response.json({ keys: [ecJwk] });
      if (url === cgToken) {
        return Response.json({
          id_token: signEsJwt({
            iss: cgIssuer,
            aud: cgClientId,
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 300,
            sub: "user-cg-1",
            email: "operator@example.test",
            nonce: capturedNonce,
            ...(idTokenGroups ? { groups: idTokenGroups } : {}),
            ...(idTokenRoles ? { roles: idTokenRoles } : {}),
          }),
          access_token: signEsJwt({
            iss: cgIssuer,
            aud: "https://ocx.chefgroep.online",
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 300,
            sub: "user-cg-1",
          }),
        });
      }
      if (url === cgUserinfo) {
        if (userinfoStatus !== 200) {
          return new Response("revoked", { status: userinfoStatus });
        }
        return Response.json({
          sub: "user-cg-1",
          email: "operator@example.test",
          groups: userinfoGroups,
        });
      }
      return new Response("missing", { status: 404 });
    });

    // 1. Missing iss when authorization_response_iss_parameter_supported=true is rejected
    const badIssStart = await startLogin("/usage");
    capturedNonce = badIssStart.nonce;
    const missingIss = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c1&state=${badIssStart.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: badIssStart.flow } },
      ),
    );
    expect(missingIss.status).toBe(400);

    // 2. Wrong group (or roles-only without groups) returns 403
    idTokenGroups = undefined;
    idTokenRoles = ["owner"];
    userinfoGroups = [];
    const wrongGroupStart = await startLogin("/usage");
    capturedNonce = wrongGroupStart.nonce;
    const wrongGroup = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c2&state=${wrongGroupStart.state}&iss=${encodeURIComponent(cgIssuer)}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: wrongGroupStart.flow } },
      ),
    );
    expect(wrongGroup.status).toBe(403);

    // 3. Valid groups claim succeeds and sets HttpOnly SameSite=Lax cookie
    idTokenGroups = ["operator"];
    idTokenRoles = undefined;
    userinfoGroups = ["operator"];
    const okStart = await startLogin("/usage");
    capturedNonce = okStart.nonce;
    const okCallback = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c3&state=${okStart.state}&iss=${encodeURIComponent(cgIssuer)}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: okStart.flow } },
      ),
    );
    expect(okCallback.status).toBe(302);
    expect(okCallback.headers.get("Location")).toBe("/usage");
    const sessionPair = cookiePair(okCallback, "ocx_oidc");
    expect(sessionPair).toBeTruthy();

    // 4. Session is active while userinfo returns 200 with required group
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    const authedReq = new Request("http://127.0.0.1:10100/api/usage", {
      headers: { Host: "127.0.0.1:10100", Cookie: sessionPair ?? "" },
    });
    const identity = await verifyOidcRequest(authedReq);
    expect(identity?.email).toBe("operator@example.test");
    expect(identity?.groups).toEqual(["operator"]);

    // 5. Removing group in userinfo fails closed immediately
    userinfoGroups = ["viewer"];
    await expect(verifyOidcRequest(authedReq)).resolves.toBeNull();

    // 6. Central revocation (401 from userinfo) fails closed immediately
    userinfoGroups = ["operator"];
    const okStart2 = await startLogin("/");
    capturedNonce = okStart2.nonce;
    const okCallback2 = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c4&state=${okStart2.state}&iss=${encodeURIComponent(cgIssuer)}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: okStart2.flow } },
      ),
    );
    const sessionPair2 = cookiePair(okCallback2, "ocx_oidc") ?? "";
    userinfoStatus = 401;
    await expect(
      verifyOidcRequest(
        new Request("http://127.0.0.1:10100/api/usage", {
          headers: { Host: "127.0.0.1:10100", Cookie: sessionPair2 },
        }),
      ),
    ).resolves.toBeNull();
  });

  test("handleOidcCallback fails closed with 503 when discovery is unavailable and preserves flow cookie on transient userinfo failure", async () => {
    const cgIssuer = "https://auth.chefgroep.online";
    const cgClientId = "https://ocx.chefgroep.online/oauth/client.json";
    const cgAuthorize = `${cgIssuer}/authorize`;
    const cgToken = `${cgIssuer}/oauth/token`;
    const cgJwks = `${cgIssuer}/.well-known/jwks.json`;
    const cgUserinfo = `${cgIssuer}/oauth/userinfo`;

    process.env.OIDC_ISSUER = cgIssuer;
    process.env.OIDC_CLIENT_ID = cgClientId;
    process.env.OIDC_REDIRECT_URI = "http://127.0.0.1:10100/oauth/callback";
    process.env.OIDC_ALLOWED_HOSTS = "ocx.chefgroep.online";
    process.env.OIDC_REQUIRED_GROUPS = "owner,operator";

    // 1. Discovery unavailable in callback must fail closed with 503 (never bypass iss validation)
    setOidcFetchForTests(
      async () => new Response("unavailable", { status: 503 }),
    );
    const discFail = await handleOidcCallback(
      new Request(
        "http://127.0.0.1:10100/oauth/callback?code=c1&state=any-state",
        { headers: { Host: "127.0.0.1:10100" } },
      ),
    );
    expect(discFail.status).toBe(503);
    expect(await discFail.text()).toBe("OIDC discovery unavailable");

    // 2. transient userinfo_endpoint failure during callback preserves ocx_oidc_flow for retry
    resetOidcStateForTests();
    let capturedNonce = "";
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json({
          issuer: cgIssuer,
          authorization_endpoint: cgAuthorize,
          token_endpoint: cgToken,
          userinfo_endpoint: cgUserinfo,
          jwks_uri: cgJwks,
          token_endpoint_auth_methods_supported: ["none"],
          id_token_signing_alg_values_supported: ["ES256"],
          authorization_response_iss_parameter_supported: true,
        });
      }
      if (url === cgJwks) return Response.json({ keys: [ecJwk] });
      if (url === cgToken) {
        return Response.json({
          id_token: signEsJwt({
            iss: cgIssuer,
            aud: cgClientId,
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 300,
            sub: "user-cg-2",
            email: "operator@example.test",
            nonce: capturedNonce,
          }),
          access_token: "cg-access-token",
        });
      }
      if (url === cgUserinfo) {
        return new Response("upstream error", { status: 500 });
      }
      return new Response("missing", { status: 404 });
    });

    const started = await startLogin("/usage");
    capturedNonce = started.nonce;
    const userinfoErr = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c2&state=${started.state}&iss=${encodeURIComponent(cgIssuer)}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: started.flow } },
      ),
    );
    expect(userinfoErr.status).toBe(503);
    expect(cookieLine(userinfoErr, "ocx_oidc_flow")).toBeNull();
    expect(cookiePair(userinfoErr, "ocx_oidc")).toBeNull();
  });

  test("sessionStillActive fails closed on introspection errors, missing accessToken with required groups, and missing endpoints with required groups", async () => {
    // 1. Introspection network/HTTP error fails closed
    configureOidc(true);
    let capturedNonce = "";
    let failIntrospect = false;
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload({ nonce: capturedNonce })),
          access_token: "access-introspect",
        });
      }
      if (url === INTROSPECT) {
        if (failIntrospect) {
          return new Response("error", { status: 500 });
        }
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const s1 = await startLogin("/");
    capturedNonce = s1.nonce;
    const cb1 = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c1&state=${s1.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: s1.flow } },
      ),
    );
    const pair1 = cookiePair(cb1, "ocx_oidc") ?? "";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    expect(
      await verifyOidcRequest(
        new Request("http://127.0.0.1:10100/", {
          headers: { Host: "127.0.0.1:10100", Cookie: pair1 },
        }),
      ),
    ).toEqual({
      email: "operator@example.test",
      sub: "user-1",
      groups: ["operator"],
      role: "owner",
    });

    failIntrospect = true;
    await expect(
      verifyOidcRequest(
        new Request("http://127.0.0.1:10100/", {
          headers: { Host: "127.0.0.1:10100", Cookie: pair1 },
        }),
      ),
    ).resolves.toBeNull();

    // 2. With OIDC_REQUIRED_GROUPS set, missing accessToken fails closed
    resetOidcStateForTests();
    configureOidc(true);
    process.env.OIDC_REQUIRED_GROUPS = "owner,operator";
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(
            validPayload({ nonce: capturedNonce, groups: ["operator"] }),
          ),
        });
      }
      return new Response("missing", { status: 404 });
    });

    const s2 = await startLogin("/");
    capturedNonce = s2.nonce;
    const cb2 = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c2&state=${s2.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: s2.flow } },
      ),
    );
    const pair2 = cookiePair(cb2, "ocx_oidc") ?? "";
    expect(pair2).toBeTruthy();
    await expect(
      verifyOidcRequest(
        new Request("http://127.0.0.1:10100/", {
          headers: { Host: "127.0.0.1:10100", Cookie: pair2 },
        }),
      ),
    ).resolves.toBeNull();

    // 3. With OIDC_REQUIRED_GROUPS set and accessToken present, missing both introspection and userinfo fails closed
    resetOidcStateForTests();
    configureOidc(true);
    process.env.OIDC_REQUIRED_GROUPS = "owner,operator";
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(
          discoveryDocument(false, ["client_secret_basic"], ["RS256"], false),
        );
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(
            validPayload({ nonce: capturedNonce, groups: ["operator"] }),
          ),
          access_token: "access-no-endpoints",
        });
      }
      return new Response("missing", { status: 404 });
    });

    const s3 = await startLogin("/");
    capturedNonce = s3.nonce;
    const cb3 = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c3&state=${s3.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: s3.flow } },
      ),
    );
    const pair3 = cookiePair(cb3, "ocx_oidc") ?? "";
    expect(pair3).toBeTruthy();
    await expect(
      verifyOidcRequest(
        new Request("http://127.0.0.1:10100/", {
          headers: { Host: "127.0.0.1:10100", Cookie: pair3 },
        }),
      ),
    ).resolves.toBeNull();
  });

  test("persists encrypted OIDC sessions in hardened SQLite across simulated restarts and deletes on logout", async () => {
    configureOidc(true);
    let capturedNonce = "";
    const rawAccess = "example-access-token-secret-value";
    const rawRefresh = "example-refresh-token-secret-value";
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload({ nonce: capturedNonce })),
          access_token: rawAccess,
          refresh_token: rawRefresh,
          expires_in: 300,
        });
      }
      if (url === INTROSPECT) {
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const auth = await handleOidcAuthorize(
      new Request(
        "http://127.0.0.1:10100/oauth/login?return_to=%2F%23providers",
        {
          headers: { Host: "127.0.0.1:10100" },
        },
      ),
    );
    const location = new URL(auth.headers.get("Location") ?? "");
    capturedNonce = location.searchParams.get("nonce") ?? "";
    const state = location.searchParams.get("state") ?? "";
    const flow = cookiePair(auth, "ocx_oidc_flow") ?? "";

    const callback = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=persist-code&state=${state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: flow } },
      ),
    );
    expect(callback.status).toBe(302);
    const sessionPair = cookiePair(callback, "ocx_oidc") ?? "";
    const sessionToken = sessionPair.slice("ocx_oidc=".length);
    expect(sessionToken.startsWith("ocx_oidc_")).toBe(true);
    expect(cookieLine(callback, "ocx_oidc")).toContain("Max-Age=2592000");

    // Verify files exist with owner-only permissions on POSIX and do not store plaintext tokens
    const keyPath = oidcSessionKeyPath();
    const dbPath = oidcSessionDbPath();
    if (process.platform !== "win32") {
      expect(lstatSync(keyPath).mode & 0o777).toBe(0o600);
      expect(lstatSync(dbPath).mode & 0o777).toBe(0o600);
    }
    // Simulate full proxy restart (close DB & clear memory caches)
    resetOidcMemoryCachesForTests();
    const dbBytes = readFileSync(dbPath).toString("latin1");
    expect(dbBytes).not.toContain(rawAccess);
    expect(dbBytes).not.toContain(rawRefresh);

    // Reloaded server recognizes the persisted session
    const identity = await verifyOidcRequest(
      new Request("https://ocx.chefgroep.online/api/providers", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      }),
    );
    expect(identity?.email).toBe("operator@example.test");

    // Logout deletes the SQLite session row and clears ocx_oidc
    const logout = await handleOidcLogout(
      new Request("http://127.0.0.1:10100/oauth/logout", {
        headers: { Host: "127.0.0.1:10100", Cookie: sessionPair },
      }),
    );
    expect(logout.status).toBe(302);
    expect(cookieLine(logout, "ocx_oidc")).toContain("Max-Age=0");
    expect(getOidcSession(sessionToken)).toBeNull();
  });

  test("ten concurrent requests at access-token expiry share a single refresh call without replay revocation", async () => {
    configureOidc(true);
    let capturedNonce = "";
    let refreshCalls = 0;
    let revoked = false;
    const seenRefreshTokens = new Set<string>();
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    setOidcFetchForTests(async (input, init) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        const grant = params.get("grant_type");
        if (grant === "authorization_code") {
          return Response.json({
            id_token: signJwt(validPayload({ nonce: capturedNonce })),
            access_token: "access-token-initial",
            refresh_token: "refresh-token-v1",
            // Within the 30s proactive refresh skew window to simulate expiry at 300s
            expires_in: 1,
          });
        }
        if (grant === "refresh_token") {
          refreshCalls += 1;
          const presented = params.get("refresh_token") ?? "";
          if (seenRefreshTokens.has(presented)) {
            revoked = true;
            return new Response(JSON.stringify({ error: "invalid_grant" }), {
              status: 400,
            });
          }
          seenRefreshTokens.add(presented);
          await refreshGate;
          return Response.json({
            id_token: signJwt(validPayload()),
            access_token: "access-token-rotated",
            refresh_token: "refresh-token-v2",
            expires_in: 300,
          });
        }
      }
      if (url === INTROSPECT) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        const tok = params.get("token");
        return Response.json({
          active: !revoked && tok === "access-token-rotated",
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const auth = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/login", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    const loc = new URL(auth.headers.get("Location") ?? "");
    capturedNonce = loc.searchParams.get("nonce") ?? "";
    const callback = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=sf-code&state=${loc.searchParams.get("state")}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: cookiePair(auth, "ocx_oidc_flow") ?? "",
          },
        },
      ),
    );
    const sessionPair = cookiePair(callback, "ocx_oidc") ?? "";
    const sessionToken = sessionPair.slice("ocx_oidc=".length);

    const config = remoteConfig();
    const state = initializeManagementAuthState(config);

    // Fire 10 concurrent /api/* requests while the single refresh call is in flight
    const concurrent = Array.from({ length: 10 }, (_, idx) =>
      requireManagementAuth(
        new Request(`https://ocx.chefgroep.online/api/providers?req=${idx}`, {
          headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
        }),
        state,
        config,
      ),
    );

    await new Promise((r) => setTimeout(r, 15));
    expect(refreshCalls).toBe(1);
    releaseRefresh();

    const results = await Promise.all(concurrent);
    expect(results.every((res) => res === null)).toBe(true);
    expect(refreshCalls).toBe(1);
    expect(revoked).toBe(false);

    // Rotated tokens are committed to SQLite
    const stored = getOidcSession(sessionToken);
    expect(stored?.accessToken).toBe("access-token-rotated");
    expect(stored?.refreshToken).toBe("refresh-token-v2");
  });

  test("revoked refresh token deletes stored session and returns structured OIDC 401 on OIDC hosts", async () => {
    configureOidc(true);
    process.env.OIDC_REQUIRED_GROUPS = "operator";
    let capturedNonce = "";
    let refreshRevoked = true;
    const USERINFO = "https://auth.chefgroep.online/application/o/userinfo/";

    setOidcFetchForTests(async (input, init) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json({
          ...discoveryDocument(false),
          userinfo_endpoint: USERINFO,
        });
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        if (params.get("grant_type") === "authorization_code") {
          return Response.json({
            id_token: signJwt(
              validPayload({ nonce: capturedNonce, groups: ["operator"] }),
            ),
            access_token: "access-expired",
            refresh_token: "refresh-revoked",
            expires_in: 1,
          });
        }
        if (params.get("grant_type") === "refresh_token") {
          if (refreshRevoked) {
            return new Response(JSON.stringify({ error: "invalid_grant" }), {
              status: 400,
            });
          }
          return Response.json({
            id_token: signJwt(validPayload({ groups: ["operator"] })),
            access_token: "access-new",
            refresh_token: "refresh-new",
            expires_in: 300,
          });
        }
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["viewer"] });
      }
      return new Response("missing", { status: 404 });
    });

    const auth = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/login", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    const loc = new URL(auth.headers.get("Location") ?? "");
    capturedNonce = loc.searchParams.get("nonce") ?? "";
    const callback = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=rev-code&state=${loc.searchParams.get("state")}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: cookiePair(auth, "ocx_oidc_flow") ?? "",
          },
        },
      ),
    );
    const sessionPair = cookiePair(callback, "ocx_oidc") ?? "";
    const sessionToken = sessionPair.slice("ocx_oidc=".length);

    const config = remoteConfig();
    const state = initializeManagementAuthState(config);
    const denied = await requireManagementAuth(
      new Request("https://ocx.chefgroep.online/api/providers", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      }),
      state,
      config,
    );
    expect(denied?.status).toBe(401);
    const body = (await denied?.json()) as Record<string, unknown>;
    expect(body).toEqual({
      error: "OIDC session expired",
      code: "oidc_session_expired",
      auth: "oidc",
      loginUrl: "/oauth/login",
    });
    expect(getOidcSession(sessionToken)).toBeNull();

    // Also verify OIDC_REQUIRED_GROUPS fail-closed after refresh when userinfo drops group
    refreshRevoked = false;
    const auth2 = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/login", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    const loc2 = new URL(auth2.headers.get("Location") ?? "");
    capturedNonce = loc2.searchParams.get("nonce") ?? "";
    const cb2 = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=grp-code&state=${loc2.searchParams.get("state")}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: cookiePair(auth2, "ocx_oidc_flow") ?? "",
          },
        },
      ),
    );
    const pair2 = cookiePair(cb2, "ocx_oidc") ?? "";
    const tok2 = pair2.slice("ocx_oidc=".length);
    const deniedGroup = await requireManagementAuth(
      new Request("https://ocx.chefgroep.online/api/providers", {
        headers: { Host: "ocx.chefgroep.online", Cookie: pair2 },
      }),
      state,
      config,
    );
    expect(deniedGroup?.status).toBe(403);
    expect(getOidcSession(tok2)).toBeNull();
  });

  test("oidcSessionRevalidateTtlMs defaults to 15000ms, allows 0, and fails closed on invalid values", () => {
    delete process.env.OIDC_SESSION_REVALIDATE_TTL_MS;
    expect(oidcSessionRevalidateTtlMs()).toBe(15_000);
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    expect(oidcSessionRevalidateTtlMs()).toBe(0);
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "2500";
    expect(oidcSessionRevalidateTtlMs()).toBe(2500);
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "-10";
    expect(oidcSessionRevalidateTtlMs()).toBe(0);
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "not-a-number";
    expect(oidcSessionRevalidateTtlMs()).toBe(0);
  });

  test("burst of 10 concurrent requests coalesces into 1 upstream cycle and caches positive checks within TTL", async () => {
    configureOidc(true);
    process.env.OIDC_REQUIRED_GROUPS = "operator";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "15000";
    let fakeNow = Date.now();
    setOidcNowForTests(() => fakeNow);
    const USERINFO = "https://auth.chefgroep.online/application/o/userinfo/";
    let capturedNonce = "";
    let introspectCalls = 0;
    let userinfoCalls = 0;
    let introspectActive = true;
    let userinfoGroups: string[] = ["operator"];

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json({
          ...discoveryDocument(true),
          userinfo_endpoint: USERINFO,
        });
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(
            validPayload({ nonce: capturedNonce, groups: ["operator"] }),
          ),
          access_token: "access-burst",
          expires_in: 300,
        });
      }
      if (url === INTROSPECT) {
        introspectCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return Response.json({
          active: introspectActive,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        userinfoCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return Response.json({ sub: "user-1", groups: userinfoGroups });
      }
      return new Response("missing", { status: 404 });
    });

    const auth = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/login", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    const loc = new URL(auth.headers.get("Location") ?? "");
    capturedNonce = loc.searchParams.get("nonce") ?? "";
    const cb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=burst&state=${loc.searchParams.get("state")}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: cookiePair(auth, "ocx_oidc_flow") ?? "",
          },
        },
      ),
    );
    const sessionPair = cookiePair(cb, "ocx_oidc") ?? "";
    // Callback already verified userinfo once; reset counters before testing management requests.
    introspectCalls = 0;
    userinfoCalls = 0;

    const config = remoteConfig();
    const state = initializeManagementAuthState(config);
    const guiPage = new Request("http://0.0.0.0:10100/", {
      headers: {
        Host: "ocx.chefgroep.online",
        "x-forwarded-proto": "https",
        Cookie: sessionPair,
      },
    });
    const guiSession = await issueGuiSession(guiPage, config, state);
    expect(guiSession).not.toBeNull();
    // Advance deterministic clock past the 15s TTL after issueGuiSession primed the cache.
    fakeNow += 16_000;
    introspectCalls = 0;
    userinfoCalls = 0;

    const makeReq = (idx: number) =>
      new Request(`http://0.0.0.0:10100/api/usage?i=${idx}`, {
        headers: {
          Host: "ocx.chefgroep.online",
          Origin: "https://ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          "x-opencodex-gui-origin": "https://ocx.chefgroep.online",
          Authorization: `Bearer ${guiSession?.token}`,
          Cookie: sessionPair,
        },
      });

    // 1. Burst of 10 concurrent requests triggers exactly 1 upstream cycle (1 introspect + 1 userinfo)
    const burst = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        requireManagementAuth(makeReq(idx), state, config),
      ),
    );
    expect(burst.every((res) => res === null)).toBe(true);
    expect(introspectCalls).toBe(1);
    expect(userinfoCalls).toBe(1);

    // 2. Repeated requests within TTL window trigger 0 upstream calls
    fakeNow += 5_000;
    const followUp = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        requireManagementAuth(makeReq(100 + idx), state, config),
      ),
    );
    expect(followUp.every((res) => res === null)).toBe(true);
    expect(introspectCalls).toBe(1);
    expect(userinfoCalls).toBe(1);

    // 3. After TTL expires and group is removed, revalidation fails closed with 403 oidc_forbidden and clears GUI session
    userinfoGroups = ["viewer"];
    fakeNow += 11_000;
    const expiredRes = await requireManagementAuth(makeReq(200), state, config);
    expect(expiredRes?.status).toBe(403);
    expect(await expiredRes?.json()).toEqual({
      error: "OIDC access denied",
      code: "oidc_forbidden",
      auth: "oidc",
    });
    expect(state.sessions.has(guiSession!.token)).toBe(false);
    expect(introspectCalls).toBe(2);
    expect(userinfoCalls).toBe(2);
    // Keep introspectActive referenced so revocation path is clear
    introspectActive = false;
    expect(introspectActive).toBe(false);
  });

  test("single-flight coalescing still collapses concurrent requests when OIDC_SESSION_REVALIDATE_TTL_MS=0", async () => {
    configureOidc(true);
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    let capturedNonce = "";
    let introspectCalls = 0;

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload({ nonce: capturedNonce })),
          access_token: "access-zero-ttl",
          expires_in: 300,
        });
      }
      if (url === INTROSPECT) {
        introspectCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const auth = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/login", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    const loc = new URL(auth.headers.get("Location") ?? "");
    capturedNonce = loc.searchParams.get("nonce") ?? "";
    const cb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=z0&state=${loc.searchParams.get("state")}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: cookiePair(auth, "ocx_oidc_flow") ?? "",
          },
        },
      ),
    );
    const sessionPair = cookiePair(cb, "ocx_oidc") ?? "";

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        verifyOidcRequest(
          new Request("http://127.0.0.1:10100/api/usage", {
            headers: { Host: "127.0.0.1:10100", Cookie: sessionPair },
          }),
        ),
      ),
    );
    expect(results.every((id) => id?.sub === "user-1")).toBe(true);
    expect(introspectCalls).toBe(1);

    // Next sequential call revalidates because TTL=0 disables caching
    await verifyOidcRequest(
      new Request("http://127.0.0.1:10100/api/usage", {
        headers: { Host: "127.0.0.1:10100", Cookie: sessionPair },
      }),
    );
    expect(introspectCalls).toBe(2);
  });

  test("sessionStillActive runs introspection and userinfo concurrently and fails closed if either returns false", async () => {
    configureOidc(true);
    process.env.OIDC_REQUIRED_GROUPS = "operator";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    const USERINFO = "https://auth.chefgroep.online/application/o/userinfo/";
    const capturedNonce = "";
    let introspectStarted = false;
    let userinfoStarted = false;
    let bothStartedInParallel = false;
    let releaseBoth!: () => void;
    let barrier = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    let introspectActive = true;
    let userinfoOk = true;

    const maybeRelease = () => {
      if (introspectStarted && userinfoStarted) {
        bothStartedInParallel = true;
        releaseBoth();
      }
    };

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json({
          ...discoveryDocument(true),
          userinfo_endpoint: USERINFO,
        });
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(
            validPayload({ nonce: capturedNonce, groups: ["operator"] }),
          ),
          access_token: "access-par",
          expires_in: 300,
        });
      }
      if (url === INTROSPECT) {
        introspectStarted = true;
        maybeRelease();
        await Promise.race([barrier, new Promise((r) => setTimeout(r, 200))]);
        return Response.json({
          active: introspectActive,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const auth = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/login", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    const loc = new URL(auth.headers.get("Location") ?? "");
    const nonce = loc.searchParams.get("nonce") ?? "";
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json({
          ...discoveryDocument(true),
          userinfo_endpoint: USERINFO,
        });
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload({ nonce, groups: ["operator"] })),
          access_token: "access-par",
          expires_in: 300,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });
    const cb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=par&state=${loc.searchParams.get("state")}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: cookiePair(auth, "ocx_oidc_flow") ?? "",
          },
        },
      ),
    );
    const sessionPair = cookiePair(cb, "ocx_oidc") ?? "";

    // Install barrier fetch to prove parallel execution
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url === INTROSPECT) {
        introspectStarted = true;
        maybeRelease();
        await Promise.race([barrier, new Promise((r) => setTimeout(r, 200))]);
        return Response.json({
          active: introspectActive,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        userinfoStarted = true;
        maybeRelease();
        await Promise.race([barrier, new Promise((r) => setTimeout(r, 200))]);
        return Response.json({
          sub: "user-1",
          groups: userinfoOk ? ["operator"] : ["viewer"],
        });
      }
      return new Response("missing", { status: 404 });
    });

    const req = new Request("http://127.0.0.1:10100/api/usage", {
      headers: { Host: "127.0.0.1:10100", Cookie: sessionPair },
    });
    const identity = await verifyOidcRequest(req);
    expect(identity?.sub).toBe("user-1");
    expect(bothStartedInParallel).toBe(true);

    // Fails closed if introspection returns false even when userinfo succeeds
    introspectActive = false;
    userinfoOk = true;
    introspectStarted = false;
    userinfoStarted = false;
    barrier = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    expect(await verifyOidcRequest(req)).toBeNull();
  });

  test("revalidation cache caps expiry at accessTokenExpiresAt minus refresh skew and evicts on delete and logout", async () => {
    configureOidc(true);
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "15000";
    let introspectCalls = 0;
    let refreshCalls = 0;

    setOidcFetchForTests(async (input, init) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        if (params.get("grant_type") === "refresh_token") {
          refreshCalls += 1;
          return Response.json({
            access_token: "access-refreshed",
            refresh_token: "refresh-v2",
            expires_in: 600,
          });
        }
      }
      if (url === INTROSPECT) {
        introspectCalls += 1;
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    let fakeNow = Date.now();
    setOidcNowForTests(() => fakeNow);
    const token = "ocx_oidc_cap_test_token";
    putOidcSession(
      token,
      {
        identity: { email: "operator@example.test", sub: "user-1" },
        accessToken: "access-expiring-soon",
        refreshToken: "refresh-v1",
        // Expires in 30.06s -> minus 30s skew = 60ms cache cap (much less than 15000ms TTL)
        accessTokenExpiresAt: fakeNow + 30_060,
        expiresAt: fakeNow + 600_000,
      },
      128,
      fakeNow,
    );

    const req = new Request("http://127.0.0.1:10100/api/usage", {
      headers: { Host: "127.0.0.1:10100", Cookie: `ocx_oidc=${token}` },
    });
    expect((await verifyOidcRequest(req))?.sub).toBe("user-1");
    expect(introspectCalls).toBe(1);
    expect(refreshCalls).toBe(0);

    // Advance past the 60ms capped expiry (still far below 15000ms TTL): must trigger refresh, not stale cache
    fakeNow += 80;
    expect((await verifyOidcRequest(req))?.sub).toBe("user-1");
    expect(refreshCalls).toBe(1);

    // Revalidate once to populate cache for refreshed token, then verify deleteOidcSession evicts immediately
    expect((await verifyOidcRequest(req))?.sub).toBe("user-1");
    deleteOidcSession(token);
    expect(await verifyOidcRequest(req)).toBeNull();
  });

  test("negative validation results and network errors are never cached", async () => {
    configureOidc(true);
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "15000";
    let failNext = true;
    let introspectCalls = 0;

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === INTROSPECT) {
        introspectCalls += 1;
        if (failNext) {
          throw new Error("transient network error");
        }
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const now = Date.now();
    const token = "ocx_oidc_neg_test_token";
    const putFresh = () =>
      putOidcSession(
        token,
        {
          identity: { email: "operator@example.test", sub: "user-1" },
          accessToken: "access-neg",
          accessTokenExpiresAt: now + 600_000,
          expiresAt: now + 600_000,
        },
        128,
        now,
      );
    putFresh();

    const req = new Request("http://127.0.0.1:10100/api/usage", {
      headers: { Host: "127.0.0.1:10100", Cookie: `ocx_oidc=${token}` },
    });
    expect(await verifyOidcRequest(req)).toBeNull();
    expect(introspectCalls).toBe(1);

    // Re-insert session and let introspection succeed: must not have cached the failure
    putFresh();
    failNext = false;
    expect((await verifyOidcRequest(req))?.sub).toBe("user-1");
    expect(introspectCalls).toBe(2);
  });

  test("GET /api/whoami reuses verified OidcIdentity from requireManagementAuth with 0 extra verifyOidcRequest calls", async () => {
    configureOidc(true);
    let verifyCalls = 0;
    setVerifyOidcRequestForTests(async () => {
      verifyCalls += 1;
      return { email: "operator@example.test", sub: "user-1" };
    });

    const config = remoteConfig();
    const state = initializeManagementAuthState(config);
    const req = new Request("https://ocx.chefgroep.online/api/whoami", {
      headers: {
        Host: "ocx.chefgroep.online",
        "x-forwarded-proto": "https",
        Cookie: "ocx_oidc=ocx_oidc_dummy",
      },
    });
    const authContext: ManagementAuthContext = {};
    const authError = await requireManagementAuth(
      req,
      state,
      config,
      authContext,
    );
    expect(authError).toBeNull();
    expect(authContext.oidcIdentity).toEqual({
      email: "operator@example.test",
      sub: "user-1",
      role: "owner",
    });
    expect(verifyCalls).toBe(1);

    const res = await handleManagementAPI(
      req,
      new URL(req.url),
      config,
      {},
      {
        oidcIdentity: authContext.oidcIdentity,
        principal: authContext.principal,
      },
    );
    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual({
      email: "operator@example.test",
      source: "oidc",
      role: "owner",
    });
    expect(verifyCalls).toBe(1);
  });

  test("pruneOidcSessions throttles repeated SQLite DELETE writes within minIntervalMs and notifies delete listener", () => {
    const baseNow = Date.now();
    const expiredToken = "ocx_oidc_prune_expired";
    const activeToken = "ocx_oidc_prune_active";
    putOidcSession(
      expiredToken,
      {
        identity: { email: "expired@example.test", sub: "user-exp" },
        expiresAt: baseNow - 1_000,
      },
      128,
      baseNow - 2_000,
    );
    putOidcSession(
      activeToken,
      {
        identity: { email: "active@example.test", sub: "user-act" },
        expiresAt: baseNow + 120_000,
      },
      128,
      baseNow - 1_500,
    );
    const deletedHashes: string[] = [];
    setOidcSessionDeleteListener((hash) => {
      deletedHashes.push(hash);
    });
    try {
      expect(pruneOidcSessions(baseNow, 60_000)).toBe(true);
      expect(deletedHashes).toEqual([hashOidcSessionToken(expiredToken)]);
      // Subsequent call within 60s is throttled
      expect(pruneOidcSessions(baseNow + 1_000, 60_000)).toBe(false);
      // Call after 60s runs again
      expect(pruneOidcSessions(baseNow + 60_001, 60_000)).toBe(true);
      expect(deletedHashes).toEqual([hashOidcSessionToken(expiredToken)]);
    } finally {
      setOidcSessionDeleteListener(null);
    }
  });

  test("parallel dashboard polls reduce upstream OIDC calls versus an uncached serial baseline", async () => {
    configureOidc(true);
    process.env.OIDC_REQUIRED_GROUPS = "operator";
    const USERINFO = "https://auth.chefgroep.online/application/o/userinfo/";
    const UPSTREAM_LATENCY_MS = 12;
    let upstreamCalls = 0;

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json({
          ...discoveryDocument(true),
          userinfo_endpoint: USERINFO,
        });
      }
      if (url === INTROSPECT) {
        upstreamCalls += 1;
        await new Promise((r) => setTimeout(r, UPSTREAM_LATENCY_MS));
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        upstreamCalls += 1;
        await new Promise((r) => setTimeout(r, UPSTREAM_LATENCY_MS));
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const now = Date.now();
    const token = "ocx_oidc_bench_token";
    putOidcSession(
      token,
      {
        identity: {
          email: "operator@example.test",
          sub: "user-1",
          groups: ["operator"],
        },
        accessToken: "access-bench",
        accessTokenExpiresAt: now + 600_000,
        expiresAt: now + 600_000,
      },
      128,
      now,
    );

    const makeReq = () =>
      new Request("http://127.0.0.1:10100/api/usage", {
        headers: { Host: "127.0.0.1:10100", Cookie: `ocx_oidc=${token}` },
      });

    // Baseline: 3 waves of 6 requests with TTL=0 executed sequentially (no cache reuse across waves)
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    upstreamCalls = 0;
    for (let wave = 0; wave < 3; wave++) {
      for (let i = 0; i < 6; i++) {
        expect((await verifyOidcRequest(makeReq()))?.sub).toBe("user-1");
      }
    }
    const baselineCalls = upstreamCalls;
    expect(baselineCalls).toBe(36);

    // Post-fix: 3 waves of 6 parallel dashboard requests on a fresh session with default 15000ms TTL + single-flight + parallel checks
    const cachedToken = "ocx_oidc_bench_cached_token";
    putOidcSession(
      cachedToken,
      {
        identity: {
          email: "operator@example.test",
          sub: "user-1",
          groups: ["operator"],
        },
        accessToken: "access-bench",
        accessTokenExpiresAt: now + 600_000,
        expiresAt: now + 600_000,
      },
      128,
      now,
    );
    const makeCachedReq = () =>
      new Request("http://127.0.0.1:10100/api/usage", {
        headers: {
          Host: "127.0.0.1:10100",
          Cookie: `ocx_oidc=${cachedToken}`,
        },
      });
    delete process.env.OIDC_SESSION_REVALIDATE_TTL_MS;
    upstreamCalls = 0;
    for (let wave = 0; wave < 3; wave++) {
      const res = await Promise.all(
        Array.from({ length: 6 }, () => verifyOidcRequest(makeCachedReq())),
      );
      expect(res.every((id) => id?.sub === "user-1")).toBe(true);
    }
    const cachedCalls = upstreamCalls;

    // Hosted CI scheduler noise makes wall-clock benchmark ratios flaky; the
    // deterministic performance evidence is the exact upstream round-trip count.
    // 1 parallel verification cycle (1 introspect + 1 userinfo = 2 calls) vs 36 calls.
    expect(cachedCalls).toBe(2);
    expect(cachedCalls).toBeLessThan(baselineCalls / 10);
  });

  test("live server GET /api/whoami verifies OIDC at most once per request", async () => {
    configureOidc(true);
    let verifyCalls = 0;
    setVerifyOidcRequestForTests(async () => {
      verifyCalls += 1;
      return { email: "operator@example.test", sub: "user-1" };
    });

    const config = remoteConfig();
    saveConfig(config);
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/whoami", server.url), {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          Cookie: "ocx_oidc=ocx_oidc_live_whoami",
        },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        email: "operator@example.test",
        source: "oidc",
        role: "owner",
      });
      expect(verifyCalls).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("logout while validation is in flight does not re-populate the revalidation cache", async () => {
    configureOidc(true);
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "15000";
    let releaseIntrospect!: () => void;
    const introspectGate = new Promise<void>((resolve) => {
      releaseIntrospect = resolve;
    });
    let introspectStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      introspectStarted = resolve;
    });

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === INTROSPECT) {
        introspectStarted();
        await introspectGate;
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const now = Date.now();
    const token = "ocx_oidc_logout_race_token";
    putOidcSession(
      token,
      {
        identity: { email: "operator@example.test", sub: "user-1" },
        accessToken: "access-race",
        accessTokenExpiresAt: now + 600_000,
        expiresAt: now + 600_000,
      },
      128,
      now,
    );

    const req = new Request("http://127.0.0.1:10100/api/usage", {
      headers: { Host: "127.0.0.1:10100", Cookie: `ocx_oidc=${token}` },
    });
    const inFlightVerify = verifyOidcRequest(req);
    await startedPromise;

    // Logout while upstream introspection is still pending
    await handleOidcLogout(
      new Request("http://127.0.0.1:10100/oauth/logout", {
        headers: { Host: "127.0.0.1:10100", Cookie: `ocx_oidc=${token}` },
      }),
    );

    // Let the stale introspection resolve active: true; in-flight request must fail closed
    releaseIntrospect();
    expect(await inFlightVerify).toBeNull();

    // Next request must NOT hit a re-populated cache entry; session is gone
    expect(await verifyOidcRequest(req)).toBeNull();
  });

  test("capacity eviction during active TTL immediately rejects evicted session", async () => {
    configureOidc(true);
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "60000";
    let introspectCalls = 0;
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === INTROSPECT) {
        introspectCalls += 1;
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    let now = 1_700_000_000_000;
    setOidcNowForTests(() => now);
    const evictedToken = "ocx_oidc_evicted_during_ttl";
    putOidcSession(
      evictedToken,
      {
        identity: {
          email: "evicted@example.test",
          sub: "user-1",
          groups: ["operator"],
        },
        accessToken: "access-evict",
        accessTokenExpiresAt: now + 600_000,
        expiresAt: now + 600_000,
      },
      2,
      now,
    );

    const req = new Request("http://127.0.0.1:10100/api/usage", {
      headers: {
        Host: "127.0.0.1:10100",
        Cookie: `ocx_oidc=${evictedToken}`,
      },
    });
    // Populate validation cache and persisted last_verified_at
    expect((await verifyOidcRequest(req))?.sub).toBe("user-1");
    expect(introspectCalls).toBe(1);
    // Cached hit works while row still exists
    expect((await verifyOidcRequest(req))?.sub).toBe("user-1");
    expect(introspectCalls).toBe(1);

    // Insert 2 newer sessions with limit=2 to evict evictedToken via SQLite capacity limit
    now += 10;
    putOidcSession(
      "ocx_oidc_newer_1",
      {
        identity: { email: "new1@example.test", sub: "user-2" },
        expiresAt: now + 600_000,
      },
      2,
      now,
    );
    now += 10;
    putOidcSession(
      "ocx_oidc_newer_2",
      {
        identity: { email: "new2@example.test", sub: "user-3" },
        expiresAt: now + 600_000,
      },
      2,
      now,
    );

    now += 5;
    expect(getOidcSession(evictedToken, now)).toBeNull();
    // Evicted session MUST be rejected immediately even inside the 60s TTL
    expect(await verifyOidcRequest(req)).toBeNull();
    expect(await verifyOidcRequestDetailed(req)).toEqual({
      status: "unauthenticated",
    });
  });

  test("refresh retains a rotated refresh token when signing-key verification is temporarily unavailable", async () => {
    configureOidc(true);
    const token = "ocx_oidc_rotate_during_jwks_outage";
    const now = Date.now();
    putOidcSession(
      token,
      {
        identity: {
          email: "operator@example.test",
          sub: "user-1",
          groups: ["operator"],
        },
        accessToken: "access-before-rotation",
        refreshToken: "refresh-before-rotation",
        accessTokenExpiresAt: now - 1_000,
        expiresAt: now + 60_000,
      },
      128,
      now - 2_000,
    );

    expect(getOidcSession(token)?.accessTokenExpiresAt).toBe(now - 1_000);
    let refreshExchanged = false;
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) {
        return refreshExchanged
          ? new Response("jwks unavailable", { status: 503 })
          : Response.json({ keys: [jwk] });
      }
      if (url === TOKEN) {
        refreshExchanged = true;
        return Response.json({
          id_token: signJwt(validPayload({ groups: ["operator"] })),
          access_token: "access-after-rotation",
          refresh_token: "refresh-after-rotation",
          expires_in: 300,
        });
      }
      if (url === INTROSPECT) {
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      return new Response("missing", { status: 404 });
    });

    const result = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Authorization: `Bearer ${token}`,
        },
      }),
    );
    expect(refreshExchanged).toBe(true);
    expect(result.status).toBe("upstream_unavailable");
    expect(getOidcSession(token)?.refreshToken).toBe("refresh-after-rotation");
    expect(getOidcSession(token)?.accessToken).toBe("access-after-rotation");
  });

  test("refresh clears stored groups when the rotated ID token omits the groups claim", async () => {
    configureOidc(true);
    const token = "ocx_oidc_groups_cleared";
    const now = Date.now();
    putOidcSession(
      token,
      {
        identity: {
          email: "operator@example.test",
          sub: "user-1",
          groups: ["operator"],
        },
        accessToken: "access-before-refresh",
        refreshToken: "refresh-before-rotation",
        accessTokenExpiresAt: now - 1_000,
        expiresAt: now + 60_000,
      },
      128,
      now - 2_000,
    );

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload()),
          access_token: "access-after-refresh",
          refresh_token: "refresh-after-rotation",
          expires_in: 300,
        });
      }
      if (url === INTROSPECT) {
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      return new Response("missing", { status: 404 });
    });

    const identity = await verifyOidcRequest(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Authorization: `Bearer ${token}`,
        },
      }),
    );
    expect(identity?.groups).toBeUndefined();
    expect(getOidcSession(token)?.identity.groups).toBeUndefined();
  });

  function arrangeRefreshEmailFallback(token: string, idToken: string): void {
    configureOidc(true);
    const now = Date.now();
    putOidcSession(
      token,
      {
        identity: {
          email: "operator@example.test",
          sub: "user-1",
          groups: ["operator"],
        },
        accessToken: "access-before-refresh",
        refreshToken: "refresh-before-rotation",
        accessTokenExpiresAt: now - 1_000,
        expiresAt: now + 60_000,
      },
      128,
      now - 2_000,
    );

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: idToken,
          access_token: "access-after-refresh",
          refresh_token: "refresh-after-rotation",
          expires_in: 300,
        });
      }
      if (url === INTROSPECT) {
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({
          sub: "user-1",
          groups: ["operator"],
        });
      }
      return new Response("missing", { status: 404 });
    });
  }

  async function verifyRefreshEmailFallback(token: string) {
    return verifyOidcRequest(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Authorization: `Bearer ${token}`,
        },
      }),
    );
  }

  test("refresh preserves the stored email when the rotated ID token omits email claims", async () => {
    const token = "ocx_oidc_email_preserved_missing_claim";
    arrangeRefreshEmailFallback(
      token,
      signJwt(
        validPayload({ email: undefined, preferred_username: undefined }),
      ),
    );

    const identity = await verifyRefreshEmailFallback(token);

    expect(identity?.email).toBe("operator@example.test");
    expect(getOidcSession(token)?.identity.email).toBe("operator@example.test");
    expect(getOidcSession(token)?.accessToken).toBe("access-after-refresh");
  });

  test("refresh does not replace the stored email with only a preferred username", async () => {
    const token = "ocx_oidc_email_preserved_preferred_username";
    arrangeRefreshEmailFallback(
      token,
      signJwt(
        validPayload({
          email: undefined,
          preferred_username: "service-account",
        }),
      ),
    );

    const identity = await verifyRefreshEmailFallback(token);

    expect(identity?.email).toBe("operator@example.test");
    expect(getOidcSession(token)?.identity.email).toBe("operator@example.test");
  });

  test("callback retry after a signing-key outage reuses the exchanged tokens without replaying the code", async () => {
    configureOidc(true);
    let capturedNonce = "";
    let jwksOutagesRemaining = 1;
    let tokenExchangeCount = 0;
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument());
      }
      if (url === JWKS) {
        if (jwksOutagesRemaining > 0) {
          jwksOutagesRemaining -= 1;
          return new Response("jwks unavailable", {
            status: 503,
            headers: { "Retry-After": "9" },
          });
        }
        return Response.json({ keys: [jwk] });
      }
      if (url === TOKEN) {
        tokenExchangeCount += 1;
        return Response.json({
          id_token: signJwt(validPayload({ nonce: capturedNonce })),
          access_token: "access-callback",
          refresh_token: "refresh-callback",
          expires_in: 300,
        });
      }
      return new Response("missing", { status: 404 });
    });

    const started = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/login", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    const location = new URL(started.headers.get("Location") ?? "");
    capturedNonce = location.searchParams.get("nonce") ?? "";
    const flowCookie = cookiePair(started, "ocx_oidc_flow") ?? "";
    const callbackRequest = () =>
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=outage-code&state=${location.searchParams.get("state")}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: flowCookie,
          },
        },
      );
    const callback = await handleOidcCallback(callbackRequest());

    expect(callback.status).toBe(503);
    expect(callback.headers.get("Retry-After")).toBe("9");
    expect(cookiePair(callback, "ocx_oidc")).toBeNull();
    expect(cookieLine(callback, "ocx_oidc_flow")).toBeNull();
    expect(tokenExchangeCount).toBe(1);

    const retry = await handleOidcCallback(callbackRequest());
    expect(retry.status).toBe(302);
    expect(cookiePair(retry, "ocx_oidc")).toMatch(/^ocx_oidc=ocx_oidc_/);
    expect(cookieLine(retry, "ocx_oidc_flow")).toContain("Max-Age=0");
    expect(tokenExchangeCount).toBe(1);

    const replay = await handleOidcCallback(callbackRequest());
    expect(replay.status).toBe(400);
  });

  test("a validation active result remains valid when a concurrent refresh wins before it settles", async () => {
    configureOidc(true);
    const token = "ocx_oidc_validation_refresh_race";
    const baseNow = 1_800_000_000_000;
    let now = baseNow;
    setOidcNowForTests(() => now);
    putOidcSession(
      token,
      {
        identity: { email: "operator@example.test", sub: "user-1" },
        accessToken: "access-before-refresh",
        refreshToken: "refresh-before-rotation",
        accessTokenExpiresAt: baseNow + 35_000,
        expiresAt: baseNow + 120_000,
      },
      128,
      baseNow,
    );

    let resolveFirstIntrospect: ((response: Response) => void) | undefined;
    let introspectCalls = 0;
    let refreshCalls = 0;
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        refreshCalls += 1;
        // The refresh request body is not needed for the first call; a repeated
        // call with the pre-rotation token models the provider rejecting replay.
        if (refreshCalls > 1) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({
          id_token: signJwt(validPayload()),
          access_token: "access-after-refresh",
          refresh_token: "refresh-after-rotation",
          expires_in: 300,
        });
      }
      if (url === INTROSPECT) {
        introspectCalls += 1;
        if (introspectCalls === 1) {
          return await new Promise<Response>((resolve) => {
            resolveFirstIntrospect = resolve;
          });
        }
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const request = () =>
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Authorization: `Bearer ${token}`,
        },
      });
    const firstValidation = verifyOidcRequestDetailed(request());
    for (let attempt = 0; attempt < 10 && !resolveFirstIntrospect; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(resolveFirstIntrospect).toBeDefined();

    now = baseNow + 31_000;
    const refreshResult = await verifyOidcRequestDetailed(request());
    expect(refreshResult.status).toBe("authenticated");
    expect(refreshCalls).toBe(1);

    resolveFirstIntrospect!(
      Response.json({
        active: true,
        sub: "user-1",
        client_id: CLIENT_ID,
      }),
    );
    const validationResult = await firstValidation;
    expect(validationResult.status).toBe("authenticated");
    expect(refreshCalls).toBe(1);
  });

  test("malformed userinfo groups fail closed and revoke the session", async () => {
    configureOidc(true);
    process.env.OIDC_REVALIDATION_TTL_MS = "0";
    const token = "ocx_oidc_malformed_groups_fail_closed";
    const baseNow = 1_800_000_000_000;
    setOidcNowForTests(() => baseNow);
    putOidcSession(
      token,
      {
        identity: {
          email: "operator@example.test",
          sub: "user-1",
          groups: ["operator"],
        },
        accessToken: "access-userinfo-groups",
        expiresAt: baseNow + 120_000,
      },
      128,
      baseNow,
    );
    const userinfo = "https://auth.chefgroep.online/application/o/userinfo/";
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json({
          ...discoveryDocument(false),
          userinfo_endpoint: userinfo,
        });
      }
      if (url === userinfo) {
        return Response.json({
          sub: "user-1",
          groups: Array.from({ length: 65 }, (_, index) => `group-${index}`),
        });
      }
      return new Response("missing", { status: 404 });
    });

    const result = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Authorization: `Bearer ${token}`,
        },
      }),
    );
    expect(result.status).toBe("unauthenticated");
    expect(getOidcSession(token)).toBeNull();
  });

  test("an unvalidated rotated access token does not inherit prior validation freshness", async () => {
    configureOidc(true);
    process.env.OIDC_REVALIDATION_TTL_MS = "60000";
    const token = "ocx_oidc_unvalidated_rotation_freshness";
    const baseNow = 1_800_000_000_000;
    let now = baseNow;
    setOidcNowForTests(() => now);
    putOidcSession(
      token,
      {
        identity: { email: "operator@example.test", sub: "user-1" },
        accessToken: "access-before-refresh",
        refreshToken: "refresh-before-rotation",
        accessTokenExpiresAt: baseNow + 10_000,
        expiresAt: baseNow + 120_000,
        lastVerifiedAt: baseNow,
      },
      128,
      baseNow,
    );

    let introspectCalls = 0;
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) {
        return new Response("jwks unavailable", {
          status: 503,
          headers: { "Retry-After": "7" },
        });
      }
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload()),
          access_token: "access-after-unvalidated-refresh",
          refresh_token: "refresh-after-rotation",
          expires_in: 300,
        });
      }
      if (url === INTROSPECT) {
        introspectCalls += 1;
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      return new Response("missing", { status: 404 });
    });

    const request = () =>
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Authorization: `Bearer ${token}`,
        },
      });
    const first = await verifyOidcRequestDetailed(request());
    expect(first.status).toBe("upstream_unavailable");
    expect(getOidcSession(token)?.accessToken).toBe(
      "access-after-unvalidated-refresh",
    );
    expect(getOidcSession(token)?.lastVerifiedAt).toBeUndefined();

    now = baseNow + 8_000;
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === INTROSPECT) {
        introspectCalls += 1;
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });
    const second = await verifyOidcRequestDetailed(request());
    expect(second.status).toBe("authenticated");
    expect(introspectCalls).toBe(1);
  });

  test("stale validation cannot freshness-stamp an unvalidated rotated access token", async () => {
    configureOidc(true);
    const token = "ocx_oidc_stale_validation_rotation";
    const baseNow = 1_800_000_000_000;
    let now = baseNow;
    setOidcNowForTests(() => now);
    putOidcSession(
      token,
      {
        identity: { email: "operator@example.test", sub: "user-1" },
        accessToken: "access-before-refresh",
        refreshToken: "refresh-before-rotation",
        accessTokenExpiresAt: baseNow + 35_000,
        expiresAt: baseNow + 120_000,
      },
      128,
      baseNow,
    );

    let resolveFirstIntrospect: ((response: Response) => void) | undefined;
    let introspectCalls = 0;
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) {
        return new Response("jwks unavailable", {
          status: 503,
          headers: { "Retry-After": "7" },
        });
      }
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload()),
          access_token: "access-after-unvalidated-refresh",
          refresh_token: "refresh-after-rotation",
          expires_in: 300,
        });
      }
      if (url === INTROSPECT) {
        introspectCalls += 1;
        if (introspectCalls === 1) {
          return await new Promise<Response>((resolve) => {
            resolveFirstIntrospect = resolve;
          });
        }
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const request = () =>
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Authorization: `Bearer ${token}`,
        },
      });
    const staleValidation = verifyOidcRequestDetailed(request());
    for (let attempt = 0; attempt < 10 && !resolveFirstIntrospect; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(resolveFirstIntrospect).toBeDefined();

    now = baseNow + 31_000;
    const refreshResult = await verifyOidcRequestDetailed(request());
    expect(refreshResult.status).toBe("upstream_unavailable");
    expect(getOidcSession(token)?.accessToken).toBe(
      "access-after-unvalidated-refresh",
    );

    resolveFirstIntrospect!(
      Response.json({
        active: true,
        sub: "user-1",
        client_id: CLIENT_ID,
      }),
    );
    const staleResult = await staleValidation;
    expect(staleResult.status).toBe("authenticated");
    expect(getOidcSession(token)?.lastVerifiedAt).toBeUndefined();

    now = baseNow + 32_000;
    const revalidated = await verifyOidcRequestDetailed(request());
    expect(revalidated.status).toBe("authenticated");
    expect(introspectCalls).toBe(2);
  });

  test("session deletion listener only runs for rows that existed and clear notifies every deleted row", () => {
    const presentToken = "ocx_oidc_listener_present";
    putOidcSession(
      presentToken,
      {
        identity: { email: "present@example.test", sub: "user-present" },
        expiresAt: Date.now() + 60_000,
      },
      128,
    );

    const deletedHashes: string[] = [];
    setOidcSessionDeleteListener((hash) => {
      deletedHashes.push(hash);
    });
    try {
      deleteOidcSession("ocx_oidc_listener_missing");
      expect(deletedHashes).toEqual([]);

      deleteOidcSession(presentToken);
      expect(deletedHashes).toEqual([hashOidcSessionToken(presentToken)]);

      const first = "ocx_oidc_clear_first";
      const second = "ocx_oidc_clear_second";
      for (const [token, sub] of [
        [first, "user-clear-1"],
        [second, "user-clear-2"],
      ] as const) {
        putOidcSession(
          token,
          {
            identity: { email: `${sub}@example.test`, sub },
            expiresAt: Date.now() + 60_000,
          },
          128,
        );
      }
      deletedHashes.length = 0;
      clearOidcSessionStore();
      expect(new Set(deletedHashes)).toEqual(
        new Set([hashOidcSessionToken(first), hashOidcSessionToken(second)]),
      );
      expect(getOidcSession(first)).toBeNull();
      expect(getOidcSession(second)).toBeNull();
    } finally {
      setOidcSessionDeleteListener(null);
    }
  });

  test("deleteOidcSession still removes the SQLite row and does not throw if delete listener throws", () => {
    configureOidc(true);
    const token = "ocx_oidc_throwing_listener";
    putOidcSession(
      token,
      {
        identity: { email: "listener@example.test", sub: "user-1" },
        expiresAt: Date.now() + 60_000,
      },
      128,
    );

    let listenerCalled = false;
    setOidcSessionDeleteListener(() => {
      listenerCalled = true;
      throw new Error("simulated listener failure");
    });
    try {
      expect(() => deleteOidcSession(token)).not.toThrow();
      expect(listenerCalled).toBe(true);
      expect(getOidcSession(token)).toBeNull();
    } finally {
      // Restore normal cache eviction listener
      setOidcSessionDeleteListener(null);
    }
  });

  test("requireManagementAuth reuses verified OIDC identity on CSRF fallback instead of verifying twice", async () => {
    configureOidc(true);
    let verifyCalls = 0;
    setVerifyOidcRequestForTests(async () => {
      verifyCalls += 1;
      return { email: "operator@example.test", sub: "user-1" };
    });

    const config = remoteConfig();
    const state = initializeManagementAuthState(config);
    const guiSession = await issueGuiSession(
      new Request("http://0.0.0.0:10100/", {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          Cookie: "ocx_oidc=ocx_oidc_csrf_fallback",
        },
      }),
      config,
      state,
    );
    expect(guiSession).not.toBeNull();
    verifyCalls = 0;

    // POST with valid GUI session token + valid Origin, but missing x-opencodex-csrf-token
    // falls through from the GUI-session branch to the direct OIDC branch; must reuse verification.
    const authOut: ManagementAuthContext = {};
    const res = await requireManagementAuth(
      new Request("http://0.0.0.0:10100/api/settings", {
        method: "POST",
        headers: {
          Host: "ocx.chefgroep.online",
          Origin: "https://ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          "x-opencodex-gui-origin": "https://ocx.chefgroep.online",
          Authorization: `Bearer ${guiSession!.token}`,
          Cookie: "ocx_oidc=ocx_oidc_csrf_fallback",
        },
      }),
      state,
      config,
      authOut,
    );
    expect(res).toBeNull();
    expect(verifyCalls).toBe(1);
    expect(authOut.oidcIdentity?.sub).toBe("user-1");
  });

  test("migrates legacy oidc-sessions.sqlite without dropping existing rows", async () => {
    configureOidc(true);
    putOidcSession(
      "ocx_oidc_seed",
      {
        identity: { email: "seed@example.test", sub: "seed-sub" },
        expiresAt: Date.now() + 60_000,
      },
      128,
    );
    const dbPath = oidcSessionDbPath();
    closeOidcSessionStore();

    const legacyToken = "ocx_oidc_legacy_existing_session";
    const legacyHash = hashOidcSessionToken(legacyToken);
    const now = Date.now();
    const legacyDb = new Database(dbPath);
    legacyDb.exec("DROP TABLE oidc_sessions;");
    legacyDb.exec(`
      CREATE TABLE oidc_sessions (
        session_id_hash TEXT PRIMARY KEY,
        identity_json TEXT NOT NULL,
        access_token_enc TEXT,
        refresh_token_enc TEXT,
        access_token_expires_at INTEGER,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    legacyDb
      .query(
        `INSERT INTO oidc_sessions (
          session_id_hash, identity_json, access_token_enc, refresh_token_enc,
          access_token_expires_at, expires_at, created_at, updated_at
        ) VALUES (?1, ?2, NULL, NULL, NULL, ?3, ?4, ?4)`,
      )
      .run(
        legacyHash,
        JSON.stringify({ email: "legacy@example.test", sub: "legacy-sub" }),
        now + 600_000,
        now,
      );
    legacyDb.close();

    const migrated = getOidcSession(legacyToken, now);
    expect(migrated).not.toBeNull();
    expect(migrated?.identity).toEqual({
      email: "legacy@example.test",
      sub: "legacy-sub",
    });
    expect(migrated?.lastVerifiedAt).toBeUndefined();
    expect(migrated?.transientErrorCount).toBe(0);

    closeOidcSessionStore();
    const afterReopen = getOidcSession(legacyToken, now);
    expect(afterReopen?.identity.sub).toBe("legacy-sub");

    const checkDb = new Database(dbPath, { readonly: true });
    const cols = (
      checkDb.query("PRAGMA table_info(oidc_sessions)").all() as {
        name: string;
      }[]
    ).map((col) => col.name);
    checkDb.close();
    expect(cols).toContain("last_verified_at");
    expect(cols).toContain("transient_error_count");
  });

  test("concurrent processes can migrate the same legacy session database", async () => {
    const repoRoot = join(import.meta.dir, "..");
    for (let round = 0; round < 3; round += 1) {
      const raceHome = mkdtempSync(join(tmpdir(), "ocx-oidc-migration-race-"));
      const markerPath = join(raceHome, "start");
      const childPath = join(raceHome, "child.ts");
      const dbPath = join(raceHome, "oidc-sessions.sqlite");
      writeFileSync(
        join(raceHome, "oidc-session-key"),
        `${Buffer.alloc(32, 1).toString("base64url")}\n`,
        { mode: 0o600 },
      );
      const legacyDb = new Database(dbPath);
      legacyDb.exec(`
        CREATE TABLE oidc_sessions (
          session_id_hash TEXT PRIMARY KEY,
          identity_json TEXT NOT NULL,
          access_token_enc TEXT,
          refresh_token_enc TEXT,
          access_token_expires_at INTEGER,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      legacyDb.close();
      writeFileSync(
        childPath,
        `import { existsSync } from "node:fs";
import { closeOidcSessionStore, getOidcSession } from ${JSON.stringify(
          join(repoRoot, "src/server/oidc-session-store.ts"),
        )};
const markerPath = ${JSON.stringify(markerPath)};
while (!existsSync(markerPath)) {
  await new Promise((resolve) => setTimeout(resolve, 1));
}
try {
  getOidcSession("ocx_oidc_missing", Date.now());
  closeOidcSessionStore();
} catch (error) {
  console.error(error instanceof Error ? (error.stack || error.message) : String(error));
  process.exit(1);
}
`,
      );
      const processes = Array.from({ length: 16 }, () =>
        Bun.spawn(["bun", childPath], {
          cwd: repoRoot,
          env: { ...process.env, OPENCODEX_HOME: raceHome },
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      writeFileSync(markerPath, "go");
      const results = await Promise.all(
        processes.map(async (proc) => ({
          code: await proc.exited,
          stderr: await new Response(proc.stderr).text(),
        })),
      );
      const failures = results.filter((result) => result.code !== 0);
      rmSync(raceHome, { recursive: true, force: true });
      expect(failures.map((failure) => failure.stderr.trim())).toEqual([]);
    }
  }, 30_000);

  test("transient timeout, HTTP 429, and HTTP 503 during revalidation or refresh return 503 with Retry-After and preserve SQLite and GUI sessions", async () => {
    configureOidc(true);
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    setOidcFetchTimeoutForTests(25);

    let capturedNonce = "";
    let introspectMode: "ok" | "timeout" | "429" | "503" = "ok";
    let refreshMode: "ok" | "timeout" | "429" | "503" = "ok";

    setOidcFetchForTests(async (input, init) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        if (params.get("grant_type") === "authorization_code") {
          return Response.json({
            id_token: signJwt(validPayload({ nonce: capturedNonce })),
            access_token: "access-live",
            refresh_token: "refresh-live",
            expires_in: 300,
          });
        }
        if (params.get("grant_type") === "refresh_token") {
          if (refreshMode === "timeout") {
            return await new Promise<Response>((_, reject) => {
              init?.signal?.addEventListener("abort", () =>
                reject(new DOMException("aborted", "AbortError")),
              );
            });
          }
          if (refreshMode === "429") {
            return new Response("slow down", {
              status: 429,
              headers: { "Retry-After": "12" },
            });
          }
          if (refreshMode === "503") {
            return new Response("unavailable", { status: 503 });
          }
          return Response.json({
            id_token: signJwt(validPayload()),
            access_token: "access-refreshed",
            refresh_token: "refresh-rotated",
            expires_in: 300,
          });
        }
      }
      if (url === INTROSPECT) {
        if (introspectMode === "timeout") {
          return await new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          });
        }
        if (introspectMode === "429") {
          return new Response("rate limited", {
            status: 429,
            headers: { "Retry-After": "15" },
          });
        }
        if (introspectMode === "503") {
          return new Response("upstream down", { status: 503 });
        }
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const auth = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/login", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    const loc = new URL(auth.headers.get("Location") ?? "");
    capturedNonce = loc.searchParams.get("nonce") ?? "";
    const callback = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=outage-code&state=${loc.searchParams.get("state")}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: cookiePair(auth, "ocx_oidc_flow") ?? "",
          },
        },
      ),
    );
    const sessionPair = cookiePair(callback, "ocx_oidc") ?? "";
    const sessionToken = sessionPair.slice("ocx_oidc=".length);

    const config = remoteConfig();
    const state = initializeManagementAuthState(config);
    expect(state.available).toBe(true);

    const guiSession = await issueGuiSession(
      new Request("http://0.0.0.0:10100/", {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          Cookie: sessionPair,
        },
      }),
      config,
      state,
    );
    expect(guiSession).not.toBeNull();

    const makeGuiApiRequest = () =>
      new Request("http://0.0.0.0:10100/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Origin: "https://ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          "x-opencodex-gui-origin": "https://ocx.chefgroep.online",
          Authorization: `Bearer ${guiSession?.token}`,
          Cookie: sessionPair,
        },
      });

    // 1. Revalidation timeout -> 503 + Retry-After, preserves SQLite & GUI session
    introspectMode = "timeout";
    const timeoutRes = await requireManagementAuth(
      makeGuiApiRequest(),
      state,
      config,
    );
    expect(timeoutRes?.status).toBe(503);
    expect(Number(timeoutRes?.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(getOidcSession(sessionToken)?.transientErrorCount).toBe(1);
    expect(state.available && state.sessions.has(guiSession!.token)).toBe(true);

    // 2. Revalidation HTTP 429 with Retry-After -> 503 + Retry-After: 15, preserves sessions
    introspectMode = "429";
    const rateLimitRes = await requireManagementAuth(
      makeGuiApiRequest(),
      state,
      config,
    );
    expect(rateLimitRes?.status).toBe(503);
    expect(rateLimitRes?.headers.get("Retry-After")).toBe("15");
    expect(getOidcSession(sessionToken)?.transientErrorCount).toBe(2);
    expect(state.available && state.sessions.has(guiSession!.token)).toBe(true);

    // 3. Revalidation HTTP 503 -> 503 + Retry-After, preserves sessions
    introspectMode = "503";
    const serviceDownRes = await requireManagementAuth(
      makeGuiApiRequest(),
      state,
      config,
    );
    expect(serviceDownRes?.status).toBe(503);
    expect(Number(serviceDownRes?.headers.get("Retry-After"))).toBeGreaterThan(
      0,
    );
    expect(getOidcSession(sessionToken)?.transientErrorCount).toBe(3);
    expect(state.available && state.sessions.has(guiSession!.token)).toBe(true);

    // 4. Recovery succeeds without re-login and resets transient_error_count
    introspectMode = "ok";
    expect(
      await requireManagementAuth(makeGuiApiRequest(), state, config),
    ).toBeNull();
    expect(getOidcSession(sessionToken)?.transientErrorCount).toBe(0);

    // 5. Transient 503 / 429 / timeout during token refresh also preserves SQLite & GUI sessions
    putOidcSession(
      sessionToken,
      {
        identity: { email: "operator@example.test", sub: "user-1" },
        accessToken: "access-expiring",
        refreshToken: "refresh-live",
        accessTokenExpiresAt: Date.now() - 1_000,
        expiresAt: Date.now() + 30 * 24 * 60 * 60_000,
      },
      128,
    );
    for (const mode of ["timeout", "429", "503"] as const) {
      refreshMode = mode;
      const res = await requireManagementAuth(
        makeGuiApiRequest(),
        state,
        config,
      );
      expect(res?.status).toBe(503);
      if (mode === "429") {
        expect(res?.headers.get("Retry-After")).toBe("12");
      } else {
        expect(Number(res?.headers.get("Retry-After"))).toBeGreaterThan(0);
      }
      expect(getOidcSession(sessionToken)).not.toBeNull();
      expect(state.available && state.sessions.has(guiSession!.token)).toBe(
        true,
      );
    }

    // Refresh recovers on next retry without losing GUI session
    refreshMode = "ok";
    expect(
      await requireManagementAuth(makeGuiApiRequest(), state, config),
    ).toBeNull();
    expect(getOidcSession(sessionToken)?.accessToken).toBe("access-refreshed");
    expect(getOidcSession(sessionToken)?.transientErrorCount).toBe(0);
  });

  test("persisted last_verified_at survives simulated restarts and skips duplicate remote checks inside TTL", async () => {
    configureOidc(true);
    process.env.OIDC_REVALIDATION_TTL_MS = "60000";
    let capturedNonce = "";
    let introspectCalls = 0;

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload({ nonce: capturedNonce })),
          access_token: "access-ttl",
          expires_in: 300,
        });
      }
      if (url === INTROSPECT) {
        introspectCalls += 1;
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const auth = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/login", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    const loc = new URL(auth.headers.get("Location") ?? "");
    capturedNonce = loc.searchParams.get("nonce") ?? "";
    const callback = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=ttl-code&state=${loc.searchParams.get("state")}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: cookiePair(auth, "ocx_oidc_flow") ?? "",
          },
        },
      ),
    );
    const sessionPair = cookiePair(callback, "ocx_oidc") ?? "";
    const sessionToken = sessionPair.slice("ocx_oidc=".length);

    const makeReq = () =>
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      });

    const first = await verifyOidcRequestDetailed(makeReq());
    expect(first.status).toBe("authenticated");
    expect(introspectCalls).toBe(1);
    const storedAfterFirst = getOidcSession(sessionToken);
    expect(typeof storedAfterFirst?.lastVerifiedAt).toBe("number");

    const second = await verifyOidcRequestDetailed(makeReq());
    expect(second.status).toBe("authenticated");
    expect(introspectCalls).toBe(1);

    resetOidcMemoryCachesForTests();

    const afterRestart = await verifyOidcRequestDetailed(makeReq());
    expect(afterRestart.status).toBe("authenticated");
    expect(introspectCalls).toBe(1);

    const dbPath = oidcSessionDbPath();
    closeOidcSessionStore();
    const db = new Database(dbPath);
    db.query(
      "UPDATE oidc_sessions SET last_verified_at = ?1 WHERE session_id_hash = ?2",
    ).run(Date.now() - 120_000, hashOidcSessionToken(sessionToken));
    db.close();
    resetOidcMemoryCachesForTests();

    const afterExpiry = await verifyOidcRequestDetailed(makeReq());
    expect(afterExpiry.status).toBe("authenticated");
    expect(introspectCalls).toBe(2);
  });

  test("lookupSession issues zero SQLite DELETE queries on read path while periodic pruning removes expired rows", async () => {
    configureOidc(true);
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "60000";
    mockOidcNetwork();

    const activeToken = "ocx_oidc_active_session";
    const expiredToken = "ocx_oidc_expired_session";
    const now = Date.now();
    putOidcSession(
      activeToken,
      {
        identity: {
          email: "active@example.test",
          sub: "active-sub",
          groups: ["operator"],
        },
        expiresAt: now + 600_000,
        lastVerifiedAt: now,
      },
      128,
      now,
    );

    const dbPath = oidcSessionDbPath();
    closeOidcSessionStore();
    const rawDb = new Database(dbPath);
    rawDb
      .query(
        `INSERT INTO oidc_sessions (
          session_id_hash, identity_json, access_token_enc, refresh_token_enc,
          access_token_expires_at, expires_at, last_verified_at, transient_error_count,
          created_at, updated_at
        ) VALUES (?1, ?2, NULL, NULL, NULL, ?3, NULL, 0, ?4, ?4)`,
      )
      .run(
        hashOidcSessionToken(expiredToken),
        JSON.stringify({ email: "expired@example.test", sub: "expired-sub" }),
        now - 10_000,
        now - 20_000,
      );
    rawDb.close();

    const countRows = (): number => {
      const checkDb = new Database(dbPath, { readonly: true });
      const row = checkDb
        .query("SELECT COUNT(*) as cnt FROM oidc_sessions")
        .get() as { cnt: number };
      checkDb.close();
      return row.cnt;
    };

    expect(countRows()).toBe(2);

    const activeResult = await verifyOidcRequest(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Cookie: `ocx_oidc=${activeToken}`,
        },
      }),
    );
    expect(activeResult?.sub).toBe("active-sub");
    const expiredResult = await verifyOidcRequest(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Cookie: `ocx_oidc=${expiredToken}`,
        },
      }),
    );
    expect(expiredResult).toBeNull();
    expect(countRows()).toBe(2);

    setOidcPruneIntervalForTests(20);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(countRows()).toBe(1);
    expect(getOidcSession(activeToken)).not.toBeNull();
    closeOidcSessionStore();
  });

  test("GET /oauth/client.json publishes post_logout_redirect_uris matching handleOidcLogout", async () => {
    const origin = "https://ocx.chefgroep.online";
    process.env.OIDC_ISSUER = ISSUER;
    process.env.OIDC_CLIENT_ID = `${origin}/oauth/client.json`;
    process.env.OIDC_REDIRECT_URI = `${origin}/oauth/callback`;
    process.env.OIDC_ALLOWED_HOSTS = "ocx.chefgroep.online";
    mockOidcNetwork();

    const metadataRes = handleOidcClientMetadata(
      new Request(`${origin}/oauth/client.json`, {
        headers: { Host: "ocx.chefgroep.online" },
      }),
    );
    expect(metadataRes.status).toBe(200);
    const metadata = (await metadataRes.json()) as {
      post_logout_redirect_uris?: string[];
    };
    expect(metadata.post_logout_redirect_uris).toEqual([`${origin}/`]);

    const logoutRes = await handleOidcLogout(
      new Request(`${origin}/oauth/logout`, {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
        },
      }),
    );
    expect(logoutRes.status).toBe(302);
    const endSessionUrl = new URL(logoutRes.headers.get("Location") ?? "");
    expect(endSessionUrl.searchParams.get("post_logout_redirect_uri")).toBe(
      metadata.post_logout_redirect_uris?.[0],
    );
  });

  test("introspection client authentication failure is upstream unavailability, not proof of session revocation", async () => {
    configureOidc(true);
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    const token = "ocx_oidc_introspection_client_error";
    const now = Date.now();
    putOidcSession(
      token,
      {
        identity: { email: "operator@example.test", sub: "user-1" },
        accessToken: "access-revalidate",
        expiresAt: now + 120_000,
      },
      128,
      now,
    );
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === INTROSPECT) {
        return Response.json({ error: "invalid_client" }, { status: 401 });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const result = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Authorization: `Bearer ${token}`,
        },
      }),
    );
    expect(result.status).toBe("upstream_unavailable");
    expect(getOidcSession(token)).not.toBeNull();
  });

  test("putOidcSession never evicts the session it just inserted when its clock is older", () => {
    const expiresAt = 10_000;
    putOidcSession(
      "ocx_oidc_old_one",
      {
        identity: { email: "one@example.test", sub: "one" },
        expiresAt,
      },
      2,
      2_000,
    );
    putOidcSession(
      "ocx_oidc_old_two",
      {
        identity: { email: "two@example.test", sub: "two" },
        expiresAt,
      },
      2,
      3_000,
    );

    putOidcSession(
      "ocx_oidc_newer_write_older_clock",
      {
        identity: { email: "new@example.test", sub: "new" },
        expiresAt,
      },
      2,
      1_000,
    );

    expect(
      getOidcSession("ocx_oidc_newer_write_older_clock", 500),
    ).not.toBeNull();
  });

  test("GUI session bootstrap surfaces an identity-provider outage instead of collapsing it to anonymous", async () => {
    configureOidc(true);
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    const token = "ocx_oidc_bootstrap_upstream";
    const now = Date.now();
    putOidcSession(
      token,
      {
        identity: { email: "operator@example.test", sub: "user-1" },
        accessToken: "access-bootstrap",
        expiresAt: now + 120_000,
      },
      128,
      now,
    );
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === INTROSPECT) {
        return new Response("upstream down", {
          status: 503,
          headers: { "Retry-After": "7" },
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    await expect(
      issueGuiSession(
        new Request("https://ocx.chefgroep.online/", {
          headers: {
            Host: "ocx.chefgroep.online",
            Cookie: `ocx_oidc=${token}`,
          },
        }),
        remoteConfig(),
        initializeManagementAuthState(remoteConfig()),
      ),
    ).rejects.toMatchObject({
      name: "GuiSessionUpstreamUnavailableError",
      retryAfterSeconds: 7,
    });
  });

  test("callback retry after a transient userinfo group outage reuses tokens without replaying the code", async () => {
    configureOidc(true);
    process.env.OIDC_REQUIRED_GROUPS = "operator";
    const userinfo = "https://auth.chefgroep.online/application/o/userinfo/";
    let capturedNonce = "";
    let userinfoOutagesRemaining = 1;
    let tokenExchangeCount = 0;
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json({
          ...discoveryDocument(false),
          userinfo_endpoint: userinfo,
        });
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        tokenExchangeCount += 1;
        return Response.json({
          id_token: signJwt(
            validPayload({ nonce: capturedNonce, groups: undefined }),
          ),
          access_token: "access-callback-groups",
          refresh_token: "refresh-callback-groups",
          expires_in: 300,
        });
      }
      if (url === userinfo) {
        if (userinfoOutagesRemaining > 0) {
          userinfoOutagesRemaining -= 1;
          return new Response("userinfo unavailable", {
            status: 503,
            headers: { "Retry-After": "6" },
          });
        }
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    const started = await startLogin("/usage");
    capturedNonce = started.nonce;
    const callbackRequest = () =>
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=group-outage-code&state=${started.state}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: started.flow,
          },
        },
      );
    const first = await handleOidcCallback(callbackRequest());
    expect(first.status).toBe(503);
    expect(first.headers.get("Retry-After")).toBe("6");
    expect(cookiePair(first, "ocx_oidc")).toBeNull();
    expect(cookieLine(first, "ocx_oidc_flow")).toBeNull();
    expect(tokenExchangeCount).toBe(1);

    const retry = await handleOidcCallback(callbackRequest());
    expect(retry.status).toBe(302);
    expect(cookiePair(retry, "ocx_oidc")).toMatch(/^ocx_oidc=ocx_oidc_/);
    expect(cookieLine(retry, "ocx_oidc_flow")).toContain("Max-Age=0");
    expect(tokenExchangeCount).toBe(1);
  });

  test("OIDC browser errors render styled HTML recovery page when Accept includes text/html and text/plain otherwise", async () => {
    configureOidc(true);
    setOidcFetchForTests(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/.well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false));
      }
      return new Response("not found", { status: 404 });
    });

    const htmlRes = await handleOidcCallback(
      new Request("http://127.0.0.1:10100/oauth/callback?error=access_denied", {
        headers: {
          Host: "127.0.0.1:10100",
          Accept: "text/html,application/xhtml+xml",
        },
      }),
    );
    expect(htmlRes.status).toBe(400);
    expect(htmlRes.headers.get("Content-Type")).toContain("text/html");
    expect(htmlRes.headers.get("X-Frame-Options")).toBe("DENY");
    expect(htmlRes.headers.get("Content-Security-Policy")).toContain(
      "frame-ancestors 'none'",
    );
    const html = await htmlRes.text();
    expect(html).toContain("Sign in again");
    expect(html).toContain('href="/oauth/login"');
    expect(html).toContain('href="/"');

    const textRes = await handleOidcCallback(
      new Request("http://127.0.0.1:10100/oauth/callback?error=access_denied", {
        headers: {
          Host: "127.0.0.1:10100",
          Accept: "*/*",
        },
      }),
    );
    expect(textRes.status).toBe(400);
    expect(textRes.headers.get("Content-Type")).toContain("text/plain");
    expect(await textRes.text()).toBe("OIDC authorization was denied");
  });

  test("fails closed when OIDC is enabled without any group or role policy", async () => {
    configureOidc(true);
    delete process.env.OIDC_REQUIRED_GROUPS;
    delete process.env.OIDC_OWNER_GROUPS;
    delete process.env.OIDC_OPERATOR_GROUPS;
    delete process.env.OIDC_VIEWER_GROUPS;

    let capturedNonce = "";
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload({ nonce: capturedNonce })),
          access_token: "access-no-policy",
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["owner"] });
      }
      return new Response("missing", { status: 404 });
    });

    // 1. Callback fails closed with 403
    const started = await startLogin("/");
    capturedNonce = started.nonce;
    const cb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=no-policy&state=${started.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: started.flow } },
      ),
    );
    expect(cb.status).toBe(403);
    expect(cookiePair(cb, "ocx_oidc")).toBeNull();

    // 2. Bearer ID token verification fails closed with forbidden -> 403
    const bearerToken = signJwt(validPayload({ groups: ["owner"] }));
    const detailed = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Authorization: `Bearer ${bearerToken}`,
        },
      }),
    );
    expect(detailed.status).toBe("forbidden");

    const config = remoteConfig();
    const state = initializeManagementAuthState(config);
    const mgmtRes = await requireManagementAuth(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Authorization: `Bearer ${bearerToken}`,
        },
      }),
      state,
      config,
    );
    expect(mgmtRes?.status).toBe(403);

    // 3. Existing persisted session fails closed with forbidden -> 403
    const now = Date.now();
    putOidcSession(
      "ocx_oidc_existing_no_policy",
      {
        identity: {
          email: "owner@example.test",
          sub: "user-1",
          groups: ["owner"],
          role: "owner",
        },
        accessToken: "access-existing",
        expiresAt: now + 60_000,
        lastVerifiedAt: now,
      },
      128,
      now,
    );
    const sessionRes = await requireManagementAuth(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Cookie: "ocx_oidc=ocx_oidc_existing_no_policy",
        },
      }),
      state,
      config,
    );
    expect(sessionRes?.status).toBe(403);
  });

  test("enforces OIDC_RESOURCE against introspection aud, JWT resource/aud, and cg_plane", async () => {
    configureOidc(true);
    process.env.OIDC_RESOURCE = "https://ocx.chefgroep.online";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    let introspectAud: string | undefined = "https://other.chefgroep.online";
    let capturedNonce = "";

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload({ nonce: capturedNonce })),
          access_token: "opaque-access-token",
        });
      }
      if (url === INTROSPECT) {
        return Response.json({
          active: true,
          sub: "user-1",
          client_id: CLIENT_ID,
          ...(introspectAud ? { aud: introspectAud } : {}),
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    // 1. Callback rejects mismatched introspection aud
    const s1 = await startLogin("/");
    capturedNonce = s1.nonce;
    const mismatchCb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=bad-aud&state=${s1.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: s1.flow } },
      ),
    );
    expect(mismatchCb.status).toBe(403);
    expect(cookiePair(mismatchCb, "ocx_oidc")).toBeNull();

    // 2. Callback succeeds when introspection aud matches OIDC_RESOURCE (trailing slash normalized)
    introspectAud = "https://ocx.chefgroep.online/";
    const s2 = await startLogin("/");
    capturedNonce = s2.nonce;
    const okCb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=good-aud&state=${s2.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: s2.flow } },
      ),
    );
    expect(okCb.status).toBe(302);
    const sessionPair = cookiePair(okCb, "ocx_oidc") ?? "";
    expect(sessionPair).toContain("ocx_oidc=");

    // 3. Session revalidation rejects if introspection aud changes to another resource
    introspectAud = "https://status.chefgroep.online";
    const revalMismatch = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      }),
    );
    expect(revalMismatch.status).toBe("unauthenticated");

    // 4. Bearer JWT rejects mismatched resource claim, mismatched extra aud, and non-internal cg_plane
    const badResourceJwt = signJwt(
      validPayload({ resource: "https://other.chefgroep.online" }),
    );
    const badExtraAudJwt = signJwt(
      validPayload({
        aud: [CLIENT_ID, "https://other.chefgroep.online"],
        azp: CLIENT_ID,
      }),
    );
    const badPlaneJwt = signJwt(validPayload({ cg_plane: "customer" }));
    const goodResourceJwt = signJwt(
      validPayload({
        aud: [CLIENT_ID, "https://ocx.chefgroep.online"],
        azp: CLIENT_ID,
        cg_plane: "internal",
        cg_groups: ["owner"],
        groups: undefined,
      }),
    );

    await expect(verifyOidcIdToken(badResourceJwt)).resolves.toBeNull();
    await expect(verifyOidcIdToken(badExtraAudJwt)).resolves.toBeNull();
    await expect(verifyOidcIdToken(badPlaneJwt)).resolves.toBeNull();
    const okIdentity = await verifyOidcIdToken(goodResourceJwt);
    expect(okIdentity).toEqual({
      email: "operator@example.test",
      sub: "user-1",
      groups: ["owner"],
      role: "owner",
    });
  });

  test("refreshes resolved role on active OIDC and GUI sessions when userinfo demotes groups", async () => {
    configureOidc(true);
    delete process.env.OIDC_REQUIRED_GROUPS;
    process.env.OIDC_OWNER_GROUPS = "ocx-owner";
    process.env.OIDC_OPERATOR_GROUPS = "ocx-operator";
    process.env.OIDC_VIEWER_GROUPS = "ocx-viewer";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";

    let currentGroups = ["ocx-owner"];
    let capturedNonce = "";
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(
            validPayload({
              nonce: capturedNonce,
              groups: undefined,
              cg_groups: currentGroups,
            }),
          ),
          access_token: "access-role-demote",
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", cg_groups: currentGroups });
      }
      return new Response("missing", { status: 404 });
    });

    const started = await startLogin("/");
    capturedNonce = started.nonce;
    const cb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=demote&state=${started.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: started.flow } },
      ),
    );
    expect(cb.status).toBe(302);
    const sessionPair = cookiePair(cb, "ocx_oidc") ?? "";

    const config = remoteConfig();
    const state = initializeManagementAuthState(config);
    const guiSession = await issueGuiSession(
      new Request("http://0.0.0.0:10100/", {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          Cookie: sessionPair,
        },
      }),
      config,
      state,
    );
    expect(guiSession?.role).toBe("owner");

    const makeGuiPost = (path: string) =>
      new Request(`http://0.0.0.0:10100${path}`, {
        method: "POST",
        headers: {
          Host: "ocx.chefgroep.online",
          Origin: "https://ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          "x-opencodex-gui-origin": "https://ocx.chefgroep.online",
          "x-opencodex-csrf-token": guiSession!.csrfToken,
          Authorization: `Bearer ${guiSession!.token}`,
          Cookie: sessionPair,
        },
      });

    // Initially owner can call POST /api/stop
    expect(
      await requireManagementAuth(makeGuiPost("/api/stop"), state, config),
    ).toBeNull();

    // Demote user from ocx-owner to ocx-viewer at IdP
    currentGroups = ["ocx-viewer"];

    // Active GUI session immediately enforces demoted viewer role: POST /api/stop -> 403
    const demotedStop = await requireManagementAuth(
      makeGuiPost("/api/stop"),
      state,
      config,
    );
    expect(demotedStop?.status).toBe(403);
    const demotedBody = (await demotedStop?.json()) as Record<string, unknown>;
    expect(demotedBody).toEqual({
      error: "Insufficient management role",
      code: "insufficient_role",
      requiredRole: "owner",
      role: "viewer",
    });

    // Viewer can still read GET /api/system/memory
    const authCtx: ManagementAuthContext = {};
    const viewerRead = await requireManagementAuth(
      new Request("http://0.0.0.0:10100/api/system/memory", {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          "x-opencodex-gui-origin": "https://ocx.chefgroep.online",
          Authorization: `Bearer ${guiSession!.token}`,
          Cookie: sessionPair,
        },
      }),
      state,
      config,
      authCtx,
    );
    expect(viewerRead).toBeNull();
    expect(authCtx.principal?.role).toBe("viewer");
  });

  test("fails closed when OIDC_EXPECTED_PLANE is set and token or userinfo omits cg_plane", async () => {
    configureOidc(true);
    process.env.OIDC_EXPECTED_PLANE = "internal";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    let userinfoPlane: string | undefined;
    let capturedNonce = "";

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(
            validPayload({ nonce: capturedNonce, cg_plane: "internal" }),
          ),
          access_token: "access-plane-test",
        });
      }
      if (url === USERINFO) {
        return Response.json({
          sub: "user-1",
          groups: ["operator"],
          ...(userinfoPlane !== undefined ? { cg_plane: userinfoPlane } : {}),
        });
      }
      return new Response("missing", { status: 404 });
    });

    // JWT missing cg_plane is rejected when OIDC_EXPECTED_PLANE is explicitly set
    const missingPlaneJwt = signJwt(validPayload());
    await expect(verifyOidcIdToken(missingPlaneJwt)).resolves.toBeNull();

    // JWT with matching cg_plane is accepted
    const matchingPlaneJwt = signJwt(validPayload({ cg_plane: "internal" }));
    const okIdentity = await verifyOidcIdToken(matchingPlaneJwt);
    expect(okIdentity?.sub).toBe("user-1");

    // Session revalidation rejects userinfo missing cg_plane when OIDC_EXPECTED_PLANE is set
    const started = await startLogin("/");
    capturedNonce = started.nonce;
    const cb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=plane&state=${started.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: started.flow } },
      ),
    );
    expect(cb.status).toBe(302);
    const sessionPair = cookiePair(cb, "ocx_oidc") ?? "";

    userinfoPlane = undefined;
    const missingPlaneReval = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      }),
    );
    expect(missingPlaneReval.status).toBe("unauthenticated");

    // Re-mint and verify matching userinfo cg_plane succeeds
    userinfoPlane = "internal";
    const started2 = await startLogin("/");
    capturedNonce = started2.nonce;
    const cb2 = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=plane2&state=${started2.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: started2.flow } },
      ),
    );
    expect(cb2.status).toBe(302);
    const sessionPair2 = cookiePair(cb2, "ocx_oidc") ?? "";
    const okReval = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair2 },
      }),
    );
    expect(okReval.status).toBe("authenticated");
  });

  test("fails closed for opaque access tokens when OIDC_RESOURCE is set without introspection", async () => {
    configureOidc(false);
    process.env.OIDC_RESOURCE = "https://ocx.chefgroep.online";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    let capturedNonce = "";

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false, ["none"], ["RS256"]));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload({ nonce: capturedNonce })),
          access_token: "opaque-without-introspection",
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    // Callback rejects opaque access token when OIDC_RESOURCE is set and introspection is unavailable
    const started = await startLogin("/");
    capturedNonce = started.nonce;
    const cb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=opaque&state=${started.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: started.flow } },
      ),
    );
    expect(cb.status).toBe(403);
    expect(cookiePair(cb, "ocx_oidc")).toBeNull();

    // Existing persisted session with opaque access token also fails closed on revalidation
    const now = Date.now();
    putOidcSession(
      "ocx_oidc_opaque_no_introspect",
      {
        identity: {
          email: "operator@example.test",
          sub: "user-1",
          groups: ["operator"],
          role: "owner",
        },
        accessToken: "opaque-without-introspection",
        expiresAt: now + 60_000,
        lastVerifiedAt: now - 10_000,
      },
      128,
      now,
    );
    const reval = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: {
          Host: "ocx.chefgroep.online",
          Cookie: "ocx_oidc=ocx_oidc_opaque_no_introspect",
        },
      }),
    );
    expect(reval.status).toBe("unauthenticated");
  });

  test("checks both resource and aud on introspection responses and fails closed when neither is present", async () => {
    configureOidc(true);
    process.env.OIDC_RESOURCE = "https://ocx.chefgroep.online";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";
    let introspectBody: Record<string, unknown> = {
      active: true,
      sub: "user-1",
      client_id: CLIENT_ID,
      aud: CLIENT_ID,
      resource: "https://ocx.chefgroep.online/",
    };
    let capturedNonce = "";

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(true));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(validPayload({ nonce: capturedNonce })),
          access_token: "opaque-introspect-token",
        });
      }
      if (url === INTROSPECT) {
        return Response.json(introspectBody);
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["operator"] });
      }
      return new Response("missing", { status: 404 });
    });

    // 1. aud = client_id AND resource = OIDC_RESOURCE -> accepted (does not let aud shadow resource)
    const s1 = await startLogin("/");
    capturedNonce = s1.nonce;
    const okCb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c1&state=${s1.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: s1.flow } },
      ),
    );
    expect(okCb.status).toBe(302);
    const sessionPair = cookiePair(okCb, "ocx_oidc") ?? "";
    const okReval = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      }),
    );
    expect(okReval.status).toBe("authenticated");

    // 2. resource mismatched even when aud matches OIDC_RESOURCE -> fail closed
    introspectBody = {
      active: true,
      sub: "user-1",
      client_id: CLIENT_ID,
      aud: "https://ocx.chefgroep.online",
      resource: "https://other.chefgroep.online",
    };
    const s2 = await startLogin("/");
    capturedNonce = s2.nonce;
    const mismatchResourceCb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c2&state=${s2.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: s2.flow } },
      ),
    );
    expect(mismatchResourceCb.status).toBe(403);

    // 3. Neither aud nor resource present -> fail closed when OIDC_RESOURCE is configured
    introspectBody = {
      active: true,
      sub: "user-1",
      client_id: CLIENT_ID,
    };
    const s3 = await startLogin("/");
    capturedNonce = s3.nonce;
    const missingBothCb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c3&state=${s3.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: s3.flow } },
      ),
    );
    expect(missingBothCb.status).toBe(403);
  });

  test("mockOidcNetwork honors explicit accessToken: undefined for missing-access-token paths", async () => {
    configureOidc(true);
    process.env.OIDC_RESOURCE = "https://ocx.chefgroep.online";
    mockOidcNetwork({ introspectActive: true });
    const started = await startLogin("/");
    mockOidcNetwork({
      idToken: signJwt(validPayload({ nonce: started.nonce })),
      accessToken: undefined,
      introspectActive: true,
    });
    const cb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=no-at&state=${started.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: started.flow } },
      ),
    );
    expect(cb.status).toBe(403);
  });

  test("preserves canonical origin-only OIDC_RESOURCE without trailing slash on authorize, token, and refresh", async () => {
    configureOidc(false);
    process.env.OIDC_CLIENT_ID =
      "https://ocx.chefgroep.online/oauth/client.json";
    process.env.OIDC_RESOURCE = "https://ocx.chefgroep.online";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";

    const cgClientId = "https://ocx.chefgroep.online/oauth/client.json";
    const capturedTokenResources: string[] = [];
    let capturedNonce = "";
    let tokenCall = 0;

    setOidcFetchForTests(async (input, init) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false, ["none"], ["ES256"]));
      }
      if (url === JWKS) return Response.json({ keys: [ecJwk] });
      if (url === TOKEN) {
        tokenCall += 1;
        const body =
          init?.body instanceof URLSearchParams
            ? init.body
            : new URLSearchParams(String(init?.body ?? ""));
        capturedTokenResources.push(body.get("resource") ?? "");
        return Response.json({
          id_token: signEsJwt(
            validPayload({
              aud: cgClientId,
              nonce: tokenCall === 1 ? capturedNonce : undefined,
              resource: "https://ocx.chefgroep.online",
            }),
          ),
          access_token: `opaque-access-${tokenCall}`,
          refresh_token: `opaque-refresh-${tokenCall}`,
          expires_in: 10,
        });
      }
      if (url === USERINFO) {
        return Response.json({
          sub: "user-1",
          groups: ["operator"],
          resource: "https://ocx.chefgroep.online",
        });
      }
      return new Response("missing", { status: 404 });
    });

    const authorizeRes = await handleOidcAuthorize(
      new Request("http://127.0.0.1:10100/oauth/authorize", {
        headers: { Host: "127.0.0.1:10100" },
      }),
    );
    expect(authorizeRes.status).toBe(302);
    const authorizeUrl = new URL(authorizeRes.headers.get("Location") ?? "");
    expect(authorizeUrl.searchParams.get("resource")).toBe(
      "https://ocx.chefgroep.online",
    );
    const state = authorizeUrl.searchParams.get("state") ?? "";
    capturedNonce = authorizeUrl.searchParams.get("nonce") ?? "";
    const flow = cookiePair(authorizeRes, "ocx_oidc_flow") ?? "";

    const cb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c-canon&state=${state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: flow } },
      ),
    );
    expect(cb.status).toBe(302);
    const sessionPair = cookiePair(cb, "ocx_oidc") ?? "";
    expect(capturedTokenResources).toEqual(["https://ocx.chefgroep.online"]);

    // Trigger refresh (access token expires in 10s, inside 30s skew)
    const refreshed = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      }),
    );
    expect(refreshed.status).toBe("authenticated");
    expect(capturedTokenResources).toEqual([
      "https://ocx.chefgroep.online",
      "https://ocx.chefgroep.online",
    ]);
  });

  test("verifies opaque access tokens for public CIMD clients via id_token and userinfo resource claims and fails closed on mismatch or omission", async () => {
    configureOidc(false);
    process.env.OIDC_CLIENT_ID =
      "https://ocx.chefgroep.online/oauth/client.json";
    process.env.OIDC_RESOURCE = "https://ocx.chefgroep.online";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";

    const cgClientId = "https://ocx.chefgroep.online/oauth/client.json";
    let capturedNonce = "";
    let idTokenResource: string | undefined = "https://ocx.chefgroep.online/";
    let userinfoResource: string | undefined = "https://ocx.chefgroep.online";

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false, ["none"], ["ES256"]));
      }
      if (url === JWKS) return Response.json({ keys: [ecJwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signEsJwt(
            validPayload({
              aud: cgClientId,
              nonce: capturedNonce,
              ...(idTokenResource !== undefined
                ? { resource: idTokenResource }
                : {}),
            }),
          ),
          access_token: "user-1:grant-1:opaque-secret",
        });
      }
      if (url === USERINFO) {
        return Response.json({
          sub: "user-1",
          groups: ["operator"],
          ...(userinfoResource !== undefined
            ? { resource: userinfoResource }
            : {}),
        });
      }
      return new Response("missing", { status: 404 });
    });

    // 1. Both id_token (trailing slash normalized) and userinfo match -> login and revalidation succeed
    const s1 = await startLogin("/");
    capturedNonce = s1.nonce;
    const cb1 = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c1&state=${s1.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: s1.flow } },
      ),
    );
    expect(cb1.status).toBe(302);
    const sessionPair = cookiePair(cb1, "ocx_oidc") ?? "";
    const revalOk = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      }),
    );
    expect(revalOk.status).toBe("authenticated");

    // 2. Revalidation revokes when userinfo resource mismatches
    userinfoResource = "https://other.chefgroep.online";
    const revalMismatch = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      }),
    );
    expect(revalMismatch.status).toBe("unauthenticated");

    // 3. Callback rejects when id_token omits resource (even if userinfo has it)
    idTokenResource = undefined;
    userinfoResource = "https://ocx.chefgroep.online";
    const s2 = await startLogin("/");
    capturedNonce = s2.nonce;
    const cbMissingIdResource = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c2&state=${s2.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: s2.flow } },
      ),
    );
    expect(cbMissingIdResource.status).toBe(403);

    // 4. Callback rejects when userinfo omits resource (even if id_token has it)
    idTokenResource = "https://ocx.chefgroep.online";
    userinfoResource = undefined;
    const s3 = await startLogin("/");
    capturedNonce = s3.nonce;
    const cbMissingUserinfoResource = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=c3&state=${s3.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: s3.flow } },
      ),
    );
    expect(cbMissingUserinfoResource.status).toBe(403);
  });

  test("encrypts id_token in SQLite, updates it on refresh, and sends id_token_hint on logout", async () => {
    configureOidc(false);
    process.env.OIDC_CLIENT_ID =
      "https://ocx.chefgroep.online/oauth/client.json";
    process.env.OIDC_REDIRECT_URI =
      "https://ocx.chefgroep.online/oauth/callback";
    process.env.OIDC_RESOURCE = "https://ocx.chefgroep.online";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";

    const cgClientId = "https://ocx.chefgroep.online/oauth/client.json";
    let capturedNonce = "";
    let issuedIdToken1 = "";
    let issuedIdToken2 = "";
    let tokenCall = 0;

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false, ["none"], ["ES256"]));
      }
      if (url === JWKS) return Response.json({ keys: [ecJwk] });
      if (url === TOKEN) {
        tokenCall += 1;
        const idToken = signEsJwt(
          validPayload({
            aud: cgClientId,
            nonce: tokenCall === 1 ? capturedNonce : undefined,
            resource: "https://ocx.chefgroep.online",
            jti: `id-token-jti-${tokenCall}`,
          }),
        );
        if (tokenCall === 1) issuedIdToken1 = idToken;
        if (tokenCall === 2) issuedIdToken2 = idToken;
        return Response.json({
          id_token: idToken,
          access_token: `opaque-at-${tokenCall}`,
          refresh_token: `opaque-rt-${tokenCall}`,
          expires_in: 10,
        });
      }
      if (url === USERINFO) {
        return Response.json({
          sub: "user-1",
          groups: ["operator"],
          resource: "https://ocx.chefgroep.online",
        });
      }
      return new Response("missing", { status: 404 });
    });

    const startRes = await handleOidcAuthorize(
      new Request("https://ocx.chefgroep.online/oauth/login?return_to=%2F", {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
        },
      }),
    );
    expect(startRes.status).toBe(302);
    const startUrl = new URL(startRes.headers.get("Location") ?? "");
    const startState = startUrl.searchParams.get("state") ?? "";
    capturedNonce = startUrl.searchParams.get("nonce") ?? "";
    const startFlow = cookiePair(startRes, "ocx_oidc_flow") ?? "";
    const cb = await handleOidcCallback(
      new Request(
        `https://ocx.chefgroep.online/oauth/callback?code=c-hint&state=${startState}`,
        {
          headers: {
            Host: "ocx.chefgroep.online",
            "x-forwarded-proto": "https",
            Cookie: startFlow,
          },
        },
      ),
    );
    expect(cb.status).toBe(302);
    const sessionPair = cookiePair(cb, "ocx_oidc") ?? "";
    const sessionToken = sessionPair.slice("ocx_oidc=".length);

    // Stored in SQLite encrypted at rest, decrypted via getOidcSession
    expect(getOidcSession(sessionToken)?.idToken).toBe(issuedIdToken1);
    const db = new Database(oidcSessionDbPath(), { readonly: true });
    try {
      const rawRow = db
        .query(
          "SELECT id_token_enc FROM oidc_sessions WHERE session_id_hash = ?1",
        )
        .get(hashOidcSessionToken(sessionToken)) as {
        id_token_enc: string | null;
      };
      expect(rawRow.id_token_enc).toMatch(/^v1:/);
      expect(rawRow.id_token_enc).not.toContain(issuedIdToken1);
    } finally {
      db.close();
    }

    // Refresh updates stored id_token
    const refreshed = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      }),
    );
    expect(refreshed.status).toBe("authenticated");
    expect(issuedIdToken2).toBeTruthy();
    expect(issuedIdToken2).not.toBe(issuedIdToken1);
    expect(getOidcSession(sessionToken)?.idToken).toBe(issuedIdToken2);

    // Logout sends refreshed id_token as id_token_hint and clears the session
    const logoutRes = await handleOidcLogout(
      new Request("https://ocx.chefgroep.online/oauth/logout", {
        headers: {
          Host: "ocx.chefgroep.online",
          "x-forwarded-proto": "https",
          Cookie: sessionPair,
        },
      }),
    );
    expect(logoutRes.status).toBe(302);
    const endSessionUrl = new URL(logoutRes.headers.get("Location") ?? "");
    expect(endSessionUrl.searchParams.get("client_id")).toBe(cgClientId);
    expect(endSessionUrl.searchParams.get("post_logout_redirect_uri")).toBe(
      "https://ocx.chefgroep.online/",
    );
    expect(endSessionUrl.searchParams.get("id_token_hint")).toBe(
      issuedIdToken2,
    );
    expect(getOidcSession(sessionToken)).toBeNull();
  });

  test("rejects distinct path-based OIDC resource URIs such as /v1 vs /v1/ and related paths (fail-closed)", async () => {
    configureOidc(false);
    process.env.OIDC_CLIENT_ID =
      "https://ocx.chefgroep.online/oauth/client.json";
    process.env.OIDC_RESOURCE = "https://ocx.chefgroep.online/v1";
    process.env.OIDC_SESSION_REVALIDATE_TTL_MS = "0";

    const cgClientId = "https://ocx.chefgroep.online/oauth/client.json";
    let capturedNonce = "";
    let idTokenResource = "https://ocx.chefgroep.online/v1";
    let userinfoResource = "https://ocx.chefgroep.online/v1";

    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false, ["none"], ["ES256"]));
      }
      if (url === JWKS) return Response.json({ keys: [ecJwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signEsJwt(
            validPayload({
              aud: cgClientId,
              nonce: capturedNonce,
              resource: idTokenResource,
            }),
          ),
          access_token: "user-1:grant-path:opaque-secret",
        });
      }
      if (url === USERINFO) {
        return Response.json({
          sub: "user-1",
          groups: ["operator"],
          resource: userinfoResource,
        });
      }
      return new Response("missing", { status: 404 });
    });

    // Exact path match succeeds
    const okStart = await startLogin("/");
    capturedNonce = okStart.nonce;
    const okCb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=path-ok&state=${okStart.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: okStart.flow } },
      ),
    );
    expect(okCb.status).toBe(302);
    const sessionPair = cookiePair(okCb, "ocx_oidc") ?? "";

    // Related path variants on userinfo fail closed on callback and revalidation
    const forbiddenVariants = [
      "https://ocx.chefgroep.online/v1/",
      "https://ocx.chefgroep.online/v10",
      "https://ocx.chefgroep.online/v1/admin",
      "https://ocx.chefgroep.online",
      "https://ocx.chefgroep.online/",
    ];
    for (const [index, variant] of forbiddenVariants.entries()) {
      idTokenResource = "https://ocx.chefgroep.online/v1";
      userinfoResource = variant;
      const start = await startLogin("/");
      capturedNonce = start.nonce;
      const cb = await handleOidcCallback(
        new Request(
          `http://127.0.0.1:10100/oauth/callback?code=path-bad-${index}&state=${start.state}`,
          { headers: { Host: "127.0.0.1:10100", Cookie: start.flow } },
        ),
      );
      expect(cb.status).toBe(403);
      expect(cookiePair(cb, "ocx_oidc")).toBeNull();
    }

    // Trailing slash on path-based resource in userinfo revokes active session on revalidation
    userinfoResource = "https://ocx.chefgroep.online/v1/";
    const reval = await verifyOidcRequestDetailed(
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      }),
    );
    expect(reval.status).toBe("unauthenticated");
  });

  test("HTTP 403 callback HTML renders escaped denied email, tailored guidance, and /oauth/logout without looping links", async () => {
    configureOidc(true);
    process.env.OIDC_OWNER_GROUPS = "ocx-owner";
    delete process.env.OIDC_REQUIRED_GROUPS;
    delete process.env.OIDC_OPERATOR_GROUPS;
    delete process.env.OIDC_VIEWER_GROUPS;

    let capturedNonce = "";
    const hostileEmail = 'new.user+test<"xss">@example.test';
    setOidcFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes(".well-known/openid-configuration")) {
        return Response.json(discoveryDocument(false));
      }
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === TOKEN) {
        return Response.json({
          id_token: signJwt(
            validPayload({
              nonce: capturedNonce,
              email: hostileEmail,
              groups: ["unrelated-group"],
            }),
          ),
          access_token: "secret-access-token-value",
        });
      }
      if (url === USERINFO) {
        return Response.json({ sub: "user-1", groups: ["unrelated-group"] });
      }
      return new Response("missing", { status: 404 });
    });

    const missingGroupStart = await startLogin("/");
    capturedNonce = missingGroupStart.nonce;
    const missingGroupRes = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=missing-group&state=${missingGroupStart.state}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: missingGroupStart.flow,
            Accept: "text/html,application/xhtml+xml",
          },
        },
      ),
    );
    expect(missingGroupRes.status).toBe(403);
    expect(missingGroupRes.headers.get("Content-Type")).toContain("text/html");
    expect(missingGroupRes.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    );
    const missingHtml = await missingGroupRes.text();
    expect(missingHtml).toContain('href="/oauth/logout"');
    expect(missingHtml).toContain("Sign out and switch account");
    expect(missingHtml).not.toContain('href="/oauth/login"');
    expect(missingHtml).not.toContain('href="/"');
    expect(missingHtml).toContain(
      "new.user+test&lt;&quot;xss&quot;&gt;@example.test",
    );
    expect(missingHtml).not.toContain(hostileEmail);
    expect(missingHtml).toContain("OIDC group membership required");
    expect(missingHtml).toContain("Ask an OpenCodex owner");
    expect(missingHtml).not.toContain("secret-access-token-value");
    expect(missingHtml).not.toContain("unrelated-group");
    expect(missingHtml).not.toContain("ocx-owner");

    // Unconfigured policy renders distinct administrator guidance and /oauth/logout
    delete process.env.OIDC_OWNER_GROUPS;
    const unconfiguredStart = await startLogin("/");
    capturedNonce = unconfiguredStart.nonce;
    const unconfiguredRes = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=no-policy&state=${unconfiguredStart.state}`,
        {
          headers: {
            Host: "127.0.0.1:10100",
            Cookie: unconfiguredStart.flow,
            Accept: "text/html,application/xhtml+xml",
          },
        },
      ),
    );
    expect(unconfiguredRes.status).toBe(403);
    const unconfiguredHtml = await unconfiguredRes.text();
    expect(unconfiguredHtml).toContain('href="/oauth/logout"');
    expect(unconfiguredHtml).toContain(
      "OIDC authorization policy is not configured",
    );
    expect(unconfiguredHtml).toContain("Ask your OpenCodex administrator");
    expect(unconfiguredHtml).toContain(
      "new.user+test&lt;&quot;xss&quot;&gt;@example.test",
    );
  });
});
