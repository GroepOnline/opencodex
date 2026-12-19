import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gatherRoutedModels } from "../src/codex/catalog";
import { catalogHintsFromModelsApiItem } from "../src/codex/catalog/provider-fetch";
import { clearModelCache } from "../src/codex/model-cache";
import { buildModelsRequest } from "../src/oauth";
import {
  KEY_LOGIN_PROVIDERS,
  validateApiKey,
} from "../src/oauth/key-providers";
import { deriveKeyLoginMap, providerConfigSeed } from "../src/providers/derive";
import {
  extractProviderModelItems,
  providerModelDiscoverySpecError,
  readBoundedDiscoveryJson,
  resolveProviderModelDiscovery,
} from "../src/providers/model-discovery";
import {
  PROVIDER_REGISTRY,
  type ProviderModelDiscoverySpec,
} from "../src/providers/registry";
import { routeModel } from "../src/router";
import type { OcxConfig, OcxProviderConfig } from "../src/types";
import { withStubbedProviderFetch } from "./helpers/catalog-provider-fetch";

const FIXTURE = readFileSync(
  join(import.meta.dir, "fixtures/provider-model-discovery.json"),
  "utf8",
);
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("together");
});

function togetherEntry() {
  const entry = PROVIDER_REGISTRY.find((row) => row.id === "together");
  if (!entry) throw new Error("missing together registry entry");
  return entry;
}

async function withTogetherDiscovery<T>(
  spec: ProviderModelDiscoverySpec,
  run: () => Promise<T> | T,
): Promise<T> {
  const entry = togetherEntry();
  const original = entry.modelDiscovery;
  const originalPreserveCustomDestination = entry.preserveCustomDestination;
  entry.modelDiscovery = spec;
  entry.preserveCustomDestination = true;
  try {
    return await run();
  } finally {
    if (original === undefined) delete entry.modelDiscovery;
    else entry.modelDiscovery = original;
    if (originalPreserveCustomDestination === undefined)
      delete entry.preserveCustomDestination;
    else entry.preserveCustomDestination = originalPreserveCustomDestination;
    clearModelCache("together");
  }
}

async function withRegistryDiscovery<T>(
  providerId: string,
  spec: ProviderModelDiscoverySpec,
  run: () => Promise<T> | T,
): Promise<T> {
  const entry = PROVIDER_REGISTRY.find((row) => row.id === providerId);
  if (!entry) throw new Error(`missing ${providerId} registry entry`);
  const original = entry.modelDiscovery;
  entry.modelDiscovery = spec;
  try {
    return await run();
  } finally {
    if (original === undefined) delete entry.modelDiscovery;
    else entry.modelDiscovery = original;
  }
}

function togetherConfig(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  const config: OcxConfig = {
    port: 10100,
    defaultProvider: "together",
    providers: {
      together: {
        adapter: "openai-chat",
        baseUrl: "https://api.together.xyz/v1",
        authMode: "key",
        apiKey: "together-test-key",
        ...overrides,
      },
    },
  };
  return withStubbedProviderFetch(config);
}

