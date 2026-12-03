/**
 * Wiro AI is not a task/Run-only marketplace: it publishes a Direct LLM Gateway on
 * `https://llm.wiro.ai/v1` that speaks OpenAI Chat Completions, OpenAI Responses and
 * Anthropic Messages, with project Bearer auth and a keyless `GET /v1/models`
 * catalog. That is exactly the shape this registry describes, so it belongs here as a
 * normal key provider instead of a bespoke adapter.
 *
 * Facts pinned from wiro.ai/docs/completions-api (2026-11-30):
 *   - base `https://llm.wiro.ai/v1`; clients that append `/v1` themselves use the
 *     origin `https://llm.wiro.ai`;
 *   - `POST /v1/chat/completions` (JSON/SSE), `POST /v1/responses`, `POST /v1/messages`;
 *   - bearer credential is `KEY` (API Key Only) or `KEY:SECRET` (Signature project),
 *     also accepted as `x-api-key`;
 *   - model ids are lowercase `owner/model`, e.g. `openai/gpt-5-6-sol`, `claude/sonnet-5`;
 *   - `GET /v1/models` needs no key and lists `max_input_tokens` per model.
 */
import { describe, expect, test } from "bun:test";
import {
  PROVIDER_REGISTRY,
  providerMatchesRegistryTransport,
} from "../src/providers/registry";
import { resolveProviderModelDiscoveryUrl } from "../src/providers/model-discovery";
import { KEY_LOGIN_PROVIDERS } from "../src/oauth/key-providers";

const wiro = PROVIDER_REGISTRY.find((entry) => entry.id === "wiro");

describe("wiro provider entry", () => {
  test("is registered as a key provider on the Direct LLM gateway", () => {
    expect(wiro).toBeDefined();
    expect(wiro?.label).toBe("Wiro AI");
    expect(wiro?.baseUrl).toBe("https://llm.wiro.ai/v1");
    expect(wiro?.adapter).toBe("openai-chat");
    expect(wiro?.authKind).toBe("key");
  });

  test("is offered in key login so `ocx init` can pick it", () => {
    expect(Object.keys(KEY_LOGIN_PROVIDERS)).toContain("wiro");
  });

  test("discovers the keyless owner/model catalog", () => {
    expect(wiro?.liveModels).toBe(true);
    const discovery = wiro?.modelDiscovery;
    expect(discovery).toBeDefined();
    // Relative to the /v1 base, so the account-shaped base stays the only URL.
    expect(
      "path" in (discovery ?? {})
        ? (discovery as { path?: string }).path
        : undefined,
    ).toBe("models");
    // Wiro's own envelope key is not documented; accept either before failing.
    expect(
      (discovery as { envelopeKeys?: readonly string[] }).envelopeKeys,
    ).toEqual(["data", "models"]);
  });

  test("preserves existing custom destinations and resolves the official catalog", () => {
    const custom = {
      baseUrl: "https://custom.example/v1",
      adapter: "openai-chat" as const,
    };
    const official = {
      baseUrl: "https://llm.wiro.ai/v1",
      adapter: "openai-chat" as const,
    };
    expect(providerMatchesRegistryTransport("wiro", custom)).toBe(false);
    expect(providerMatchesRegistryTransport("wiro", official)).toBe(true);
    expect(
      resolveProviderModelDiscoveryUrl(
        "wiro",
        official,
        official.baseUrl,
        "https://fallback.example/models",
      ),
    ).toBe("https://llm.wiro.ai/v1/models");
  });

  test("ships a usable default model id in Wiro's lowercase owner/model form", () => {
    expect(wiro?.defaultModel).toMatch(/^[a-z0-9-]+\/[a-z0-9.-]+$/);
    expect(
      wiro?.models?.every((id) => /^[a-z0-9-]+\/[a-z0-9.-]+$/.test(id)),
    ).toBe(true);
  });

  test("is not advertised as free: Wiro bills per run", () => {
    expect(wiro?.freeTier).not.toBe(true);
  });
});
