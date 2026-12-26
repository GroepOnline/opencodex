import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../src/config";
import { handleAccessCommand } from "../src/cli/access";
import { secretEquals } from "../src/server/api-key-admission";
import { startServer } from "../src/server/index";
import { drainAndShutdown } from "../src/server/lifecycle";
import { resetBudgetTracker } from "../src/usage/budgets";
import {
  appendUsageEntry,
  flushUsageLog,
  resetUsageReadCacheForTests,
} from "../src/usage/log";
import type { OcxConfig } from "../src/types";

const ADMIN_TOKEN = "admin-virtual-key-test-secret";

function baseConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "openai",
    websockets: true,
    providers: {
      openai: {
        adapter: "openai-chat",
        baseUrl: "https://example.test/v1",
        apiKey: "sk-test-dummy",
        models: ["gpt-4o", "gpt-4o-mini"],
      },
      anthropic: {
        adapter: "anthropic",
        baseUrl: "https://example.test/v1",
        apiKey: "sk-ant-dummy",
        models: ["claude-haiku-4-5", "claude-sonnet-4-5"],
      },
    },
    apiKeys: [],
    ...overrides,
  };
}

describe("virtual key policies", () => {
  let home: string;
  let prevHome: string | undefined;
  let prevAdmin: string | undefined;
  let prevData: string | undefined;
  let server: ReturnType<typeof startServer> | undefined;

  beforeEach(() => {
    prevHome = process.env.OPENCODEX_HOME;
    prevAdmin = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    prevData = process.env.OPENCODEX_API_AUTH_TOKEN;
    home = mkdtempSync(join(tmpdir(), "ocx-vkey-"));
    process.env.OPENCODEX_HOME = home;
    process.env.OPENCODEX_ADMIN_AUTH_TOKEN = ADMIN_TOKEN;
    delete process.env.OPENCODEX_API_AUTH_TOKEN;
    resetBudgetTracker();
    resetUsageReadCacheForTests();
  });

  afterEach(async () => {
    if (server) {
      await drainAndShutdown(server, 500);
      server = undefined;
    }
    resetBudgetTracker();
    resetUsageReadCacheForTests();
    if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = prevHome;
    if (prevAdmin === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = prevAdmin;
    if (prevData === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
    else process.env.OPENCODEX_API_AUTH_TOKEN = prevData;
    rmSync(home, { recursive: true, force: true });
  });

  const adminHeaders = () => ({
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    "Content-Type": "application/json",
  });

  it("creates, lists, validates, and patches virtual keys without leaking secrets", async () => {
    saveConfig(baseConfig());
    server = startServer(0);
    const base = `http://127.0.0.1:${server.port}`;

    // Validation rejections on POST
    for (const badBody of [
      { name: "bad-budget", budgetUsd: 0 },
      { name: "neg-budget", budgetUsd: -5 },
      { name: "bad-rpm", rpmLimit: 0 },
      { name: "float-rpm", rpmLimit: 2.5 },
      { name: "bad-expiry", expiresAt: "not-a-date" },
      { name: "empty-model", allowedModels: ["gpt-4o", "   "] },
      { name: "empty-list", allowedModels: [] },
    ]) {
      const res = await fetch(`${base}/api/keys`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify(badBody),
      });
      expect(res.status).toBe(400);
    }

    // Valid POST with full policy
    const futureIso = "2028-06-01T00:00:00.000Z";
    const createRes = await fetch(`${base}/api/keys`, {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({
        name: "staging-app",
        allowedModels: ["openai/gpt-4o-mini"],
        expiresAt: futureIso,
        budgetUsd: 12.5,
        rpmLimit: 30,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as Record<string, unknown>;
    expect(typeof created.id).toBe("string");
    expect(typeof created.key).toBe("string");
    expect(created.allowedModels).toEqual(["openai/gpt-4o-mini"]);
    expect(created.expiresAt).toBe(futureIso);
    expect(created.budgetUsd).toBe(12.5);
    expect(created.rpmLimit).toBe(30);
    expect(created.spentUsd).toBe(0);

    // GET /api/keys exposes policy + spentUsd, never plaintext secret
    const listRes = await fetch(`${base}/api/keys`, {
      headers: adminHeaders(),
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      keys: Record<string, unknown>[];
    };
    expect(listed.keys).toHaveLength(1);
    expect(listed.keys[0]?.key).toBeUndefined();
    expect(listed.keys[0]?.allowedModels).toEqual(["openai/gpt-4o-mini"]);
    expect(listed.keys[0]?.budgetUsd).toBe(12.5);
    expect(listed.keys[0]?.rpmLimit).toBe(30);
    expect(listed.keys[0]?.spentUsd).toBe(0);

    // PATCH /api/keys/:id updates policy in place without rotating secret or returning secret
    const patchRes = await fetch(`${base}/api/keys/${created.id}`, {
      method: "PATCH",
      headers: adminHeaders(),
      body: JSON.stringify({
        allowedModels: ["openai/gpt-4o-mini", "anthropic/claude-haiku-4-5"],
        budgetUsd: 25,
        rpmLimit: null,
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as Record<string, unknown>;
    expect(patched.key).toBeUndefined();
    expect(patched.allowedModels).toEqual([
      "openai/gpt-4o-mini",
      "anthropic/claude-haiku-4-5",
    ]);
    expect(patched.budgetUsd).toBe(25);
    expect(patched.rpmLimit).toBeUndefined();

    // Unknown id returns 404
    const missingRes = await fetch(`${base}/api/keys/does-not-exist`, {
      method: "PATCH",
      headers: adminHeaders(),
      body: JSON.stringify({ budgetUsd: 10 }),
    });
    expect(missingRes.status).toBe(404);
  });

  it("rejects expired keys with HTTP 401 api_key_expired across all data-plane routes and WS", async () => {
    const expiredSecret = "ocx_data_expired_key_1234567890abcdef1234";
    saveConfig(
      baseConfig({
        apiKeys: [
          {
            id: "expired-1",
            name: "Expired",
            key: expiredSecret,
            createdAt: "2025-01-01T00:00:00.000Z",
            expiresAt: "2025-01-02T00:00:00.000Z",
          },
        ],
      }),
    );
    server = startServer(0);
    const base = `http://127.0.0.1:${server.port}`;

    // /v1/models
    const modelsRes = await fetch(`${base}/v1/models`, {
      headers: { "x-opencodex-api-key": expiredSecret },
    });
    expect(modelsRes.status).toBe(401);
    const modelsBody = (await modelsRes.json()) as { error: { code: string } };
    expect(modelsBody.error.code).toBe("api_key_expired");

    // /v1/responses
    const respRes = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${expiredSecret}`,
      },
      body: JSON.stringify({ model: "openai/gpt-4o-mini", input: "hi" }),
    });
    expect(respRes.status).toBe(401);
    expect(
      ((await respRes.json()) as { error: { code: string } }).error.code,
    ).toBe("api_key_expired");

    // /v1/chat/completions
    const chatRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${expiredSecret}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(chatRes.status).toBe(401);
    expect(
      ((await chatRes.json()) as { error: { code: string } }).error.code,
    ).toBe("api_key_expired");

    // /v1/messages (Anthropic envelope)
    const msgRes = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": expiredSecret,
      },
      body: JSON.stringify({
        model: "anthropic/claude-haiku-4-5",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(msgRes.status).toBe(401);
    const msgBody = (await msgRes.json()) as {
      type: string;
      error: { code: string };
    };
    expect(msgBody.type).toBe("error");
    expect(msgBody.error.code).toBe("api_key_expired");

    // WebSocket upgrade on /v1/responses
    const wsRes = await fetch(`${base}/v1/responses`, {
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "x-opencodex-api-key": expiredSecret,
      },
    });
    expect(wsRes.status).toBe(401);
    expect(
      ((await wsRes.json()) as { error: { code: string } }).error.code,
    ).toBe("api_key_expired");
  });

  it("enforces allowedModels on inference routes (403) and filters GET /v1/models", async () => {
    const scopedSecret = "ocx_data_scoped_key_1234567890abcdef12345";
    const legacySecret = "ocx_data_legacy_key_1234567890abcdef12345";
    saveConfig(
      baseConfig({
        apiKeys: [
          {
            id: "scoped-1",
            name: "Scoped",
            key: scopedSecret,
            createdAt: "2026-01-01T00:00:00.000Z",
            allowedModels: [
              "gpt-5.3-codex-spark",
              "anthropic/claude-haiku-4-5",
            ],
          },
          {
            id: "legacy-1",
            name: "Legacy unscoped",
            key: legacySecret,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    server = startServer(0);
    const base = `http://127.0.0.1:${server.port}`;

    // GET /v1/models filtered for scoped key
    const scopedModelsRes = await fetch(`${base}/v1/models`, {
      headers: { "x-opencodex-api-key": scopedSecret },
    });
    expect(scopedModelsRes.status).toBe(200);
    const scopedModels = (await scopedModelsRes.json()) as {
      data: { id: string }[];
    };
    expect(scopedModels.data.map((m) => m.id)).toEqual([
      "gpt-5.3-codex-spark",
      "anthropic/claude-haiku-4-5",
    ]);

    // Legacy key sees full catalog (>1 model)
    const legacyModelsRes = await fetch(`${base}/v1/models`, {
      headers: { "x-opencodex-api-key": legacySecret },
    });
    expect(legacyModelsRes.status).toBe(200);
    const legacyModels = (await legacyModelsRes.json()) as {
      data: { id: string }[];
    };
    expect(legacyModels.data.length).toBeGreaterThan(1);

    // Disallowed model on /v1/responses -> 403 model_not_allowed
    const respDeny = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-opencodex-api-key": scopedSecret,
      },
      body: JSON.stringify({ model: "openai/gpt-4o", input: "hello" }),
    });
    expect(respDeny.status).toBe(403);
    expect(
      ((await respDeny.json()) as { error: { code: string } }).error.code,
    ).toBe("model_not_allowed");

    // Disallowed model on /v1/chat/completions -> 403 model_not_allowed
    const chatDeny = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${scopedSecret}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4o",
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(chatDeny.status).toBe(403);
    expect(
      ((await chatDeny.json()) as { error: { code: string } }).error.code,
    ).toBe("model_not_allowed");

    // Disallowed model on /v1/messages -> 403 model_not_allowed (Anthropic envelope)
    const msgDeny = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": scopedSecret,
      },
      body: JSON.stringify({
        model: "anthropic/claude-sonnet-4-5",
        max_tokens: 16,
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(msgDeny.status).toBe(403);
    const msgDenyBody = (await msgDeny.json()) as {
      type: string;
      error: { code: string };
    };
    expect(msgDenyBody.type).toBe("error");
    expect(msgDenyBody.error.code).toBe("model_not_allowed");
  });

  it("enforces per-key rpmLimit with HTTP 429 and Retry-After header", async () => {
    const rpmSecret = "ocx_data_rpm_key_1234567890abcdef12345678";
    saveConfig(
      baseConfig({
        apiKeys: [
          {
            id: "rpm-1",
            name: "Tight RPM",
            key: rpmSecret,
            createdAt: "2026-01-01T00:00:00.000Z",
            rpmLimit: 2,
          },
        ],
      }),
    );
    server = startServer(0);
    const base = `http://127.0.0.1:${server.port}`;

    const r1 = await fetch(`${base}/v1/models`, {
      headers: { "x-opencodex-api-key": rpmSecret },
    });
    const r2 = await fetch(`${base}/v1/models`, {
      headers: { "x-opencodex-api-key": rpmSecret },
    });
    const r3 = await fetch(`${base}/v1/models`, {
      headers: { "x-opencodex-api-key": rpmSecret },
    });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(Number(r3.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  });

  it("rehydrates per-key spend from usage.jsonl and blocks over-budget keys with 429", async () => {
    const budgetSecret = "ocx_data_budget_key_1234567890abcdef12345";
    const keyId = "budget-key-1";

    // Seed durable usage.jsonl BEFORE starting server (simulating proxy restart).
    // openai:gpt-4o = 0.0023 EUR/1k in (~$0.0025), 0.0092 EUR/1k out (~$0.01).
    // 100k input + 100k output => $0.25 + $1.00 = $1.25 USD.
    appendUsageEntry({
      requestId: "req-prev-1",
      timestamp: Date.now() - 10 * 24 * 60 * 60 * 1000, // 10 days ago (older than 1 week)
      provider: "openai",
      model: "gpt-4o",
      apiKeyId: keyId,
      status: 200,
      durationMs: 100,
      usageStatus: "reported",
      usage: { inputTokens: 100_000, outputTokens: 100_000 },
      totalTokens: 200_000,
    });
    flushUsageLog();
    resetBudgetTracker();

    saveConfig(
      baseConfig({
        apiKeys: [
          {
            id: keyId,
            name: "Capped key",
            key: budgetSecret,
            createdAt: "2026-01-01T00:00:00.000Z",
            budgetUsd: 1.0,
          },
        ],
      }),
    );
    server = startServer(0);
    const base = `http://127.0.0.1:${server.port}`;

    // GET /api/keys reports rehydrated spend > $1.00
    const listRes = await fetch(`${base}/api/keys`, {
      headers: adminHeaders(),
    });
    const listed = (await listRes.json()) as {
      keys: { id: string; spentUsd: number; budgetUsd: number }[];
    };
    expect(listed.keys[0]?.spentUsd).toBeGreaterThan(1.0);

    // OpenAI /v1/responses blocked with 429 budget_exceeded
    const respBlock = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-opencodex-api-key": budgetSecret,
      },
      body: JSON.stringify({ model: "openai/gpt-4o", input: "hi" }),
    });
    expect(respBlock.status).toBe(429);
    const respBody = (await respBlock.json()) as {
      error: { code: string; budget_type: string };
    };
    expect(respBody.error.code).toBe("budget_exceeded");
    expect(respBody.error.budget_type).toBe("api-key-budget");

    // Anthropic /v1/messages blocked with 429 Anthropic error envelope
    const msgBlock = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": budgetSecret,
      },
      body: JSON.stringify({
        model: "anthropic/claude-haiku-4-5",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(msgBlock.status).toBe(429);
    const msgBody = (await msgBlock.json()) as {
      type: string;
      error: { code: string; budget_type: string };
    };
    expect(msgBody.type).toBe("error");
    expect(msgBody.error.code).toBe("budget_exceeded");
    expect(msgBody.error.budget_type).toBe("api-key-budget");
  });

  it("supports policy flags in ocx access key create and ocx access key update", async () => {
    saveConfig(baseConfig());
    server = startServer(0);
    const base = `http://127.0.0.1:${server.port}`;

    const createCode = await handleAccessCommand(
      [
        "key",
        "create",
        "staging",
        "--models",
        "openai/gpt-4o-mini,anthropic/claude-haiku-4-5",
        "--budget-usd",
        "15",
        "--rpm-limit",
        "20",
        "--expires-at",
        "2028-01-01T00:00:00Z",
        "--json",
      ],
      { baseUrl: base },
    );
    expect(createCode).toBe(0);

    const listAfterCreate = (await (
      await fetch(`${base}/api/keys`, { headers: adminHeaders() })
    ).json()) as { keys: Record<string, unknown>[] };
    expect(listAfterCreate.keys).toHaveLength(1);
    const createdKey = listAfterCreate.keys[0]!;
    expect(createdKey.name).toBe("staging");
    expect(createdKey.allowedModels).toEqual([
      "openai/gpt-4o-mini",
      "anthropic/claude-haiku-4-5",
    ]);
    expect(createdKey.budgetUsd).toBe(15);
    expect(createdKey.rpmLimit).toBe(20);
    expect(createdKey.expiresAt).toBe("2028-01-01T00:00:00.000Z");

    const updateCode = await handleAccessCommand(
      [
        "key",
        "update",
        String(createdKey.id),
        "--budget-usd",
        "50",
        "--rpm-limit",
        "none",
        "--json",
      ],
      { baseUrl: base },
    );
    expect(updateCode).toBe(0);

    const listAfterUpdate = (await (
      await fetch(`${base}/api/keys`, { headers: adminHeaders() })
    ).json()) as { keys: Record<string, unknown>[] };
    expect(listAfterUpdate.keys[0]?.budgetUsd).toBe(50);
    expect(listAfterUpdate.keys[0]?.rpmLimit).toBeUndefined();
  });

  it("compares secrets in constant time across matching, mismatched, different-length, and UTF-8 inputs", () => {
    expect(secretEquals("ocx_data_abcdef1234", "ocx_data_abcdef1234")).toBe(
      true,
    );
    expect(secretEquals("ocx_data_abcdef1234", "ocx_data_abcdef1235")).toBe(
      false,
    );
    expect(secretEquals("ocx_data_short", "ocx_data_longer_secret")).toBe(
      false,
    );
    expect(secretEquals("ocx_data_longer_secret", "ocx_data_short")).toBe(
      false,
    );
    expect(secretEquals("anything", undefined)).toBe(false);
    expect(secretEquals("", "")).toBe(false);
    expect(secretEquals("key-🔑-αβγ", "key-🔑-αβγ")).toBe(true);
    expect(secretEquals("key-🔑-αβγ", "key-🔑-αβδ")).toBe(false);
  });
});
