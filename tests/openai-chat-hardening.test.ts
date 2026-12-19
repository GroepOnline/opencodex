import { describe, expect, test } from "bun:test";
import { createOpenAIChatAdapter } from "../src/adapters/openai-chat";
import {
  getDebugLogEntries,
  resetDebugLogBufferForTests,
} from "../src/lib/debug-log-buffer";
import {
  resetDebugSettingsForTests,
  setDebugSettings,
} from "../src/lib/debug-settings";
import { routeModel } from "../src/router";
import type {
  AdapterEvent,
  OcxConfig,
  OcxParsedRequest,
  OcxProviderConfig,
} from "../src/types";

function parsed(): OcxParsedRequest {
  return {
    modelId: "test-model",
    context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
    stream: false,
    options: {},
  };
}

function provider(
  overrides: Partial<OcxProviderConfig> = {},
): OcxProviderConfig {
  return {
    adapter: "openai-chat",
    baseUrl: "https://example.test/v1",
    apiKey: "sk-test",
    authMode: "key",
    ...overrides,
  };
}

async function collect(
  stream: AsyncGenerator<AdapterEvent>,
): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function routedProvider(
  name: "litellm" | "ollama",
  apiKey?: string,
): OcxProviderConfig {
  const config = {
    port: 10100,
    defaultProvider: name,
    providers: {
      [name]: {
        adapter: "openai-chat",
        baseUrl:
          name === "litellm"
            ? "http://localhost:4000/v1"
            : "http://localhost:11434/v1",
        ...(name === "litellm" ? { authMode: "key" as const } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
      },
    },
  } as OcxConfig;
  return routeModel(config, `${name}/test-model`).provider;
}

describe("openai-chat non-stream response hardening", () => {
  test("surfaces an upstream error envelope message", async () => {
    const adapter = createOpenAIChatAdapter(provider());
    const events = await adapter.parseResponse!(
      new Response(
        JSON.stringify({
          error: {
            message: "upstream quota exhausted",
            code: "quota_exceeded",
          },
        }),
      ),
    );

    expect(events).toEqual([
      {
        type: "error",
        message: "upstream quota exhausted",
        code: "quota_exceeded",
      },
    ]);
  });

  test("rejects an empty choices array", async () => {
    const adapter = createOpenAIChatAdapter(provider());
    const events = await adapter.parseResponse!(
      new Response(JSON.stringify({ choices: [] })),
    );

    expect(events).toEqual([
      { type: "error", message: "upstream response contained no choices" },
    ]);
  });

  test("rejects a choice with no message", async () => {
    const adapter = createOpenAIChatAdapter(provider());
    const events = await adapter.parseResponse!(
      new Response(JSON.stringify({ choices: [{}] })),
    );

    expect(events).toEqual([
      { type: "error", message: "upstream response contained no choices" },
    ]);
  });
});

describe("openai-chat stream response hardening", () => {
  test("malformed SSE data is terminal even when followed by [DONE]", async () => {
    const adapter = createOpenAIChatAdapter(provider());
    const response = new Response(
      [
        'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
        "data: {not-json}\n\n",
        "data: [DONE]\n\n",
      ].join(""),
    );

    const events = await collect(adapter.parseStream(response));

    expect(events.at(-1)).toEqual({
      type: "error",
      message: "malformed upstream SSE data frame",
    });
    expect(events.some((event) => event.type === "done")).toBe(false);
  });

  test("accepts data frames without a space after the colon", async () => {
    const adapter = createOpenAIChatAdapter(provider());
    const response = new Response(
      [
        'data:{"choices":[{"delta":{"content":"hi"}}]}\n\n',
        "data:[DONE]\n\n",
      ].join(""),
    );

    const events = await collect(adapter.parseStream(response));

    expect(events).toContainEqual({ type: "text_delta", text: "hi" });
    expect(events.at(-1)?.type).toBe("done");
    expect(events.some((event) => event.type === "error")).toBe(false);
  });

  test("parses CRLF and bare CR framing split across reads", async () => {
    const encoder = new TextEncoder();
    const adapter = createOpenAIChatAdapter(provider());
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\r'),
          );
          controller.enqueue(
            encoder.encode(
              '\n\r\ndata: {"choices":[{"delta":{"content":"b"}}]}\r\r',
            ),
          );
          controller.enqueue(encoder.encode("data: [DONE]\r\n\r\n"));
          controller.close();
        },
      }),
    );

    const events = await collect(adapter.parseStream(response));

    expect(events.filter((event) => event.type === "text_delta")).toEqual([
      { type: "text_delta", text: "a" },
      { type: "text_delta", text: "b" },
    ]);
    expect(events.at(-1)?.type).toBe("done");
  });

  test("still parses upstreams that omit the blank line between data frames", async () => {
    const adapter = createOpenAIChatAdapter(provider());
    const response = new Response(
      [
        'data: {"choices":[{"delta":{"content":"a"}}]}',
        'data: {"choices":[{"delta":{"content":"b"},"finish_reason":"stop"}]}',
        "data: [DONE]",
        "",
      ].join("\n"),
    );

    const events = await collect(adapter.parseStream(response));

    expect(events.filter((event) => event.type === "text_delta")).toEqual([
      { type: "text_delta", text: "a" },
      { type: "text_delta", text: "b" },
    ]);
    expect(events.at(-1)?.type).toBe("done");
  });

  test("streams newline-only framed data frames before the upstream closes", async () => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const adapter = createOpenAIChatAdapter(provider());
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      }),
    );
    const stream = adapter.parseStream(response);

    controller.enqueue(
      encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n'),
    );
    expect((await stream.next()).value).toEqual({
      type: "text_delta",
      text: "a",
    });

    controller.enqueue(
      encoder.encode(
        'data: {"choices":[{"delta":{"content":"b"},"finish_reason":"stop"}]}\ndata: [DONE]\n',
      ),
    );
    controller.close();
    const rest: AdapterEvent[] = [];
    for await (const event of stream) rest.push(event);
    expect(rest[0]).toEqual({ type: "text_delta", text: "b" });
    expect(rest.at(-1)?.type).toBe("done");
  });

  test("debug-logs malformed frames by length only", async () => {
    resetDebugLogBufferForTests();
    setDebugSettings({ debug: true });
    try {
      const adapter = createOpenAIChatAdapter(provider());
      await collect(
        adapter.parseStream(new Response("data: {private-frame-body\n\n")),
      );

      const dropped = getDebugLogEntries().filter((entry) =>
        entry.line.includes("[ocx:frame-drop] openai-chat"),
      );
      expect(dropped).toHaveLength(1);
      expect(dropped[0]?.line).toContain("bytes=19");
      expect(dropped[0]?.line).not.toContain("private-frame-body");
    } finally {
      resetDebugSettingsForTests();
      resetDebugLogBufferForTests();
    }
  });
});