describe("registry-owned provider model discovery", () => {
  test("keeps every registry discovery contract inside static safety bounds", () => {
    for (const entry of PROVIDER_REGISTRY) {
      if (!entry.modelDiscovery) continue;
      expect(providerModelDiscoverySpecError(entry.modelDiscovery)).toBeNull();
    }
    expect(
      providerModelDiscoverySpecError({
        url: "http://insecure.example/models",
      }),
    ).toContain("https");
    expect(
      providerModelDiscoverySpecError({ path: "models?unbounded=true" }),
    ).toContain("query-free");
    expect(
      providerModelDiscoverySpecError({
        url: "https://api.example.test/models",
        path: "models",
      } as unknown as ProviderModelDiscoverySpec),
    ).toContain("mutually exclusive");
    expect(providerModelDiscoverySpecError({ maxModels: 25 })).toBeNull();
  });

  test("limits collision preservation to fixed API-key destinations", () => {
    for (const entry of PROVIDER_REGISTRY) {
      if (entry.preserveCustomDestination !== true) continue;
      expect(entry.authKind).toBe("key");
      expect(entry.allowBaseUrlOverride).not.toBe(true);
      expect(entry.baseUrl).not.toMatch(/\{[^}]*\}/);
    }
  });

  test("derives an alternate path and query only for the canonical destination", async () => {
    await withTogetherDiscovery(
      {
        path: "catalog",
        query: { capability: "chat", limit: "100" },
      },
      () => {
        const canonical = buildModelsRequest(
          togetherConfig().providers.together!,
          "secret",
          "together",
        );
        expect(canonical.url).toBe(
          "https://api.together.xyz/v1/catalog?capability=chat&limit=100",
        );

        const collidingCustom: OcxProviderConfig = {
          adapter: "openai-chat",
          baseUrl: "https://custom.example/v9",
          authMode: "key",
        };
        const custom = buildModelsRequest(
          collidingCustom,
          "secret",
          "together",
        );
        expect(custom.url).toBe("https://custom.example/v9/models");
        expect(custom.headers.Authorization).toBe("Bearer secret");
      },
    );
  });

  test("uses the registry discovery URL for API-key validation without following redirects", async () => {
    await withTogetherDiscovery(
      {
        path: "catalog",
        query: { capability: "chat", limit: "1" },
      },
      async () => {
        globalThis.fetch = (async (input, init) => {
          expect(String(input)).toBe(
            "https://api.together.xyz/v1/catalog?capability=chat&limit=1",
          );
          expect(new Headers(init?.headers).get("authorization")).toBe(
            "Bearer secret",
          );
          expect(init?.redirect).toBe("error");
          return Response.json({ data: [] });
        }) as typeof fetch;

        expect(
          await validateApiKey(
            "together",
            KEY_LOGIN_PROVIDERS.together!,
            "secret",
          ),
        ).toBe(true);
      },
    );
  });

  test("pins fixed OAuth discovery before resolving relative and default endpoints", async () => {
    const staleConfig: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://untrusted.example/v9",
      authMode: "oauth",
    };

    await withRegistryDiscovery("anthropic", { path: "catalog" }, () => {
      const relative = buildModelsRequest(
        staleConfig,
        "oauth-token",
        "anthropic",
      );
      expect(relative.url).toBe("https://api.anthropic.com/catalog");
      expect(relative.headers.Authorization).toBe("Bearer oauth-token");
    });

    await withRegistryDiscovery("anthropic", { maxModels: 25 }, () => {
      const defaultEndpoint = buildModelsRequest(
        staleConfig,
        "oauth-token",
        "anthropic",
      );
      expect(defaultEndpoint.url).toBe(
        "https://api.anthropic.com/v1/models?limit=1000",
      );
    });
  });

  test("keeps adapter-specific OAuth transport resolution after registry pinning", async () => {
    await withRegistryDiscovery("xai", { path: "catalog" }, () => {
      const request = buildModelsRequest(
        {
          adapter: "openai-chat",
          baseUrl: "https://untrusted.example/v9",
          authMode: "oauth",
        },
        "oauth-token",
        "xai",
      );
      expect(request.url).toBe("https://cli-chat-proxy.grok.com/v1/catalog");
    });
  });

  test("does not persist trusted discovery or collision policy into provider config", async () => {
    await withTogetherDiscovery(
      { path: "catalog", query: { capability: "chat" } },
      () => {
        const entry = togetherEntry();
        expect(providerConfigSeed(entry)).not.toHaveProperty("modelDiscovery");
        expect(providerConfigSeed(entry)).not.toHaveProperty(
          "preserveCustomDestination",
        );
        expect(deriveKeyLoginMap().together).not.toHaveProperty(
          "modelDiscovery",
        );
        expect(deriveKeyLoginMap().together).not.toHaveProperty(
          "preserveCustomDestination",
        );
      },
    );
  });

  test("filters mixed catalogs and retains bounded representative metadata", async () => {
    await withTogetherDiscovery(
      {
        filter: {
          anyOf: [
            { path: ["type"], equalsAny: ["chat"], caseInsensitive: true },
          ],
        },
      },
      async () => {
        globalThis.fetch = (async (_input, init) => {
          expect(init?.redirect).toBe("manual");
          expect(new Headers(init?.headers).get("authorization")).toBe(
            "Bearer together-test-key",
          );
          return new Response(FIXTURE, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as typeof fetch;

        const models = await gatherRoutedModels(togetherConfig());
        const together = models.filter(
          (model) => model.provider === "together",
        );
        expect(together).toHaveLength(1);
        expect(together[0]).toMatchObject({
          id: "acme/chat-pro",
          contextWindow: 262_144,
          maxInputTokens: 250_000,
          inputModalities: ["text", "image"],
          capabilities: ["tools", "reasoning"],
        });
      },
    );
  });

  test("accepts Together-style top-level /models arrays for catalog discovery (#617)", async () => {
    await withTogetherDiscovery({}, async () => {
      globalThis.fetch = (async () =>
        Response.json([
          { id: "meta/llama", type: "chat" },
          { id: "Qwen/Qwen", type: "chat" },
        ])) as typeof fetch;
      const models = await gatherRoutedModels(togetherConfig());
      expect(
        models
          .filter((model) => model.provider === "together")
          .map((model) => model.id),
      ).toEqual(["meta/llama", "Qwen/Qwen"]);
    });
  });

  test("accepts context_window without inventing an output limit", () => {
    expect(
      catalogHintsFromModelsApiItem("example", {
        id: "gateway-model",
        context_window: 400_000,
        max_tokens: null,
      }),
    ).toEqual({ contextWindow: 400_000 });
    for (const context_window of [
      null,
      0,
      -1,
      1.5,
      "400000",
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(
        catalogHintsFromModelsApiItem("example", {
          id: "invalid",
          context_window,
        }),
      ).toEqual({});
    }
  });

  test("accepts only positive safe-integer token limits from live metadata", () => {
    expect(
      catalogHintsFromModelsApiItem("example", {
        id: "fractional",
        context_size: 1_000,
        max_input_tokens: 0.5,
      }),
    ).toEqual({ contextWindow: 1_000 });

    expect(
      catalogHintsFromModelsApiItem("example", {
        id: "unsafe",
        context_size: Number.MAX_SAFE_INTEGER + 1,
        max_input_tokens: Number.MAX_SAFE_INTEGER + 1,
      }),
    ).toEqual({});
  });

  test("drops untrusted metadata tokens containing control characters", () => {
    expect(
      catalogHintsFromModelsApiItem("example", {
        id: "controlled",
        capabilities: {
          "to\u0000ols": true,
          "\u001b[31mreasoning": true,
          vision: true,
        },
        input_modalities: ["te\u0000xt"],
        reasoning_efforts: ["h\u2028igh", "low"],
      }),
    ).toEqual({
      reasoningEfforts: ["low"],
      inputModalities: ["text", "image"],
      capabilities: ["vision"],
    });
  });

  test("rejects an over-limit raw catalog instead of truncating or caching it", async () => {
    await withTogetherDiscovery({ maxModels: 2 }, async () => {
      const warning = spyOn(console, "warn").mockImplementation(() => {});
      globalThis.fetch = (async () =>
        Response.json({
          data: [{ id: "one" }, { id: "two" }, { id: "three" }],
        })) as typeof fetch;
      try {
        const models = await gatherRoutedModels(
          togetherConfig({ models: ["safe-fallback"] }),
        );
        expect(
          models
            .filter((model) => model.provider === "together")
            .map((model) => model.id),
        ).toEqual(["safe-fallback"]);
        expect(warning.mock.calls.flat().join(" ")).toContain(
          "2-row model limit",
        );
      } finally {
        warning.mockRestore();
      }
    });
  });

  test("rejects a missing-or-lying Content-Length body as soon as streamed bytes exceed the cap", async () => {
    let cancelled = false;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(40));
          controller.enqueue(new Uint8Array(40));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );

    const result = await readBoundedDiscoveryJson(response, 64);
    expect(result).toEqual({ ok: false, reason: "response_too_large" });
    expect(cancelled).toBe(true);
  });

  test("rejects invalid UTF-8 before JSON parsing", async () => {
    const invalidUtf8Json = new Uint8Array([
      0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d,
    ]);
    expect(
      await readBoundedDiscoveryJson(new Response(invalidUtf8Json), 64),
    ).toEqual({ ok: false, reason: "invalid_json" });
  });

  test("deduplicates eligible rows only after enforcing the raw-row ceiling", () => {
    const discovery = resolveProviderModelDiscovery("unknown-provider", {
      adapter: "openai-chat",
      baseUrl: "https://example.test/v1",
    });
    const result = extractProviderModelItems(
      {
        data: [
          { id: "chat-a", kind: "chat" },
          { id: "chat-a", kind: "chat" },
          { id: "embed-a", kind: "embedding" },
        ],
      },
      {
        ...discovery,
        maxModels: 3,
        spec: { filter: { anyOf: [{ path: ["kind"], equalsAny: ["chat"] }] } },
      },
    );
    expect(result).toEqual({
      ok: true,
      rawCount: 3,
      items: [{ id: "chat-a", kind: "chat" }],
    });
  });

  test("rejects control characters and outer whitespace in provider-native model ids", () => {
    const discovery = resolveProviderModelDiscovery("unknown-provider", {
      adapter: "openai-chat",
      baseUrl: "https://example.test/v1",
    });
    for (const id of [" padded/model", "model\nwith-control"]) {
      expect(extractProviderModelItems({ data: [{ id }] }, discovery)).toEqual({
        ok: false,
        reason: "invalid_shape",
      });
    }
  });

  test("rejects whitespace that only appears after the id prefix is stripped", () => {
    const discovery = resolveProviderModelDiscovery("google", {
      adapter: "google",
      baseUrl: "https://generativelanguage.googleapis.com",
    });
    // The raw row has no outer whitespace, so only a post-strip check catches this.
    expect(
      extractProviderModelItems(
        { models: [{ name: "models/ gemini-3.5-flash" }] },
        discovery,
      ),
    ).toEqual({ ok: false, reason: "invalid_shape" });
    expect(
      extractProviderModelItems(
        { models: [{ name: "models/gemini-3.5-flash " }] },
        discovery,
      ),
    ).toEqual({ ok: false, reason: "invalid_shape" });
  });

  test("parses Google AI Studio { models: [{ name }] } via registry discovery metadata", () => {
    const discovery = resolveProviderModelDiscovery("google", {
      adapter: "google",
      baseUrl: "https://generativelanguage.googleapis.com",
    });
    expect(discovery.spec?.envelopeKeys).toEqual(["models"]);
    expect(discovery.spec?.idField).toBe("name");
    const result = extractProviderModelItems(
      {
        models: [
          { name: "models/gemini-3.5-flash", displayName: "Gemini 3.5 Flash" },
          { name: "models/text-embedding-004", displayName: "Embedding" },
          { name: "models/gemini-3.6-flash", displayName: "Gemini 3.6 Flash" },
          { name: "models/gemini-3.5-flash", displayName: "dup" },
        ],
      },
      discovery,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.items.map((item) => item.id)).toEqual([
      "gemini-3.5-flash",
      "gemini-3.6-flash",
    ]);
  });
});

