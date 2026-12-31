import { describe, expect, test } from "bun:test";
import {
  createOpenAIChatAdapter,
  usageFromOpenAIChat,
} from "../src/adapters/openai-chat";
import {
  applyOpenAIChatClaudePromptCaching,
  isClaudeChatModel,
} from "../src/adapters/openai-chat-cache";
import { anthropicUsage } from "../src/claude/outbound";
import type {
  AdapterEvent,
  OcxParsedRequest,
  OcxProviderConfig,
} from "../src/types";

function neonProvider(
  overrides: Partial<OcxProviderConfig> = {},
): OcxProviderConfig {
  return {
    adapter: "openai-chat",
    baseUrl: "https://gateway.neon.test/v1",
    apiKey: "sk-test",
    authMode: "key",
    ...overrides,
  };
}

function makeRequest(
  overrides: Partial<OcxParsedRequest> = {},
): OcxParsedRequest {
  return {
    modelId: "claude-opus-5-6",
    context: {
      systemPrompt: ["You are a helpful coding assistant."],
      tools: [
        {
          name: "read_file",
          description: "Read a file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
          },
        },
        {
          name: "write_file",
          description: "Write a file",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
              content: { type: "string" },
            },
          },
        },
      ],
      messages: [
        { role: "user", content: "First question", timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "text", text: "First answer" }],
          timestamp: 2,
        },
        { role: "user", content: "Second question", timestamp: 3 },
        {
          role: "assistant",
          content: [{ type: "text", text: "Second answer" }],
          timestamp: 4,
        },
        { role: "user", content: "Third question", timestamp: 5 },
      ],
    },
    stream: true,
    options: {},
    ...overrides,
  };
}

function countBreakpoints(body: Record<string, unknown>): number {
  let total = 0;
  const tools = body.tools as Record<string, unknown>[] | undefined;
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      if (tool.cache_control != null) total++;
    }
  }
  const messages = body.messages as Record<string, unknown>[] | undefined;
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (Array.isArray(msg.content)) {
        for (const block of msg.content as Record<string, unknown>[]) {
          if (block.cache_control != null) total++;
        }
      }
    }
  }
  return total;
}

async function collect(
  stream: AsyncGenerator<AdapterEvent>,
): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe("isClaudeChatModel", () => {
  test("matches claude-* and anthropic/claude-* case-insensitively", () => {
    expect(isClaudeChatModel("claude-opus-5-6")).toBe(true);
    expect(isClaudeChatModel("claude-sonnet-5-6")).toBe(true);
    expect(isClaudeChatModel("anthropic/claude-sonnet-4-6")).toBe(true);
    expect(isClaudeChatModel("  Anthropic/Claude-Opus-4-7[1m] ")).toBe(true);
    expect(isClaudeChatModel("deepseek-v4-1-flash")).toBe(false);
    expect(isClaudeChatModel("gpt-5")).toBe(false);
    expect(isClaudeChatModel("kimi-k2")).toBe(false);
    expect(isClaudeChatModel("glm-5")).toBe(false);
  });
});