describe("openai-chat V2 collaboration schema compatibility", () => {
  test("strips private encrypted markers while preserving a property named encrypted", () => {
    const req = parsed();
    req.context.tools = [
      {
        name: "spawn_agent",
        description: "Spawn worker",
        parameters: {
          type: "object",
          properties: {
            message: { type: "string", encrypted: true },
            encrypted: { type: "boolean" },
            nested: {
              type: "object",
              properties: { value: { type: "string", encrypted: true } },
            },
          },
          required: ["message", "encrypted"],
          dependentSchemas: {
            encrypted: {
              properties: { child: { type: "string", encrypted: true } },
            },
          },
          dependentRequired: { encrypted: ["message"] },
          dependencies: { encrypted: ["message"] },
        },
      },
    ];

    const body = JSON.parse(
      createOpenAIChatAdapter(provider()).buildRequest(req).body,
    );
    const parameters = body.tools[0].function.parameters;

    expect(parameters.properties.message.encrypted).toBeUndefined();
    expect(
      parameters.properties.nested.properties.value.encrypted,
    ).toBeUndefined();
    expect(parameters.properties.encrypted).toEqual({ type: "boolean" });
    expect(parameters.required).toEqual(["message", "encrypted"]);
    expect(
      parameters.dependentSchemas.encrypted.properties.child.encrypted,
    ).toBeUndefined();
    expect(parameters.dependentRequired.encrypted).toEqual(["message"]);
    expect(parameters.dependencies.encrypted).toEqual(["message"]);
  });
});