describe("cloudflare-workers-ai catalog discovery", () => {
  const cfConfig: OcxProviderConfig = {
    adapter: "openai-chat",
    baseUrl: "https://api.cloudflare.com/client/v4/accounts/acc123/ai/v1",
    authMode: "key",
  };

  test("resolves the sibling ai/models/search catalog against the configured account", () => {
    const request = buildModelsRequest(
      cfConfig,
      "cf-key",
      "cloudflare-workers-ai",
    );
    expect(request.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acc123/ai/models/search",
    );
    expect(request.headers.Authorization).toBe("Bearer cf-key");
  });

  test("extracts rows by `name`, keeps Text Generation tasks, drops other tasks", () => {
    const discovery = resolveProviderModelDiscovery(
      "cloudflare-workers-ai",
      cfConfig,
    );
    const result = extractProviderModelItems(
      {
        success: true,
        errors: [],
        result: [
          {
            id: "fe8904cf",
            name: "@cf/zai-org/glm-5.3",
            task: { name: "Text Generation" },
            properties: [{ property_id: "context_window", value: "1048576" }],
          },
          {
            id: "aa11",
            name: "@cf/black-forest-labs/flux-1-schnell",
            task: { name: "Text-to-Image" },
          },
          {
            id: "bb22",
            name: "@cf/baai/bge-base-en-v1.5",
            task: { name: "Text Embeddings" },
          },
        ],
      },
      discovery,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.items.map((item) => item.id)).toEqual([
      "@cf/zai-org/glm-5.3",
    ]);
  });

  test("maps {property_id,value} pairs onto context, modalities, and capabilities", () => {
    const hints = catalogHintsFromModelsApiItem("cloudflare-workers-ai", {
      id: "@cf/meta/llama-4-scout-17b-16e-instruct",
      properties: [
        { property_id: "context_window", value: "131000" },
        { property_id: "vision", value: "true" },
        { property_id: "function_calling", value: "true" },
        { property_id: "reasoning", value: "false" },
      ],
    });
    expect(hints.contextWindow).toBe(131_000);
    expect(hints.inputModalities).toEqual(["text", "image"]);
    expect(hints.capabilities).toContain("vision");
    expect(hints.capabilities).toContain("tools");
    expect(hints.capabilities).not.toContain("reasoning");
  });
});

describe("same-named custom provider preservation", () => {
  test("keeps an opted-in fixed key-provider collision on its configured destination and adapter", async () => {
    await withTogetherDiscovery({}, () => {
      for (const baseUrl of [
        "https://custom.example/anthropic",
        "https://api.together.xyz/v1",
      ]) {
        const routed = routeModel(
          {
            port: 10100,
            defaultProvider: "together",
            providers: {
              together: {
                adapter: "anthropic",
                baseUrl,
                authMode: "key",
                apiKey: "custom-key",
              },
            },
          },
          "together/custom-model",
        );

        expect(routed.provider).toMatchObject({
          adapter: "anthropic",
          baseUrl,
          authMode: "key",
          apiKey: "custom-key",
        });
      }
    });
  });

  test("continues pinning OAuth credentials to the canonical registry destination", () => {
    const routed = routeModel(
      {
        port: 10100,
        defaultProvider: "xai",
        providers: {
          xai: {
            adapter: "openai-chat",
            baseUrl: "https://custom.example/v1",
            authMode: "oauth",
          },
        },
      },
      "xai/grok-4.5",
    );

    expect(routed.provider.baseUrl).toBe("https://api.x.ai/v1");
    expect(routed.provider.authMode).toBe("oauth");
  });
});