describe("openai-chat Claude prompt caching", () => {
  test("emits bounded cache_control breakpoints for claude-* and anthropic/claude-*", () => {
    for (const modelId of [
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "anthropic/claude-sonnet-4-6",
    ]) {
      const adapter = createOpenAIChatAdapter(neonProvider());
      const req = adapter.buildRequest(makeRequest({ modelId })) as {
        body: string;
      };
      const body = JSON.parse(req.body) as Record<string, unknown>;
      const tools = body.tools as Record<string, unknown>[];
      const messages = body.messages as Record<string, unknown>[];

      // Total breakpoints strictly bounded by Anthropic's 4-breakpoint limit.
      expect(countBreakpoints(body)).toBe(4);

      // 1. Last tool definition has ephemeral cache_control; earlier tools do not.
      expect(tools[0]!.cache_control).toBeUndefined();
      expect(tools[1]!.cache_control).toEqual({ type: "ephemeral" });

      // 2. Leading system message uses structured content array with cache_control.
      expect(messages[0]!.role).toBe("system");
      const systemBlocks = messages[0]!.content as Record<string, unknown>[];
      expect(Array.isArray(systemBlocks)).toBe(true);
      expect(systemBlocks).toHaveLength(1);
      expect(systemBlocks[0]!.type).toBe("text");
      expect(String(systemBlocks[0]!.text)).toContain(
        "You are a helpful coding assistant.",
      );
      expect(systemBlocks[0]!.cache_control).toEqual({ type: "ephemeral" });

      // 3 & 4. Penultimate and last user messages have cache_control; earliest user does not.
      expect(messages[1]!.content).toBe("First question");
      expect(messages[3]!.content).toEqual([
        {
          type: "text",
          text: "Second question",
          cache_control: { type: "ephemeral" },
        },
      ]);
      expect(messages[5]!.content).toEqual([
        {
          type: "text",
          text: "Third question",
          cache_control: { type: "ephemeral" },
        },
      ]);
    }
  });

  test("places breakpoints on tool-round boundaries in multi-step tool loops", () => {
    const adapter = createOpenAIChatAdapter(neonProvider());
    const req = adapter.buildRequest(
      makeRequest({
        modelId: "claude-opus-5-6",
        context: {
          systemPrompt: ["System prompt"],
          tools: [
            {
              name: "read_file",
              description: "Read a file",
              parameters: { type: "object", properties: {} },
            },
          ],
          messages: [
            { role: "user", content: "Inspect the repo", timestamp: 1 },
            {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "call_1",
                  name: "read_file",
                  arguments: { path: "a.ts" },
                },
                {
                  type: "toolCall",
                  id: "call_2",
                  name: "read_file",
                  arguments: { path: "b.ts" },
                },
              ],
              timestamp: 2,
            },
            {
              role: "toolResult",
              toolCallId: "call_1",
              toolName: "read_file",
              content: "contents of a.ts",
              isError: false,
              timestamp: 3,
            },
            {
              role: "toolResult",
              toolCallId: "call_2",
              toolName: "read_file",
              content: "contents of b.ts",
              isError: false,
              timestamp: 4,
            },
            {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "call_3",
                  name: "read_file",
                  arguments: { path: "c.ts" },
                },
              ],
              timestamp: 5,
            },
            {
              role: "toolResult",
              toolCallId: "call_3",
              toolName: "read_file",
              content: "contents of c.ts",
              isError: false,
              timestamp: 6,
            },
          ],
        },
      }),
    ) as { body: string };

    const body = JSON.parse(req.body) as Record<string, unknown>;
    const messages = body.messages as Record<string, unknown>[];

    expect(countBreakpoints(body)).toBe(4);
    // call_1 tool result is mid-round -> stays plain string; call_2 ends round 1 -> cached;
    // call_3 ends round 2 -> cached.
    expect(messages[3]!.content).toBe("contents of a.ts");
    expect(messages[4]!.content).toEqual([
      {
        type: "text",
        text: "contents of b.ts",
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(messages[6]!.content).toEqual([
      {
        type: "text",
        text: "contents of c.ts",
        cache_control: { type: "ephemeral" },
      },
    ]);
  });

  test("respects cacheRetention long/none and compat.claudePromptCaching=false", () => {
    const longAdapter = createOpenAIChatAdapter(neonProvider(), "long");
    const longBody = JSON.parse(
      (longAdapter.buildRequest(makeRequest()) as { body: string }).body,
    ) as Record<string, unknown>;
    const longTools = longBody.tools as Record<string, unknown>[];
    expect(longTools[1]!.cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });

    const noneAdapter = createOpenAIChatAdapter(neonProvider(), "none");
    const noneBody = JSON.parse(
      (noneAdapter.buildRequest(makeRequest()) as { body: string }).body,
    ) as Record<string, unknown>;
    expect(countBreakpoints(noneBody)).toBe(0);

    const disabledAdapter = createOpenAIChatAdapter(
      neonProvider({ compat: { claudePromptCaching: false } }),
    );
    const disabledBody = JSON.parse(
      (disabledAdapter.buildRequest(makeRequest()) as { body: string }).body,
    ) as Record<string, unknown>;
    expect(countBreakpoints(disabledBody)).toBe(0);
  });

  test("preserves external breakpoints and caps excess above 4", () => {
    const body: Record<string, unknown> = {
      tools: [
        {
          type: "function",
          function: { name: "t1" },
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [
        {
          role: "system",
          content: [
            { type: "text", text: "sys", cache_control: { type: "ephemeral" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "u1", cache_control: { type: "ephemeral" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "u2", cache_control: { type: "ephemeral" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "u3", cache_control: { type: "ephemeral" } },
          ],
        },
      ],
    };

    applyOpenAIChatClaudePromptCaching(body, "claude-opus-5-6", neonProvider());
    expect(countBreakpoints(body)).toBe(4);
  });

  test("does NOT emit cache_control for non-Claude models", () => {
    for (const modelId of [
      "deepseek-v4-1-flash",
      "gpt-5",
      "kimi-k2",
      "glm-5",
    ]) {
      const adapter = createOpenAIChatAdapter(neonProvider());
      const req = adapter.buildRequest(makeRequest({ modelId })) as {
        body: string;
      };
      const body = JSON.parse(req.body) as Record<string, unknown>;
      const messages = body.messages as Record<string, unknown>[];

      expect(countBreakpoints(body)).toBe(0);
      expect(req.body).not.toContain("cache_control");
      expect(typeof messages[0]!.content).toBe("string");
      expect(typeof messages[5]!.content).toBe("string");
    }
  });
});

describe("usageFromOpenAIChat cache token extraction", () => {
  test("extracts OpenAI prompt_tokens_details cached_tokens and cache_write_tokens", () => {
    const usage = usageFromOpenAIChat({
      prompt_tokens: 10_000,
      completion_tokens: 400,
      prompt_tokens_details: {
        cached_tokens: 8_000,
        cache_write_tokens: 1_500,
      },
      completion_tokens_details: {
        reasoning_tokens: 120,
      },
    });

    expect(usage).toEqual({
      inputTokens: 10_000,
      outputTokens: 400,
      cachedInputTokens: 8_000,
      cacheReadInputTokens: 8_000,
      cacheCreationInputTokens: 1_500,
      reasoningOutputTokens: 120,
    });
  });

  test("extracts prompt_tokens_details.cache_creation_tokens", () => {
    const usage = usageFromOpenAIChat({
      prompt_tokens: 5_000,
      completion_tokens: 200,
      prompt_tokens_details: {
        cached_tokens: 3_000,
        cache_creation_tokens: 1_200,
      },
    });

    expect(usage).toEqual({
      inputTokens: 5_000,
      outputTokens: 200,
      cachedInputTokens: 3_000,
      cacheReadInputTokens: 3_000,
      cacheCreationInputTokens: 1_200,
    });
  });

  test("extracts Anthropic-style cache_read_input_tokens and cache_creation_input_tokens", () => {
    const inclusive = usageFromOpenAIChat({
      prompt_tokens: 12_000,
      completion_tokens: 300,
      cache_read_input_tokens: 9_000,
      cache_creation_input_tokens: 2_000,
    });

    expect(inclusive).toEqual({
      inputTokens: 12_000,
      outputTokens: 300,
      cachedInputTokens: 9_000,
      cacheReadInputTokens: 9_000,
      cacheCreationInputTokens: 2_000,
    });

    // Exclusive prompt_tokens (copied from Anthropic input_tokens) normalizes to inclusive total.
    const exclusive = usageFromOpenAIChat({
      prompt_tokens: 500,
      completion_tokens: 300,
      cache_read_input_tokens: 9_000,
      cache_creation_input_tokens: 2_000,
    });

    expect(exclusive).toEqual({
      inputTokens: 11_500,
      outputTokens: 300,
      cachedInputTokens: 9_000,
      cacheReadInputTokens: 9_000,
      cacheCreationInputTokens: 2_000,
    });

    // Verify downstream anthropicUsage() emits accurate Claude Code cache fields.
    const outbound = anthropicUsage({
      input_tokens: exclusive!.inputTokens,
      output_tokens: exclusive!.outputTokens,
      input_tokens_details: {
        cached_tokens: exclusive!.cachedInputTokens,
        cache_write_tokens: exclusive!.cacheCreationInputTokens,
      },
    });
    expect(outbound).toEqual({
      input_tokens: 500,
      output_tokens: 300,
      cache_read_input_tokens: 9_000,
      cache_creation_input_tokens: 2_000,
    });
  });

  test("prefers positive cache_read_input_tokens when prompt_tokens_details.cached_tokens is 0", () => {
    const usage = usageFromOpenAIChat({
      prompt_tokens: 10_000,
      completion_tokens: 250,
      prompt_tokens_details: { cached_tokens: 0 },
      cache_read_input_tokens: 7_500,
      cache_creation_input_tokens: 1_000,
    });

    expect(usage).toEqual({
      inputTokens: 10_000,
      outputTokens: 250,
      cachedInputTokens: 7_500,
      cacheReadInputTokens: 7_500,
      cacheCreationInputTokens: 1_000,
    });
  });

  test("propagates Anthropic-style cache usage through parseStream and parseResponse", async () => {
    const adapter = createOpenAIChatAdapter(neonProvider());

    const streamEvents = await collect(
      adapter.parseStream(
        new Response(
          [
            'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":10000,"completion_tokens":50,"cache_read_input_tokens":8500,"cache_creation_input_tokens":500}}\n\n',
            "data: [DONE]\n\n",
          ].join(""),
        ),
      ),
    );
    const doneStream = streamEvents.at(-1) as Extract<
      AdapterEvent,
      { type: "done" }
    >;
    expect(doneStream.usage).toEqual({
      inputTokens: 10_000,
      outputTokens: 50,
      cachedInputTokens: 8_500,
      cacheReadInputTokens: 8_500,
      cacheCreationInputTokens: 500,
    });

    const jsonEvents = await adapter.parseResponse!(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "ok" } }],
          usage: {
            prompt_tokens: 10_000,
            completion_tokens: 50,
            prompt_tokens_details: {
              cached_tokens: 8_500,
              cache_write_tokens: 500,
            },
          },
        }),
      ),
    );
    const doneJson = jsonEvents.at(-1) as Extract<
      AdapterEvent,
      { type: "done" }
    >;
    expect(doneJson.usage).toEqual({
      inputTokens: 10_000,
      outputTokens: 50,
      cachedInputTokens: 8_500,
      cacheReadInputTokens: 8_500,
      cacheCreationInputTokens: 500,
    });
  });
});