describe("openai-chat credential hardening", () => {
  test("key mode rejects a blank credential", () => {
    const adapter = createOpenAIChatAdapter(provider({ apiKey: "   " }));

    expect(() => adapter.buildRequest(parsed())).toThrow(
      "openai-chat requires a non-empty credential (authMode: key)",
    );
  });

  test("OAuth mode rejects a blank credential", () => {
    const adapter = createOpenAIChatAdapter(
      provider({ authMode: "oauth", apiKey: "" }),
    );

    expect(() => adapter.buildRequest(parsed())).toThrow(
      "openai-chat requires a non-empty credential (authMode: oauth)",
    );
  });

  test("undefined auth mode remains keyless", () => {
    const adapter = createOpenAIChatAdapter(
      provider({ authMode: undefined, apiKey: undefined }),
    );

    expect(adapter.buildRequest(parsed()).headers).not.toHaveProperty(
      "Authorization",
    );
  });

  test("a routed local provider remains keyless", () => {
    const local = routedProvider("ollama");

    expect(local.authMode).toBeUndefined();
    expect(
      createOpenAIChatAdapter(local).buildRequest(parsed()).headers,
    ).not.toHaveProperty("Authorization");
  });

  test("LiteLLM's routed optional-key flag permits a keyless request", () => {
    const litellm = routedProvider("litellm");

    expect(litellm.keyOptional).toBe(true);
    expect(
      createOpenAIChatAdapter(litellm).buildRequest(parsed()).headers,
    ).not.toHaveProperty("Authorization");
  });

  test("LiteLLM still sends a configured bearer credential", () => {
    const litellm = routedProvider("litellm", "sk-litellm");

    expect(
      createOpenAIChatAdapter(litellm).buildRequest(parsed()).headers,
    ).toMatchObject({
      Authorization: "Bearer sk-litellm",
    });
  });

  test("forwards prompt_cache_key to the outbound chat body when the provider opts in", () => {
    const adapter = createOpenAIChatAdapter(provider({ promptCacheKey: true }));
    const req = parsed();
    req.options.promptCacheKey = "shared-prefix-v1";

    const body = JSON.parse(adapter.buildRequest(req).body);

    expect(body.prompt_cache_key).toBe("shared-prefix-v1");
  });

  test("does not forward prompt_cache_key when the provider has not opted in", () => {
    const adapter = createOpenAIChatAdapter(provider());
    const req = parsed();
    req.options.promptCacheKey = "shared-prefix-v1";

    const body = JSON.parse(adapter.buildRequest(req).body);

    expect(body).not.toHaveProperty("prompt_cache_key");
  });

  test("omits prompt_cache_key from the outbound chat body when unset", () => {
    const adapter = createOpenAIChatAdapter(provider({ promptCacheKey: true }));

    const body = JSON.parse(adapter.buildRequest(parsed()).body);

    expect(body).not.toHaveProperty("prompt_cache_key");
  });

  test("canonical Kimi Coding Plan routes forward Codex prompt_cache_key", () => {
    for (const [providerName, authMode] of [
      ["kimi", "oauth"],
      ["kimi-code", "key"],
    ] as const) {
      const config: OcxConfig = {
        port: 10100,
        defaultProvider: providerName,
        providers: {
          [providerName]: {
            adapter: "openai-chat",
            baseUrl: "https://api.kimi.com/coding/v1",
            apiKey: "test-kimi-credential",
            authMode,
          },
        },
      };
      const route = routeModel(config, `${providerName}/k3`);
      const req = parsed();
      req.modelId = route.modelId;
      req.options.promptCacheKey = "codex-kimi-session-v1";

      expect(route.provider.promptCacheKey).toBe(true);
      const body = JSON.parse(
        createOpenAIChatAdapter(route.provider).buildRequest(req).body,
      );
      expect(body).toMatchObject({
        model: "k3",
        prompt_cache_key: "codex-kimi-session-v1",
      });
    }
  });

  test("an explicit Kimi promptCacheKey false remains an opt-out", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "kimi",
      providers: {
        kimi: {
          adapter: "openai-chat",
          baseUrl: "https://api.kimi.com/coding/v1",
          apiKey: "test-kimi-credential",
          authMode: "oauth",
          promptCacheKey: false,
        },
      },
    };
    const route = routeModel(config, "kimi/k3");
    const req = parsed();
    req.modelId = route.modelId;
    req.options.promptCacheKey = "codex-kimi-session-v1";

    expect(route.provider.promptCacheKey).toBe(false);
    const body = JSON.parse(
      createOpenAIChatAdapter(route.provider).buildRequest(req).body,
    );
    expect(body).not.toHaveProperty("prompt_cache_key");
  });
});

describe("openai-chat max output defaults", () => {
  test("omits max_tokens when neither request nor provider config sets a budget", () => {
    const body = JSON.parse(
      createOpenAIChatAdapter(provider()).buildRequest(parsed()).body,
    );

    expect(body).not.toHaveProperty("max_tokens");
  });

  test("uses provider defaultMaxOutputTokens when Codex omits max_output_tokens", () => {
    const body = JSON.parse(
      createOpenAIChatAdapter(
        provider({ defaultMaxOutputTokens: 32_000 }),
      ).buildRequest(parsed()).body,
    );

    expect(body.max_tokens).toBe(32_000);
  });

  test("modelMaxOutputTokens beats the provider default and supports model matching helpers", () => {
    const req = parsed();
    req.modelId = "gpt-oss:120b";
    const body = JSON.parse(
      createOpenAIChatAdapter(
        provider({
          defaultMaxOutputTokens: 16_000,
          modelMaxOutputTokens: { "gpt-oss": 64_000 },
        }),
      ).buildRequest(req).body,
    );

    expect(body.max_tokens).toBe(64_000);
  });

  test("explicit request max_output_tokens beats configured defaults", () => {
    const req = parsed();
    req.options.maxOutputTokens = 8_000;
    const body = JSON.parse(
      createOpenAIChatAdapter(
        provider({
          defaultMaxOutputTokens: 32_000,
          modelMaxOutputTokens: { "test-model": 64_000 },
        }),
      ).buildRequest(req).body,
    );

    expect(body.max_tokens).toBe(8_000);
  });

  test("thinking-budget models size thinking_budget from the effective default budget", () => {
    const body = JSON.parse(
      createOpenAIChatAdapter(
        provider({
          defaultMaxOutputTokens: 20_000,
          thinkingBudgetModels: ["test-model"],
          reasoningEffortMap: { high: "high" },
        }),
      ).buildRequest({
        ...parsed(),
        options: { reasoning: "high" },
      }).body,
    );

    expect(body.max_tokens).toBe(20_000);
    expect(body.thinking_budget).toBe(15_000);
  });
});
