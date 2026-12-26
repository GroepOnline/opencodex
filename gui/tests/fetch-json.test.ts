import { afterEach, expect, test } from "bun:test";
import {
  extractErrorMessage,
  InsufficientRoleError,
  isInsufficientRoleError,
  readInsufficientRoleError,
  readJsonIfOk,
  readJsonOrThrow,
  readResponseErrorMessage,
} from "../src/fetch-json";
import { setActiveLocale } from "../src/i18n/shared";
import { seedDicts } from "./helpers/locales";

await seedDicts();

afterEach(() => {
  setActiveLocale("en");
});

test("readJsonIfOk returns null for non-OK responses", async () => {
  const res = new Response("nope", { status: 500 });
  expect(await readJsonIfOk(res)).toBeNull();
});

test("readJsonIfOk returns null for malformed OK JSON (does not throw)", async () => {
  const res = new Response("{not-json", {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  expect(await readJsonIfOk(res)).toBeNull();
});

test("readJsonIfOk returns undefined for empty OK bodies", async () => {
  const res = new Response("", { status: 200 });
  expect(await readJsonIfOk(res)).toBeUndefined();
});

test("readJsonOrThrow surfaces server error messages", async () => {
  const res = Response.json({ error: "locked" }, { status: 503 });
  await expect(readJsonOrThrow(res, "fallback")).rejects.toThrow("locked");
});

test("readJsonOrThrow prefers error, then message, then fallback", async () => {
  await expect(
    readJsonOrThrow(
      Response.json({ message: "repair marker" }, { status: 500 }),
      "fallback",
    ),
  ).rejects.toThrow("repair marker");
  await expect(
    readJsonOrThrow(
      Response.json({ error: "err", message: "msg" }, { status: 500 }),
      "fallback",
    ),
  ).rejects.toThrow("err");
  await expect(
    readJsonOrThrow(
      Response.json({ detail: "other" }, { status: 500 }),
      "fallback",
    ),
  ).rejects.toThrow("fallback");
});

test("readJsonOrThrow accepts Response-like mocks that only implement json()", async () => {
  const mock = {
    ok: true,
    status: 200,
    json: async () => ({ hello: "world" }),
  } as unknown as Response;
  expect(await readJsonOrThrow<{ hello: string }>(mock)).toEqual({
    hello: "world",
  });
});

test("readJsonOrThrow decodes HTTP 403 insufficient_role into structured InsufficientRoleError", async () => {
  setActiveLocale("en");
  const res = Response.json(
    {
      error: "Insufficient management role",
      code: "insufficient_role",
      requiredRole: "owner",
      role: "operator",
    },
    { status: 403 },
  );

  let caught: unknown;
  try {
    await readJsonOrThrow(res, "generic fallback");
  } catch (err) {
    caught = err;
  }

  expect(isInsufficientRoleError(caught)).toBe(true);
  expect(caught).toBeInstanceOf(InsufficientRoleError);
  const roleErr = caught as InsufficientRoleError;
  expect(roleErr.code).toBe("insufficient_role");
  expect(roleErr.requiredRole).toBe("owner");
  expect(roleErr.role).toBe("operator");
  expect(roleErr.message).toContain("Owner");
  expect(roleErr.message).toContain("Operator");
});

test("readJsonOrThrow localizes HTTP 403 insufficient_role in Dutch", async () => {
  setActiveLocale("nl");
  const res = Response.json(
    {
      error: "Insufficient management role",
      code: "insufficient_role",
      requiredRole: "owner",
      role: "viewer",
    },
    { status: 403 },
  );

  let caught: unknown;
  try {
    await readJsonOrThrow(res, "generic fallback");
  } catch (err) {
    caught = err;
  }

  expect(isInsufficientRoleError(caught)).toBe(true);
  const roleErr = caught as InsufficientRoleError;
  expect(roleErr.message).toContain("Eigenaar");
  expect(roleErr.message).toContain("Kijker");
});

test("readInsufficientRoleError ignores non-403 and non-RBAC 403 responses", async () => {
  const nonRbac = Response.json({ error: "Forbidden origin" }, { status: 403 });
  expect(await readInsufficientRoleError(nonRbac)).toBeNull();

  const serverErr = Response.json(
    { code: "insufficient_role", requiredRole: "owner", role: "viewer" },
    { status: 500 },
  );
  expect(await readInsufficientRoleError(serverErr)).toBeNull();

  setActiveLocale("en");
  const rbac403 = Response.json(
    {
      error: "Insufficient management role",
      code: "insufficient_role",
      requiredRole: "operator",
      role: "viewer",
    },
    { status: 403 },
  );
  const msg = await readResponseErrorMessage(rbac403, "Save failed");
  expect(msg).toContain("Operator");
  expect(msg).toContain("Viewer");
});

test("readJsonOrThrow falls back to HTTP status and statusText when no body message exists", async () => {
  const res = new Response("forbidden", {
    status: 403,
    statusText: "Forbidden",
  });
  await expect(readJsonOrThrow(res)).rejects.toThrow("HTTP 403 Forbidden");
  const bare = new Response("", { status: 502 });
  await expect(readJsonOrThrow(bare)).rejects.toThrow("HTTP 502");
});

test("readJsonOrThrow redacts echoed credentials in server error bodies", async () => {
  const token = ["Bearer", "secretToken123"].join(" ");
  const res = Response.json(
    { error: `upstream rejected ${token}\n    at upstream:1:1` },
    { status: 401 },
  );
  await expect(readJsonOrThrow(res)).rejects.toThrow(
    "upstream rejected [redacted]",
  );
});

test("extractErrorMessage strips stack traces, redacts tokens, and applies fallback", () => {
  expect(
    extractErrorMessage(
      new Error("connect ECONNREFUSED\n    at fetch (internal:1:1)"),
    ),
  ).toBe("connect ECONNREFUSED");
  const bearerMsg = `auth failed with ${["Bearer", "abc123token"].join(" ")}`;
  expect(extractErrorMessage(new Error(bearerMsg))).toBe(
    "auth failed with [redacted]",
  );
  const keyMsg = `rejected key ${["ocx", "demo9999"].join("_")}`;
  expect(extractErrorMessage(new Error(keyMsg))).toBe(
    "rejected key [redacted]",
  );
  expect(extractErrorMessage(null, "fallback text")).toBe("fallback text");
});
