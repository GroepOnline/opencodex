import type { OcxProviderConfig, OcxUsage } from "../types";

export type OpenAIChatCacheControl = { type: "ephemeral"; ttl?: "1h" | "5m" };

const MAX_CACHE_BREAKPOINTS = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Matches Claude model IDs routed through OpenAI-compatible gateways
 * (`claude-*` and `anthropic/claude-*`, case-insensitive).
 */
export function isClaudeChatModel(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return (
    normalized.startsWith("claude-") ||
    normalized.startsWith("anthropic/claude-")
  );
}

export function resolveOpenAIChatCacheControl(
  retention: "none" | "short" | "long" | undefined,
): OpenAIChatCacheControl | undefined {
  const effective = retention ?? "short";
  if (effective === "none") return undefined;
  return effective === "long"
    ? { type: "ephemeral", ttl: "1h" }
    : { type: "ephemeral" };
}

function attachCacheControlToBlocks(
  blocks: unknown[],
  cc: OpenAIChatCacheControl,
): boolean {
  if (blocks.length === 0) return false;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (
      isRecord(block) &&
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.length > 0
    ) {
      blocks[i] = { ...block, cache_control: cc };
      return true;
    }
  }
  const last = blocks[blocks.length - 1];
  if (!isRecord(last)) return false;
  blocks[blocks.length - 1] = { ...last, cache_control: cc };
  return true;
}

function attachCacheControlToMessage(
  msg: Record<string, unknown>,
  cc: OpenAIChatCacheControl,
): boolean {
  if (typeof msg.content === "string") {
    if (msg.content.length === 0) return false;
    msg.content = [{ type: "text", text: msg.content, cache_control: cc }];
    return true;
  }
  if (Array.isArray(msg.content) && msg.content.length > 0) {
    return attachCacheControlToBlocks(msg.content, cc);
  }
  return false;
}

function countChatBreakpoints(body: Record<string, unknown>): number {
  let total = 0;
  const tools = body.tools;
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      if (isRecord(tool) && tool.cache_control != null) total++;
    }
  }
  const messages = body.messages;
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (!isRecord(msg) || !Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (isRecord(block) && block.cache_control != null) total++;
      }
    }
  }
  return total;
}

function stripExcessFromMessages(messages: unknown[], excess: number): number {
  let remaining = excess;
  for (const msg of messages) {
    if (remaining <= 0) break;
    if (!isRecord(msg) || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (remaining <= 0) break;
      if (isRecord(block) && block.cache_control != null) {
        delete block.cache_control;
        remaining--;
      }
    }
  }
  return remaining;
}

function enforceChatCacheControlLimit(
  body: Record<string, unknown>,
  limit = MAX_CACHE_BREAKPOINTS,
): void {
  let excess = countChatBreakpoints(body) - limit;
  if (excess <= 0) return;
  if (Array.isArray(body.messages)) {
    excess = stripExcessFromMessages(body.messages, excess);
  }
  if (excess > 0 && Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (excess <= 0) break;
      if (isRecord(tool) && tool.cache_control != null) {
        delete tool.cache_control;
        excess--;
      }
    }
  }
}

/**
 * Locate conversation turn-boundary indexes eligible for prefix caching:
 * each `user` message and the final `tool` message of each contiguous tool-result round.
 */
function findCacheableTurnBoundaries(
  messages: Record<string, unknown>[],
): number[] {
  const indexes: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const role = messages[i]?.role;
    if (role === "user") {
      indexes.push(i);
    } else if (role === "tool" && messages[i + 1]?.role !== "tool") {
      indexes.push(i);
    }
  }
  return indexes;
}

/**
 * Inject Anthropic-style `cache_control` breakpoints into an OpenAI Chat Completions payload
 * when targeting Claude models via OpenAI-compatible gateways (Neon AI Gateway, OpenRouter,
 * LiteLLM, Vercel AI Gateway). Strictly no-op for non-Claude models or when disabled.
 */
