import { afterEach, describe, expect, test } from "bun:test";
import {
  loadSessionIdentity,
  parseSessionIdentity,
} from "../src/session-identity";

describe("parseSessionIdentity", () => {
  test("accepts a verified email, source, and role", () => {
    expect(
      parseSessionIdentity({
        email: "Operator@Example.test",
        source: "oidc",
        role: "operator",
      }),
    ).toEqual({
      email: "operator@example.test",
      source: "oidc",
      role: "operator",
    });
    expect(
      parseSessionIdentity({
        email: "viewer@example.test",
        source: "oidc",
        role: "viewer",
      }),
    ).toEqual({
      email: "viewer@example.test",
      source: "oidc",
      role: "viewer",
    });
    expect(
      parseSessionIdentity({
        email: "owner@example.test",
        source: "oidc",
        role: "owner",
      }),
    ).toEqual({
      email: "owner@example.test",
      source: "oidc",
      role: "owner",
    });
  });

  test("rejects missing, oversized, or invalid role/source payloads", () => {
    expect(parseSessionIdentity(null)).toEqual({
      email: null,
      source: "unknown",
      role: null,
    });
    expect(
      parseSessionIdentity({ email: "not-an-email", source: "cf-access" }),
    ).toEqual({
      email: null,
      source: "cf-access",
      role: null,
    });
    expect(
      parseSessionIdentity({ email: `${"a".repeat(251)}@x.y`, source: "oidc" }),
    ).toEqual({
      email: null,
      source: "oidc",
      role: null,
    });
    expect(
      parseSessionIdentity({
        email: "operator@example.test",
        token: "secret",
        source: "jwt",
        role: "superadmin",
      }),
    ).toEqual({
      email: "operator@example.test",
      source: "unknown",
      role: null,
    });
  });
});

describe("loadSessionIdentity", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("prefers management whoami over Cloudflare get-identity and preserves role", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/api/whoami")) {
        return new Response(
          JSON.stringify({
            email: "operator@example.test",
            source: "oidc",
            role: "operator",
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    await expect(loadSessionIdentity()).resolves.toEqual({
      email: "operator@example.test",
      source: "oidc",
      role: "operator",
    });
    expect(calls).toEqual(["/api/whoami"]);
  });

  test("falls back to Cloudflare get-identity email only", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/whoami")) {
        return new Response(
          JSON.stringify({ email: null, source: "none", role: null }),
          {
            status: 200,
          },
        );
      }
      if (url.includes("/cdn-cgi/access/get-identity")) {
        return new Response(
          JSON.stringify({
            email: "operator@example.test",
            idp: { name: "authentik" },
            groups: [],
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    await expect(loadSessionIdentity()).resolves.toEqual({
      email: "operator@example.test",
      source: "cf-access",
      role: null,
    });
  });

  test("never combines a management role with an unrelated Cloudflare fallback email", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/api/whoami")) {
        return Response.json({ email: null, source: "none", role: "owner" });
      }
      if (url.includes("/cdn-cgi/access/get-identity")) {
        return Response.json({ email: "other-user@example.test" });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    await expect(loadSessionIdentity()).resolves.toEqual({
      email: null,
      source: "none",
      role: "owner",
    });
    expect(calls).toEqual(["/api/whoami"]);
  });

  test("an unavailable whoami response stays unknown instead of loopback-unrestricted", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/whoami"))
        return new Response(null, { status: 500 });
      if (url.includes("/cdn-cgi/access/get-identity")) {
        return new Response(null, { status: 404 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    await expect(loadSessionIdentity()).resolves.toEqual({
      email: null,
      source: "unknown",
      role: null,
    });
  });
});
