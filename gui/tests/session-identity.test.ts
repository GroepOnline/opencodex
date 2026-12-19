import { afterEach, describe, expect, test } from "bun:test";
import {
  loadSessionIdentity,
  parseSessionIdentity,
  roleSatisfies,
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
        email: "Owner@Example.test",
        source: "oidc",
        role: "owner",
      }),
    ).toEqual({
      email: "owner@example.test",
      source: "oidc",
      role: "owner",
    });

    expect(
      parseSessionIdentity({
        email: "Viewer@Example.test",
        source: "oidc",
        role: "viewer",
      }),
    ).toEqual({
      email: "viewer@example.test",
      source: "oidc",
      role: "viewer",
    });
  });

  test("normalizes missing or invalid role values to null", () => {
    expect(
      parseSessionIdentity({ email: "Operator@Example.test", source: "oidc" }),
    ).toEqual({
      email: "operator@example.test",
      source: "oidc",
      role: null,
    });
    expect(
      parseSessionIdentity({
        email: "Operator@Example.test",
        source: "oidc",
        role: "superadmin",
      }),
    ).toEqual({
      email: "operator@example.test",
      source: "oidc",
      role: null,
    });
  });

  test("rejects missing, oversized, or token-shaped payloads", () => {
    expect(parseSessionIdentity(null)).toEqual({
      email: null,
      source: "none",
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
      }),
    ).toEqual({
      email: "operator@example.test",
      source: "none",
      role: null,
    });
  });
});

describe("roleSatisfies", () => {
  test("allows all tiers when role is null (local/non-OIDC mode)", () => {
    expect(roleSatisfies(null, "viewer")).toBe(true);
    expect(roleSatisfies(null, "operator")).toBe(true);
    expect(roleSatisfies(null, "owner")).toBe(true);
  });

  test("enforces viewer < operator < owner hierarchy", () => {
    expect(roleSatisfies("viewer", "viewer")).toBe(true);
    expect(roleSatisfies("viewer", "operator")).toBe(false);
    expect(roleSatisfies("viewer", "owner")).toBe(false);

    expect(roleSatisfies("operator", "viewer")).toBe(true);
    expect(roleSatisfies("operator", "operator")).toBe(true);
    expect(roleSatisfies("operator", "owner")).toBe(false);

    expect(roleSatisfies("owner", "viewer")).toBe(true);
    expect(roleSatisfies("owner", "operator")).toBe(true);
    expect(roleSatisfies("owner", "owner")).toBe(true);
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

  test("falls back to Cloudflare get-identity email only with null role", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/whoami")) {
        return new Response(JSON.stringify({ email: null, source: "none" }), {
          status: 200,
        });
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
});