export function applyOpenAIChatClaudePromptCaching(
  body: Record<string, unknown>,
  modelId: string,
  provider: OcxProviderConfig,
  cacheRetention?: "none" | "short" | "long",
): void {
  if (!isClaudeChatModel(modelId)) return;
  if (provider.compat?.claudePromptCaching === false) return;
  const cc = resolveOpenAIChatCacheControl(cacheRetention);
  if (!cc) return;

  // Preserve externally placed breakpoints and only enforce Anthropic's 4-breakpoint cap.
  if (countChatBreakpoints(body) > 0) {
    enforceChatCacheControlLimit(body, MAX_CACHE_BREAKPOINTS);
    return;
  }

  let used = 0;

  // 1. Last tool definition (most stable prefix).
  const tools = body.tools;
  if (Array.isArray(tools) && tools.length > 0) {
    const lastIdx = tools.length - 1;
    const lastTool = tools[lastIdx];
    if (isRecord(lastTool)) {
      tools[lastIdx] = { ...lastTool, cache_control: cc };
      used++;
    }
  }
  if (used >= MAX_CACHE_BREAKPOINTS) return;

  const rawMessages = body.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) return;
  const messages = rawMessages.filter(isRecord);

  // 2. Leading system message.
  const systemMsg = messages.find((msg) => msg.role === "system");
  if (systemMsg && attachCacheControlToMessage(systemMsg, cc)) {
    used++;
  }
  if (used >= MAX_CACHE_BREAKPOINTS) return;

  // 3 & 4. Penultimate and last user/tool turn boundaries for multi-turn & tool-loop cache hits.
  const boundaries = findCacheableTurnBoundaries(messages);
  const targets =
    boundaries.length >= 2
      ? [boundaries[boundaries.length - 2]!, boundaries[boundaries.length - 1]!]
      : boundaries.length === 1
        ? [boundaries[0]!]
        : [];

  for (const idx of targets) {
    if (used >= MAX_CACHE_BREAKPOINTS) break;
    if (attachCacheControlToMessage(messages[idx]!, cc)) {
      used++;
    }
  }
}

function firstNonNegativeNumber(
  values: readonly unknown[],
): number | undefined {
  let zeroSeen = false;
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      continue;
    if (value > 0) return value;
    zeroSeen = true;
  }
  return zeroSeen ? 0 : undefined;
}

/**
 * Extract canonical inclusive `OcxUsage` from an OpenAI Chat Completions `usage` object,
 * supporting both OpenAI `prompt_tokens_details` and Anthropic-style cache token fields
 * returned by OpenAI-compatible gateways for Claude models.
 */
export function usageFromOpenAIChat(
  usage: Record<string, unknown> | undefined,
): OcxUsage | undefined {
  if (!usage) return undefined;
  const promptDetails = isRecord(usage.prompt_tokens_details)
    ? usage.prompt_tokens_details
    : undefined;
  const completionDetails = isRecord(usage.completion_tokens_details)
    ? usage.completion_tokens_details
    : undefined;

  const rawPromptTokens =
    typeof usage.prompt_tokens === "number" &&
    Number.isFinite(usage.prompt_tokens)
      ? usage.prompt_tokens
      : 0;
  const outputTokens =
    typeof usage.completion_tokens === "number" &&
    Number.isFinite(usage.completion_tokens)
      ? usage.completion_tokens
      : 0;

  const cacheRead = firstNonNegativeNumber([
    promptDetails?.cached_tokens,
    usage.cache_read_input_tokens,
  ]);
  const cacheWrite = firstNonNegativeNumber([
    promptDetails?.cache_write_tokens,
    promptDetails?.cache_creation_tokens,
    usage.cache_creation_input_tokens,
  ]);
  const reasoningTokens = firstNonNegativeNumber([
    completionDetails?.reasoning_tokens,
  ]);

  // OpenAI prompt_tokens is normally inclusive of cached tokens, but some gateways copy
  // Anthropic's exclusive input_tokens verbatim. Normalize to the canonical inclusive total
  // when cache read + write exceeds prompt_tokens so downstream anthropicUsage() never clamps.
  const cacheTotal = (cacheRead ?? 0) + (cacheWrite ?? 0);
  const inputTokens =
    cacheTotal > rawPromptTokens
      ? rawPromptTokens + cacheTotal
      : rawPromptTokens;
  const includeCacheReadSplit =
    cacheRead !== undefined &&
    (cacheWrite !== undefined ||
      typeof usage.cache_read_input_tokens === "number");

  return {
    inputTokens,
    outputTokens,
    ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
    ...(includeCacheReadSplit ? { cacheReadInputTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined
      ? { cacheCreationInputTokens: cacheWrite }
      : {}),
    ...(reasoningTokens !== undefined
      ? { reasoningOutputTokens: reasoningTokens }
      : {}),
  };
}
