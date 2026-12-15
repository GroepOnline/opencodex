import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createSign, generateKeyPairSync } from "node:crypto";
import {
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
import {
  handleOidcAuthorize,
  handleOidcCallback,
  handleOidcClientMetadata,
  handleOidcLogout,
  isOidcTrustedHost,
  oidcCodeFlowConfigured,
  oidcConfigured,
  resetOidcMemoryCachesForTests,
  resetOidcStateForTests,
  safeOidcReturnTo,
  setOidcFetchForTests,
  setOidcNowForTests,
  verifyOidcIdToken,
  verifyOidcRequest,
} from "../src/server/oidc-auth";
import {
  getOidcSession,
  oidcSessionDbPath,
  oidcSessionKeyPath,
} from "../src/server/oidc-session-store";
import {
  initializeManagementAuthState,
  issueGuiSession,
  requireManagementAuth,
} from "../src/server/management-auth";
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
  "OIDC_REQUIRED_GROUPS",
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
    ...overrides,
  };
}

function discoveryDocument(
  includeIntrospection = false,
  tokenAuthMethods: string[] = ["client_secret_basic"],
  signingAlgs: string[] = ["RS256"],
) {
  return {
    issuer: ISSUER,
    authorization_endpoint: AUTHORIZE,
    token_endpoint: TOKEN,
    jwks_uri: JWKS,
    end_session_endpoint: END_SESSION,
    token_endpoint_auth_methods_supported: tokenAuthMethods,
    id_token_signing_alg_values_supported: signingAlgs,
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
      return Response.json({
        id_token:
          options?.idToken ?? signJwt(validPayload({ nonce: "will-replace" })),
        ...(options?.accessToken ? { access_token: options.accessToken } : {}),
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
          access_token: "public-access",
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
    expect(identity).toEqual({ email: "operator@example.test", sub: "user-1" });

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
    const baseNow = Date.now();
    setOidcNowForTests(() => baseNow);
    expect(
      await verifyOidcRequest(
        new Request("http://127.0.0.1:10100/", {
          headers: { Host: "127.0.0.1:10100", Cookie: secondPair },
        }),
      ),
    ).toEqual({ email: "operator@example.test", sub: "user-1" });
    introspectActive = false;
    setOidcNowForTests(() => baseNow + 61_000);
    expect(
      await verifyOidcRequest(
        new Request("http://127.0.0.1:10100/", {
          headers: { Host: "127.0.0.1:10100", Cookie: secondPair },
        }),
      ),
    ).toBeNull();
    setOidcNowForTests(null);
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
          });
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
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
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
          access_token: "cg-access-token",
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
    const baseNow = Date.now();
    setOidcNowForTests(() => baseNow);
    const authedReq = new Request("http://127.0.0.1:10100/api/usage", {
      headers: { Host: "127.0.0.1:10100", Cookie: sessionPair ?? "" },
    });
    const identity = await verifyOidcRequest(authedReq);
    expect(identity?.email).toBe("operator@example.test");
    expect(identity?.groups).toEqual(["operator"]);

    // 5. Removing group in userinfo fails closed once the revalidation cache TTL expires
    userinfoGroups = ["viewer"];
    setOidcNowForTests(() => baseNow + 61_000);
    await expect(verifyOidcRequest(authedReq)).resolves.toBeNull();
    setOidcNowForTests(null);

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

  test("handleOidcCallback fails closed with 503 when discovery is unavailable and clears flow cookie on userinfo failure", async () => {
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

    // 2. userinfo_endpoint failure during callback clears ocx_oidc_flow cookie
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
    expect(userinfoErr.status).toBe(502);
    expect(cookieLine(userinfoErr, "ocx_oidc_flow")).toContain("Max-Age=0");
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
    const baseNow = Date.now();
    setOidcNowForTests(() => baseNow);
    expect(
      await verifyOidcRequest(
        new Request("http://127.0.0.1:10100/", {
          headers: { Host: "127.0.0.1:10100", Cookie: pair1 },
        }),
      ),
    ).toEqual({ email: "operator@example.test", sub: "user-1" });

    failIntrospect = true;
    setOidcNowForTests(() => baseNow + 121_000);
    await expect(
      verifyOidcRequest(
        new Request("http://127.0.0.1:10100/", {
          headers: { Host: "127.0.0.1:10100", Cookie: pair1 },
        }),
      ),
    ).resolves.toBeNull();
    setOidcNowForTests(null);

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
        return Response.json(discoveryDocument(false));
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
    expect(deniedGroup?.status).toBe(401);
    expect(getOidcSession(tok2)).toBeNull();
  });

  test("revalidation cache skips redundant userinfo calls within 60s TTL and revalidates after expiry", async () => {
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
    process.env.OIDC_REQUIRED_GROUPS = "operator";

    let now = Date.now();
    setOidcNowForTests(() => now);
    let capturedNonce = "";
    let userinfoCalls = 0;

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
            iat: Math.floor(now / 1000),
            exp: Math.floor(now / 1000) + 300,
            sub: "user-cache-1",
            email: "operator@example.test",
            nonce: capturedNonce,
            groups: ["operator"],
          }),
          access_token: "access-cache-1",
          refresh_token: "refresh-cache-1",
          expires_in: 300,
        });
      }
      if (url === cgUserinfo) {
        userinfoCalls += 1;
        return Response.json({
          sub: "user-cache-1",
          email: "operator@example.test",
          groups: ["operator"],
        });
      }
      return new Response("missing", { status: 404 });
    });

    const started = await startLogin("/");
    capturedNonce = started.nonce;
    const cb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=cache-code&state=${started.state}&iss=${encodeURIComponent(cgIssuer)}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: started.flow } },
      ),
    );
    const sessionPair = cookiePair(cb, "ocx_oidc") ?? "";
    const req = () =>
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      });

    // First request populates cache
    expect(await verifyOidcRequest(req())).toEqual({
      email: "operator@example.test",
      sub: "user-cache-1",
      groups: ["operator"],
    });
    expect(userinfoCalls).toBe(1);

    // Repeated requests within 60s TTL do not hit userinfo
    now += 30_000;
    expect(await verifyOidcRequest(req())).toEqual({
      email: "operator@example.test",
      sub: "user-cache-1",
      groups: ["operator"],
    });
    now += 29_000;
    expect(await verifyOidcRequest(req())).toEqual({
      email: "operator@example.test",
      sub: "user-cache-1",
      groups: ["operator"],
    });
    expect(userinfoCalls).toBe(1);

    // After 60s TTL expires, userinfo is called again
    now += 2_000;
    expect(await verifyOidcRequest(req())).toEqual({
      email: "operator@example.test",
      sub: "user-cache-1",
      groups: ["operator"],
    });
    expect(userinfoCalls).toBe(2);

    // Memory cache reset clears revalidation cache and forces revalidation
    resetOidcMemoryCachesForTests();
    expect(await verifyOidcRequest(req())).toEqual({
      email: "operator@example.test",
      sub: "user-cache-1",
      groups: ["operator"],
    });
    expect(userinfoCalls).toBe(3);
  });

  test("transient userinfo 503 and timeout preserve SQLite session, honor 120s grace window, and recover after outage", async () => {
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
    process.env.OIDC_REQUIRED_GROUPS = "operator";

    let now = Date.now();
    setOidcNowForTests(() => now);
    let capturedNonce = "";
    let userinfoMode: "ok" | "503" | "timeout" = "ok";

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
            iat: Math.floor(now / 1000),
            exp: Math.floor(now / 1000) + 300,
            sub: "user-outage-1",
            email: "operator@example.test",
            nonce: capturedNonce,
            groups: ["operator"],
          }),
          access_token: "access-outage-1",
          refresh_token: "refresh-outage-1",
          expires_in: 300,
        });
      }
      if (url === cgUserinfo) {
        if (userinfoMode === "503") {
          return new Response("service unavailable", { status: 503 });
        }
        if (userinfoMode === "timeout") {
          throw new DOMException("The operation was aborted.", "AbortError");
        }
        return Response.json({
          sub: "user-outage-1",
          email: "operator@example.test",
          groups: ["operator"],
        });
      }
      return new Response("missing", { status: 404 });
    });

    const started = await startLogin("/");
    capturedNonce = started.nonce;
    const cb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=outage-code&state=${started.state}&iss=${encodeURIComponent(cgIssuer)}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: started.flow } },
      ),
    );
    const sessionPair = cookiePair(cb, "ocx_oidc") ?? "";
    const sessionToken = sessionPair.slice("ocx_oidc=".length);
    const req = () =>
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      });

    // t=0: Initial validation succeeds
    expect(await verifyOidcRequest(req())).toEqual({
      email: "operator@example.test",
      sub: "user-outage-1",
      groups: ["operator"],
    });

    // t=65s: Cache TTL expired; upstream returns 503 -> served via 120s grace window, SQLite row preserved
    now += 65_000;
    userinfoMode = "503";
    expect(await verifyOidcRequest(req())).toEqual({
      email: "operator@example.test",
      sub: "user-outage-1",
      groups: ["operator"],
    });
    expect(getOidcSession(sessionToken, now)).not.toBeNull();

    // t=100s: Upstream times out -> still within 120s grace window, SQLite row preserved
    now += 35_000;
    userinfoMode = "timeout";
    expect(await verifyOidcRequest(req())).toEqual({
      email: "operator@example.test",
      sub: "user-outage-1",
      groups: ["operator"],
    });
    expect(getOidcSession(sessionToken, now)).not.toBeNull();

    // t=125s: Grace window expired -> returns null, but SQLite session row is NOT deleted
    now += 25_000;
    expect(await verifyOidcRequest(req())).toBeNull();
    expect(getOidcSession(sessionToken, now)).not.toBeNull();

    // t=130s: IdP recovers -> persisted session works again without re-login
    now += 5_000;
    userinfoMode = "ok";
    expect(await verifyOidcRequest(req())).toEqual({
      email: "operator@example.test",
      sub: "user-outage-1",
      groups: ["operator"],
    });
  });

  test("cache and grace window never extend past accessTokenExpiresAt or session expiresAt", async () => {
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

    let now = Date.now();
    setOidcNowForTests(() => now);
    let capturedNonce = "";
    let userinfoMode: "ok" | "503" = "ok";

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
            iat: Math.floor(now / 1000),
            exp: Math.floor(now / 1000) + 120,
            sub: "user-bound-1",
            email: "operator@example.test",
            nonce: capturedNonce,
          }),
          access_token: "access-short-1",
          // No refresh token; access token expires in 20s, session expires in 120s
          expires_in: 20,
        });
      }
      if (url === cgUserinfo) {
        if (userinfoMode === "503") {
          return new Response("unavailable", { status: 503 });
        }
        return Response.json({
          sub: "user-bound-1",
          email: "operator@example.test",
        });
      }
      return new Response("missing", { status: 404 });
    });

    const started = await startLogin("/");
    capturedNonce = started.nonce;
    const cb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=bound-code&state=${started.state}&iss=${encodeURIComponent(cgIssuer)}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: started.flow } },
      ),
    );
    const sessionPair = cookiePair(cb, "ocx_oidc") ?? "";
    const sessionToken = sessionPair.slice("ocx_oidc=".length);
    const req = () =>
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      });

    expect(await verifyOidcRequest(req())).toEqual({
      email: "operator@example.test",
      sub: "user-bound-1",
    });

    // At t=25s, accessTokenExpiresAt (20s) has passed even though 60s cache and 120s grace have not.
    // With userinfo returning 503, neither cache nor grace window may authorize the expired access token.
    now += 25_000;
    userinfoMode = "503";
    expect(await verifyOidcRequest(req())).toBeNull();
    expect(getOidcSession(sessionToken, now)).not.toBeNull();

    // At t=125s, session.expiresAt (120s) has passed -> session is rejected and deleted.
    now += 100_000;
    userinfoMode = "ok";
    expect(await verifyOidcRequest(req())).toBeNull();
    expect(getOidcSession(sessionToken, now)).toBeNull();
  });

  test("transient refresh errors and post-refresh userinfo 503 preserve SQLite session and rotated tokens", async () => {
    configureOidc(true);
    process.env.OIDC_REQUIRED_GROUPS = "operator";
    const USERINFO = "https://auth.chefgroep.online/application/o/userinfo/";

    let now = Date.now();
    setOidcNowForTests(() => now);
    let capturedNonce = "";
    let refreshMode: "503" | "timeout" | "ok" = "503";
    let userinfoMode: "ok" | "503" = "ok";
    const seenRefreshTokens = new Set<string>();
    let replayed = false;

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
            id_token: signJwt({
              ...validPayload({
                nonce: capturedNonce,
                groups: ["operator"],
                iat: Math.floor(now / 1000),
                exp: Math.floor(now / 1000) + 300,
              }),
            }),
            access_token: "access-v1",
            refresh_token: "refresh-v1",
            expires_in: 1,
          });
        }
        if (params.get("grant_type") === "refresh_token") {
          if (refreshMode === "503") {
            return new Response("upstream 503", { status: 503 });
          }
          if (refreshMode === "timeout") {
            throw new DOMException("The operation was aborted.", "AbortError");
          }
          const presented = params.get("refresh_token") ?? "";
          if (seenRefreshTokens.has(presented)) {
            replayed = true;
            return new Response(JSON.stringify({ error: "invalid_grant" }), {
              status: 400,
            });
          }
          seenRefreshTokens.add(presented);
          return Response.json({
            id_token: signJwt({
              ...validPayload({
                groups: ["operator"],
                iat: Math.floor(now / 1000),
                exp: Math.floor(now / 1000) + 300,
              }),
            }),
            access_token: "access-v2",
            refresh_token: "refresh-v2",
            expires_in: 300,
          });
        }
      }
      if (url === USERINFO) {
        if (userinfoMode === "503") {
          return new Response("userinfo 503", { status: 503 });
        }
        return Response.json({
          sub: "user-1",
          email: "operator@example.test",
          groups: ["operator"],
        });
      }
      return new Response("missing", { status: 404 });
    });

    const started = await startLogin("/");
    capturedNonce = started.nonce;
    const cb = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=ref-outage&state=${started.state}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: started.flow } },
      ),
    );
    const sessionPair = cookiePair(cb, "ocx_oidc") ?? "";
    const sessionToken = sessionPair.slice("ocx_oidc=".length);
    const req = () =>
      new Request("https://ocx.chefgroep.online/api/providers", {
        headers: { Host: "ocx.chefgroep.online", Cookie: sessionPair },
      });

    // 1. Refresh returns HTTP 503 -> returns null, SQLite row preserved with refresh-v1
    refreshMode = "503";
    expect(await verifyOidcRequest(req())).toBeNull();
    expect(getOidcSession(sessionToken, now)?.refreshToken).toBe("refresh-v1");

    // 2. Refresh times out -> returns null, SQLite row still preserved with refresh-v1
    refreshMode = "timeout";
    expect(await verifyOidcRequest(req())).toBeNull();
    expect(getOidcSession(sessionToken, now)?.refreshToken).toBe("refresh-v1");

    // 3. Refresh succeeds and rotates tokens, but post-refresh userinfo returns 503 ->
    //    returns null, preserves rotated tokens in SQLite without deleting row
    refreshMode = "ok";
    userinfoMode = "503";
    expect(await verifyOidcRequest(req())).toBeNull();
    const afterRotate = getOidcSession(sessionToken, now);
    expect(afterRotate?.accessToken).toBe("access-v2");
    expect(afterRotate?.refreshToken).toBe("refresh-v2");

    // 4. Userinfo recovers -> next request uses rotated access-v2 without replaying refresh-v1
    userinfoMode = "ok";
    expect(await verifyOidcRequest(req())).toEqual({
      email: "operator@example.test",
      sub: "user-1",
      groups: ["operator"],
    });
    expect(replayed).toBe(false);
  });

  test("definitive userinfo 401 and removed groups immediately delete the SQLite session", async () => {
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
    process.env.OIDC_REQUIRED_GROUPS = "operator";

    let now = Date.now();
    setOidcNowForTests(() => now);
    let capturedNonce = "";
    let userinfoResponse: () => Response = () =>
      Response.json({
        sub: "user-def-1",
        email: "operator@example.test",
        groups: ["operator"],
      });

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
            iat: Math.floor(now / 1000),
            exp: Math.floor(now / 1000) + 300,
            sub: "user-def-1",
            email: "operator@example.test",
            nonce: capturedNonce,
            groups: ["operator"],
          }),
          access_token: "access-def-1",
          expires_in: 300,
        });
      }
      if (url === cgUserinfo) return userinfoResponse();
      return new Response("missing", { status: 404 });
    });

    // Case A: HTTP 401 on userinfo deletes SQLite session immediately (even if previously cached)
    const s1 = await startLogin("/");
    capturedNonce = s1.nonce;
    const cb1 = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=def-401&state=${s1.state}&iss=${encodeURIComponent(cgIssuer)}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: s1.flow } },
      ),
    );
    const pair1 = cookiePair(cb1, "ocx_oidc") ?? "";
    const tok1 = pair1.slice("ocx_oidc=".length);
    const req1 = () =>
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: pair1 },
      });

    expect(await verifyOidcRequest(req1())).not.toBeNull();
    now += 61_000;
    userinfoResponse = () =>
      new Response(JSON.stringify({ error: "invalid_token" }), { status: 401 });
    expect(await verifyOidcRequest(req1())).toBeNull();
    expect(getOidcSession(tok1, now)).toBeNull();

    // Case B: Removed required group deletes SQLite session immediately
    userinfoResponse = () =>
      Response.json({
        sub: "user-def-1",
        email: "operator@example.test",
        groups: ["operator"],
      });
    const s2 = await startLogin("/");
    capturedNonce = s2.nonce;
    const cb2 = await handleOidcCallback(
      new Request(
        `http://127.0.0.1:10100/oauth/callback?code=def-grp&state=${s2.state}&iss=${encodeURIComponent(cgIssuer)}`,
        { headers: { Host: "127.0.0.1:10100", Cookie: s2.flow } },
      ),
    );
    const pair2 = cookiePair(cb2, "ocx_oidc") ?? "";
    const tok2 = pair2.slice("ocx_oidc=".length);
    const req2 = () =>
      new Request("https://ocx.chefgroep.online/api/usage", {
        headers: { Host: "ocx.chefgroep.online", Cookie: pair2 },
      });

    expect(await verifyOidcRequest(req2())).not.toBeNull();
    now += 61_000;
    userinfoResponse = () =>
      Response.json({
        sub: "user-def-1",
        email: "operator@example.test",
        groups: ["viewer"],
      });
    expect(await verifyOidcRequest(req2())).toBeNull();
    expect(getOidcSession(tok2, now)).toBeNull();
  });
});
