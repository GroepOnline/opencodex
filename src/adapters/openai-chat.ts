import type {
  AdapterRateLimitInfo,
  AdapterRequest,
  ProviderAdapter,
} from "./base";
import { parseOpenAIRateLimit } from "../availability/rate-limit-parse";
import type {
  AdapterEvent,
  OcxAssistantMessage,
  OcxContentPart,
  OcxMessage,
  OcxParsedRequest,
  OcxProviderConfig,
  OcxTextContent,
  OcxThinkingContent,
  OcxToolCall,
  OcxUsage,
} from "../types";
import { modelInList, namespacedToolName } from "../types";
import { mapReasoningEffort, modelRecordValue } from "../reasoning-effort";
import { debugDroppedFrame, debugProviderDiagnostic } from "../lib/debug";
import { isDebugEnabled } from "../lib/debug-settings";
import { readCappedResponseJson } from "../lib/bounded-body";
import { isCyberPolicyCode } from "../lib/errors";
import {
  createServerSentEventParser,
  jsonDataPayloads,
  MAX_SSE_FRAME_LENGTH,
  SseFrameTooLargeError,
} from "../lib/sse-decoder";
import { contentPartsToText } from "./image";
import { neutralizeIdentity } from "./identity";
import {
  buildNonOpenAIToolCatalogNudgeForTools,
  shouldInjectNonOpenAIToolCatalogNudge,
} from "./tool-catalog-nudge";
import {
  openRouterProviderPayload,
  resolveOpenRouterRouting,
} from "../providers/openrouter-routing";
import { resolveProviderCompat } from "../providers/compat";
import { encodeChatToolNames } from "./openai-chat-tool-names";
import {
  applyOpenAIChatClaudePromptCaching,
  usageFromOpenAIChat,
} from "./openai-chat-cache";
import {
  chatStreamErrorEvent,
  formatOpenAIChatErrorBody,
} from "./openai-chat-errors";
import {
  toolChoiceToChatFormat,
  toolsToChatFormatForProvider,
} from "./openai-chat-tools";
export { formatOpenAIChatErrorBody, usageFromOpenAIChat };

// Providers may opt into stripping one trailing "[...]" group from the wire model id.
// Z.AI needs this because its OpenAI path rejects glm-5.2[1m] with 400 code 1211;
// unflagged OpenAI-compatible providers and the Anthropic adapter keep ids verbatim.
export function stripBracketedModelSuffix(modelId: string): string {
  // Linear scan (CodeQL polynomial-redos): find the last "[..." group that closes
  // at the end (modulo trailing whitespace) without an inner "]".
  let end = modelId.length;
  while (end > 0 && /\s/.test(modelId[end - 1])) end--;
  if (end === 0 || modelId[end - 1] !== "]") return modelId;
  let open = end - 2;
  while (open >= 0 && modelId[open] !== "]" && modelId[open] !== "[") open--;
  if (open < 0 || modelId[open] !== "[") return modelId;
  return modelId.slice(0, open);
}

function developerSystemText(message: OcxMessage): string | undefined {
  if (message.role !== "developer") return undefined;
  if (typeof message.content === "string") return message.content;
  if (message.content.some((part) => part.type === "image")) return undefined;
  return message.content.map((part) => (part as OcxTextContent).text).join("");
}

function messagesToChatFormat(
  parsed: OcxParsedRequest,
  provider: OcxProviderConfig,
): unknown[] {
  const out: unknown[] = [];
  const { context, options } = parsed;

  // 260718 dangling tool_calls hardening (devlog/_plan/260718_dangling_toolcall_hardening):
  // strict chat providers (Kimi/Moonshot) 400 when an assistant tool_call is not answered
  // immediately by role:"tool" messages. Repair order: (1) reattach a real result to its
  // original call (barrier messages are DEFERRED until the open tool round closes),
  // (2) synthesize an explicit unavailable-result only when no real result exists,
  // (3) manufacture an orphan assistant call only when no call occurrence matches at all.
  // Occurrences are kept as an ordered list (never a Map) so duplicated ids survive.
  interface PendingToolCall {
    id: string;
    name: string;
  }
  let pendingToolCalls: PendingToolCall[] = [];
  let deferredBarrierMessages: unknown[] = [];
  let mintedIdSeq = 0;
  const seenWireCallIds = new Set<string>();

  const mintCallId = (): string => {
    let id = "";
    do {
      id = `call_ocx_minted_${++mintedIdSeq}`;
    } while (seenWireCallIds.has(id));
    seenWireCallIds.add(id);
    return id;
  };

  const releaseDeferredBarriers = (): void => {
    if (deferredBarrierMessages.length === 0) return;
    out.push(...deferredBarrierMessages);
    deferredBarrierMessages = [];
  };

  // Close an unresolved tool round with explicit unavailable-result messages. The wording
  // must not claim interruption, success, failure, or user intent: execution status is
  // UNKNOWN, and for user-input tools this must not read as an answer.
  const flushPendingToolCalls = (): void => {
    if (pendingToolCalls.length === 0) return;
    for (const call of pendingToolCalls) {
      out.push({
        role: "tool",
        tool_call_id: call.id,
        content: `[ocx] no tool result was recorded for "${call.name}"; execution status unknown — do not treat this as success, failure, or user-provided input.`,
      });
    }
    pendingToolCalls = [];
    releaseDeferredBarriers();
  };

  const toolCatalogNudge = shouldInjectNonOpenAIToolCatalogNudge(provider)
    ? buildNonOpenAIToolCatalogNudgeForTools(context.tools, options.toolChoice)
    : undefined;
  // Chat templates used by LM Studio, llama.cpp, and other strict OpenAI-compatible
  // backends require every system instruction to precede conversation history. Codex can
  // append developer reminders after user turns, so fold text-only developer messages into
  // the single leading system message instead of emitting role:"system" in place. Developer
  // messages with images cannot be represented as system content and remain user-compatible
  // vision messages at their original position below.
  const developerSystemParts = context.messages
    .map(developerSystemText)
    .filter((part): part is string => part !== undefined && part.length > 0);
  const systemParts = [
    ...(context.systemPrompt ?? []),
    ...developerSystemParts,
    ...(toolCatalogNudge ? [toolCatalogNudge] : []),
  ];
  if (systemParts.length > 0) {
    // Codex sends its GPT-5 identity prompt for EVERY model (the per-model catalog
    // base_instructions is ignored at request time). Neutralize that one identity line
    // so routed, non-OpenAI models don't misreport themselves as GPT-5 / OpenAI — without
    // leaking the proxy identity into the payload.
    const sys = neutralizeIdentity(systemParts.join("\n\n"));
    out.push({ role: "system", content: sys });
  }

  for (const msg of context.messages) {
    switch (msg.role) {
      case "user":
      case "developer": {
        const parts =
          typeof msg.content === "string"
            ? undefined
            : (msg.content as OcxContentPart[]);
        const hasImages = parts?.some((p) => p.type === "image") ?? false;
        if (msg.role === "developer" && !hasImages) break;
        let chatMsg: Record<string, unknown>;
        if (typeof msg.content === "string") {
          chatMsg = { role: "user", content: msg.content };
        } else {
          if (!hasImages) {
            chatMsg = {
              role: "user",
              content: parts!.map((p) => (p as OcxTextContent).text).join(""),
            };
          } else {
            // Vision: chat-completions content-parts array. Images are only valid on the user role,
            // and the data URL goes straight into image_url.url (never the token-exploding text path).
            const chatParts = parts!.map((p) =>
              p.type === "image"
                ? {
                    type: "image_url",
                    image_url: {
                      url: p.imageUrl,
                      ...(p.detail ? { detail: p.detail } : {}),
                    },
                  }
                : { type: "text", text: (p as OcxTextContent).text },
            );
            chatMsg = { role: "user", content: chatParts };
          }
        }
        // A barrier must not split an open tool round: defer it until the round closes
        // (real result arrives) or the round is synthesized shut.
        if (pendingToolCalls.length > 0) deferredBarrierMessages.push(chatMsg);
        else out.push(chatMsg);
        break;
      }
      case "assistant": {
        const aMsg = msg as OcxAssistantMessage;
        const textParts = aMsg.content.filter(
          (p) => p.type === "text",
        ) as OcxTextContent[];
        const thinkingParts = aMsg.content.filter(
          (p) => p.type === "thinking",
        ) as OcxThinkingContent[];
        const toolCalls = aMsg.content.filter(
          (p) => p.type === "toolCall",
        ) as OcxToolCall[];
        const chatMsg: Record<string, unknown> = { role: "assistant" };
        if (textParts.length > 0) {
          chatMsg.content = textParts.map((p) => p.text).join("");
        }
        const reasoningContent = thinkingParts.map((p) => p.thinking).join("");
        if (
          reasoningContent.length > 0 &&
          modelInList(provider.preserveReasoningContentModels, parsed.modelId)
        ) {
          chatMsg.reasoning_content = reasoningContent;
        }
        // Skip empty assistant messages: chat APIs like DeepSeek reject an assistant message
        // with neither content, tool calls, nor a provider-supported reasoning_content field.
        if (
          chatMsg.content === undefined &&
          toolCalls.length === 0 &&
          chatMsg.reasoning_content === undefined
        )
          break;
        // A new assistant starts while a previous round is still open: close the previous
        // round synthetically first so its tool_calls are never left dangling.
        flushPendingToolCalls();
        const wireToolCalls = toolCalls.map((tc) => {
          let id = tc.id;
          if (!id) id = mintCallId();
          else seenWireCallIds.add(id);
          return { tc, id };
        });
        if (wireToolCalls.length > 0) {
          chatMsg.tool_calls = wireToolCalls.map(({ tc, id }) => ({
            id,
            type: "function",
            function: {
              name: namespacedToolName(tc.namespace, tc.name),
              arguments: JSON.stringify(tc.arguments),
            },
          }));
          // "" instead of null: strict validators (xAI: "Each message must have at least one
          // content element", langchain#34140) reject content-less assistant history entries.
          if (!chatMsg.content) chatMsg.content = "";
        }
        if (
          chatMsg.reasoning_content !== undefined &&
          chatMsg.content === undefined &&
          chatMsg.tool_calls === undefined
        ) {
          chatMsg.content = "";
        }
        out.push(chatMsg);
        pendingToolCalls = wireToolCalls.map(({ tc, id }) => ({
          id,
          name: namespacedToolName(tc.namespace, tc.name),
        }));
        break;
      }
      case "toolResult": {
        let toolCallId = msg.toolCallId;
        const matchIdx = toolCallId
          ? pendingToolCalls.findIndex((c) => c.id === toolCallId)
          : -1;
        if (matchIdx >= 0 && toolCallId) {
          // Real result reattached to its original call. Barriers were deferred, so the
          // tool message lands immediately inside the open round.
          out.push({
            role: "tool",
            tool_call_id: toolCallId,
            content: contentPartsToText(msg.content),
          });
          pendingToolCalls.splice(matchIdx, 1);
          if (pendingToolCalls.length === 0) releaseDeferredBarriers();
        } else {
          if (!toolCallId) toolCallId = `call_orphan_${out.length}`;
          // No matching call in the open round. Close any unresolved round first so the
          // synthesized orphan pair never splits it, then keep the historical repair:
          // WS turns can arrive with only tool outputs; chat-completions providers reject a bare
          // role:"tool" message unless an assistant tool_call with the same id immediately precedes it.
          flushPendingToolCalls();
          const name = namespacedToolName(
            msg.toolNamespace,
            safeToolName(msg.toolName),
          );
          out.push({
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: toolCallId,
                type: "function",
                function: { name, arguments: "{}" },
              },
            ],
          });
          seenWireCallIds.add(toolCallId);
          out.push({
            role: "tool",
            tool_call_id: toolCallId,
            content: contentPartsToText(msg.content),
          });
        }
        break;
      }
    }
  }

  // Trailing dangle: a turn interrupted after the assistant requested tools leaves the
  // round open; close it synthetically (then release any deferred barriers in order).
  flushPendingToolCalls();
  releaseDeferredBarriers();
  return out;
}

function safeToolName(name: string | undefined): string {
  // Encoding happens with the full request name set, so it remains reversible.
  return name && name.trim().length > 0 ? name : "tool_result";
}

function resolveMaxTokens(
  provider: OcxProviderConfig,
  parsed: OcxParsedRequest,
): number | undefined {
  return (
    parsed.options.maxOutputTokens ??
    modelRecordValue(provider.modelMaxOutputTokens, parsed.modelId) ??
    provider.defaultMaxOutputTokens
  );
}

function hasHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string,
): boolean {
  if (!headers) return false;
  const needle = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === needle);
}

function thinkingBudgetForEffort(
  parsed: OcxParsedRequest,
  reasoningEffort: string,
  maxOutputTokens?: number,
): number | undefined {
  if (parsed.options.reasoning === "minimal") return 0;
  const maxBudget = maxOutputTokens ?? 32768;
  const fractions: Record<string, number> = {
    low: 0.2,
    medium: 0.5,
    high: 0.75,
    xhigh: 0.9,
    max: 1.0,
  };
  const fraction = fractions[reasoningEffort];
  return fraction === undefined
    ? undefined
    : Math.max(1, Math.floor(maxBudget * fraction));
}

function applyCompatThinkingFormat(
  body: Record<string, unknown>,
  format: ReturnType<typeof resolveProviderCompat>["thinkingFormat"],
  reasoningEffort: string,
  parsed: OcxParsedRequest,
  maxTokens: number | undefined,
  setLog: (log: AdapterRequest["reasoningLog"]) => void,
): void {
  switch (format) {
    case "thinking-budget": {
      const budget = thinkingBudgetForEffort(
        parsed,
        reasoningEffort,
        maxTokens,
      );
      if (budget === undefined) return;
      body.thinking_budget = budget;
      setLog({
        effectiveEffort:
          parsed.options.reasoning === "minimal" ? "minimal" : reasoningEffort,
        wireField: "thinking_budget",
        wireValue: budget,
      });
      return;
    }
    case "thinking-type": {
      const enabled =
        parsed.options.reasoning !== "minimal" &&
        reasoningEffort !== "disabled";
      const type = enabled
        ? reasoningEffort === "adaptive"
          ? "adaptive"
          : "enabled"
        : "disabled";
      body.thinking = { type };
      setLog({
        effectiveEffort: type,
        wireField: "thinking.type",
        wireValue: type,
      });
      return;
    }
    case "qwen": {
      const enable =
        parsed.options.reasoning !== "minimal" &&
        reasoningEffort !== "disabled";
      body.enable_thinking = enable;
      setLog({
        effectiveEffort: enable ? reasoningEffort : "disabled",
        wireField: "enable_thinking",
        wireValue: enable,
      });
      return;
    }
    case "openrouter": {
      body.reasoning = { effort: reasoningEffort };
      setLog({
        effectiveEffort: reasoningEffort,
        wireField: "reasoning.effort",
        wireValue: reasoningEffort,
      });
      return;
    }
    case "openai":
    default: {
      body.reasoning_effort = reasoningEffort;
      setLog({
        effectiveEffort: reasoningEffort,
        wireField: "reasoning_effort",
        wireValue: reasoningEffort,
      });
    }
  }
}

/** Terminal `done` event for a chat-completions stream, mapping finish_reason to a stop reason. */
function chatDoneEvent(
  usage: OcxUsage | undefined,
  finishReason: string | undefined,
): AdapterEvent {
  const stopReason =
    finishReason === "length"
      ? "max_tokens"
      : finishReason === "content_filter"
        ? "content_filter"
        : undefined;
  return { type: "done", usage, ...(stopReason ? { stopReason } : {}) };
}

/** Text and reasoning deltas carried by one chat-completions choice delta. */
function chatDeltaContentEvents(
  delta: Record<string, unknown>,
): AdapterEvent[] {
  const events: AdapterEvent[] = [];
  if (
    typeof delta.reasoning_content === "string" &&
    delta.reasoning_content.length > 0
  ) {
    events.push({ type: "reasoning_raw_delta", text: delta.reasoning_content });
  }
  if (typeof delta.content === "string" && delta.content.length > 0) {
    events.push({ type: "text_delta", text: delta.content });
  }
  return events;
}

interface PendingChatToolCall {
  key: string;
  id: string;
  name: string;
  args: string;
}
type ChatToolCallDelta = {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
};

/**
 * Merge streamed tool-call deltas into the pending calls. Keyed by `index` (OpenAI wire
 * standard), falling back to `id`, falling back to the last-seen call for providers that omit
 * both on continuation chunks.
 */
function accumulateChatToolCalls(
  pending: PendingChatToolCall[],
  toolCalls: ChatToolCallDelta[],
): void {
  for (const tc of toolCalls) {
    const key =
      typeof tc.index === "number"
        ? `i:${tc.index}`
        : tc.id
          ? `id:${tc.id}`
          : pending[pending.length - 1]?.key;
    let call =
      key !== undefined ? pending.find((c) => c.key === key) : undefined;
    // Mixed keying rescue: a call opened under an index key must still absorb an id-only
    // continuation for the same provider id (and vice versa) instead of splitting into two
    // calls that share one call_id downstream.
    if (!call && tc.id) call = pending.find((c) => c.id === tc.id);
    if (!call) {
      call = {
        key: key ?? `seq:${pending.length}`,
        id: "",
        name: "",
        args: "",
      };
      pending.push(call);
    }
    if (tc.id && !call.id) call.id = tc.id;
    if (tc.function?.name && !call.name) call.name = tc.function.name;
    if (tc.function?.arguments) call.args += tc.function.arguments;
  }
}

export function createOpenAIChatAdapter(
  provider: OcxProviderConfig,
  cacheRetention?: "none" | "short" | "long",
): ProviderAdapter {
  // resolveAdapter creates one adapter per request, as for Google/Kiro codecs.
  let restoreToolName = (name: string): string => name;
  return {
    name: "openai-chat",

    formatErrorBody: formatOpenAIChatErrorBody,

    buildRequest(parsed: OcxParsedRequest) {
      const hasCredential =
        typeof provider.apiKey === "string" &&
        provider.apiKey.trim().length > 0;
      if (
        (provider.authMode === "key" || provider.authMode === "oauth") &&
        !provider.keyOptional &&
        !hasCredential
      ) {
        throw new Error(
          `${provider.adapter} requires a non-empty credential (authMode: ${provider.authMode})`,
        );
      }

      const messages = messagesToChatFormat(parsed, provider);
      const tools = toolsToChatFormatForProvider(parsed, provider);
      const toolChoice = toolChoiceToChatFormat(
        parsed.options.toolChoice,
        parsed.context.tools,
      );
      restoreToolName = encodeChatToolNames(messages, tools, toolChoice);

      const body: Record<string, unknown> = {
        model: provider.modelSuffixBracketStrip
          ? stripBracketedModelSuffix(parsed.modelId)
          : parsed.modelId,
        messages,
        stream: parsed.stream,
      };
      if (modelInList(provider.reasoningSplitModels, parsed.modelId))
        body.reasoning_split = true;
      const maxTokens = resolveMaxTokens(provider, parsed);
      const compat = resolveProviderCompat(provider.compat);
      const openRouterRouting = resolveOpenRouterRouting(
        provider,
        parsed.modelId,
      );
      if (openRouterRouting)
        body.provider = openRouterProviderPayload(openRouterRouting);
      if (tools) body.tools = tools;
      if (tools && toolChoice !== undefined) {
        body.tool_choice = modelInList(
          provider.autoToolChoiceOnlyModels,
          parsed.modelId,
        )
          ? toolChoice === "none"
            ? "none"
            : "auto"
          : toolChoice;
      }
      if (maxTokens !== undefined) body[compat.maxTokensField] = maxTokens;
      if (
        parsed.options.temperature !== undefined &&
        !modelInList(provider.noTemperatureModels, parsed.modelId)
      ) {
        body.temperature = parsed.options.temperature;
      }
      if (
        parsed.options.topP !== undefined &&
        !modelInList(provider.noTopPModels, parsed.modelId)
      ) {
        body.top_p = parsed.options.topP;
      }
      if (parsed.options.stopSequences !== undefined)
        body.stop = parsed.options.stopSequences;
      const reasoningEffort = mapReasoningEffort(
        provider,
        parsed.modelId,
        parsed.options.reasoning,
      );
      let reasoningLog: AdapterRequest["reasoningLog"];
      if (reasoningEffort !== undefined) {
        if (modelInList(provider.thinkingBudgetModels, parsed.modelId)) {
          const budget = thinkingBudgetForEffort(
            parsed,
            reasoningEffort,
            maxTokens,
          );
          if (budget !== undefined) {
            body.thinking_budget = budget;
            reasoningLog = {
              effectiveEffort:
                parsed.options.reasoning === "minimal"
                  ? "minimal"
                  : reasoningEffort,
              wireField: "thinking_budget",
              wireValue: budget,
            };
          }
        } else if (modelInList(provider.thinkingToggleModels, parsed.modelId)) {
          // Vendor thinking-toggle wire: the mapped value is sent as `thinking: {type}` because
          // these models ignore/reject reasoning_effort. Most use enabled/disabled; MiniMax-M3
          // uses adaptive/disabled.
          if (
            reasoningEffort === "enabled" ||
            reasoningEffort === "disabled" ||
            reasoningEffort === "adaptive"
          ) {
            body.thinking = { type: reasoningEffort };
            reasoningLog = {
              effectiveEffort: reasoningEffort,
              wireField: "thinking.type",
              wireValue: reasoningEffort,
            };
          }
        } else {
          // Provider-wide compat.thinkingFormat only applies when no per-model list matched.
          applyCompatThinkingFormat(
            body,
            compat.thinkingFormat,
            reasoningEffort,
            parsed,
            maxTokens,
            (log) => {
              reasoningLog = log;
            },
          );
        }
      }
      if (
        parsed.options.presencePenalty !== undefined &&
        !modelInList(provider.noPenaltyModels, parsed.modelId)
      ) {
        body.presence_penalty = parsed.options.presencePenalty;
      }
      if (
        parsed.options.frequencyPenalty !== undefined &&
        !modelInList(provider.noPenaltyModels, parsed.modelId)
      ) {
        body.frequency_penalty = parsed.options.frequencyPenalty;
      }
      // prompt_cache_key is an OpenAI-specific chat extension; strict backends (Groq,
      // Cerebras, etc.) reject unknown fields. Only forward when the provider opts in
      // via promptCacheKey OR compat.sessionAffinity === "prompt-cache-key".
      const forwardPromptCacheKey =
        provider.promptCacheKey === true ||
        (provider.promptCacheKey !== false &&
          compat.sessionAffinity === "prompt-cache-key");
      if (
        forwardPromptCacheKey &&
        parsed.options.promptCacheKey !== undefined
      ) {
        body.prompt_cache_key = parsed.options.promptCacheKey;
      }

      if (tools && provider.omitParallelToolCalls !== true) {
        // Default-ON for chat-completions providers (user decision 260709): the buffered
        // parser assembles multi-call streams safely, so `parallelToolCalls: false` is the
        // only per-provider opt-out; Codex's request bit can still force false per request.
        // Rationale + provider evidence: devlog/_plan/260709_parallel_tool_calls.
        body.parallel_tool_calls =
          provider.parallelToolCalls === false
            ? false
            : parsed.options.parallelToolCalls !== false;
      }
      if (parsed.stream) {
        body.stream_options = { include_usage: true };
      }
      applyOpenAIChatClaudePromptCaching(
        body,
        parsed.modelId,
        provider,
        cacheRetention,
      );

      const url = `${provider.baseUrl}/chat/completions`;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      // Precedence preserved from pre-#128 behavior: apiKey Authorization first, then
      // provider.headers may override (user/registry-configured headers win). Registry
      // staticHeaders (e.g. opencode-free x-opencode-client) flow in via derive.ts and
      // never carry Authorization, so keyless providers are unaffected.
      if (hasCredential) headers["Authorization"] = `Bearer ${provider.apiKey}`;
      if (provider.headers) Object.assign(headers, provider.headers);
      if (
        compat.sessionAffinity === "x-session-id" &&
        parsed.options.promptCacheKey &&
        !hasHeaderCaseInsensitive(headers, "x-session-id")
      ) {
        headers["X-Session-Id"] = parsed.options.promptCacheKey;
      }

      const bodyJson = JSON.stringify(body);
      // Never log pathname/query — tenant-scoped hosts (e.g. Cloudflare
      // /accounts/<account_id>/ai/v1) would otherwise leak account identifiers (#452).
      if (isDebugEnabled()) {
        let host = "upstream";
        try {
          host = new URL(url).host;
        } catch {
          /* keep fallback */
        }
        debugProviderDiagnostic("openai-chat", "request", {
          host,
          model: body.model,
          stream: parsed.stream,
          messageCount: Array.isArray(messages) ? messages.length : 0,
          toolCount: Array.isArray(tools) ? tools.length : 0,
          hasCredential,
          bodyBytes: new TextEncoder().encode(bodyJson).length,
        });
      }

      return {
        url,
        method: "POST",
        headers,
        body: bodyJson,
        ...(reasoningLog ? { reasoningLog } : {}),
      };
    },

    async *parseStream(response: Response): AsyncGenerator<AdapterEvent> {
      if (!response.body) {
        yield { type: "error", message: "No response body" };
        return;
      }

      const reader = response.body.getReader();
      // Upstreams that omit the blank line between `data:` events still stream in real time:
      // each complete JSON payload dispatches as soon as its line ends.
      const parser = createServerSentEventParser({
        maxFrameLength: MAX_SSE_FRAME_LENGTH,
        dispatchCompleteJsonData: true,
      });
      // Streamed tool calls are BUFFERED until a terminal signal, then flushed as atomic
      // start/delta/end sequences. The bridge treats text/reasoning deltas as barriers that
      // close an open tool-call item (bridge.ts closeCurrentToolCall on text_delta), so
      // emitting calls incrementally would orphan later argument deltas whenever a provider
      // interleaves content — and parallel tool calls (multiple ids, index-keyed continuation
      // chunks, whole-chunk calls) cannot be represented live without overlapping sequences.
      const pendingToolCalls: PendingChatToolCall[] = [];
      let toolCallSeq = 0;
      const flushToolCalls = function* (): Generator<AdapterEvent> {
        for (const call of pendingToolCalls) {
          if (!call.id) call.id = `call_${++toolCallSeq}`;
          yield {
            type: "tool_call_start",
            id: call.id,
            name: restoreToolName(call.name),
          };
          if (call.args.length > 0)
            yield { type: "tool_call_delta", arguments: call.args };
          yield { type: "tool_call_end" };
        }
        pendingToolCalls.length = 0;
      };
      let pendingUsage: OcxUsage | undefined;
      // Track terminal signals so a socket EOF without any terminator can fail closed instead of
      // being reported as a clean completion (silent truncation). A graceful close is either an
      // explicit `[DONE]` sentinel OR a chunk carrying a non-null `finish_reason` (some
      // OpenAI-compatible providers omit `[DONE]` but do send finish_reason).
      let finishReason: string | undefined;

      // Single per-payload handler shared by the streaming loop and the EOF residual-frame flush,
      // so a final frame is parsed identically wherever it lands (no duplicated, drift-prone
      // parsing). Yields adapter events and returns "terminate" for a terminal frame ([DONE] /
      // error) that must end the stream, or "continue" otherwise. Mutates the closure's
      // terminal-signal state.
      const handleDataPayload = function* (
        data: string,
      ): Generator<AdapterEvent, "continue" | "terminate"> {
        const payload = data.trim();
        if (!payload) return "continue";
        if (payload === "[DONE]") {
          yield* flushToolCalls();
          yield chatDoneEvent(pendingUsage, finishReason);
          return "terminate";
        }

        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          debugDroppedFrame("openai-chat", payload);
          yield { type: "error", message: "malformed upstream SSE data frame" };
          return "terminate";
        }

        // A 200/OK chat-completions stream may carry an inline provider error envelope
        // instead of a clean [DONE]. Surface it as a terminal error so the bridge emits a
        // classified response.failed (bridge case "error") — never a truncated completion.
        if (chunk.error) {
          const errorEvent = chatStreamErrorEvent(chunk.error);
          yield* flushToolCalls();
          yield errorEvent;
          return "terminate";
        }

        if (chunk.usage) {
          // Record usage but keep parsing: some providers send usage and the final content
          // delta in the SAME chunk; a bail here would drop that content. The choices
          // guard below no-ops a usage-only chunk.
          pendingUsage = usageFromOpenAIChat(
            chunk.usage as Record<string, unknown>,
          );
        }

        const choices = chunk.choices as
          | { delta?: Record<string, unknown>; finish_reason?: string }[]
          | undefined;
        const choice = choices?.[0];
        if (!choice) return "continue";
        // Observe the terminator BEFORE the delta guard: a finish-only chunk (finish_reason set,
        // no delta) is a graceful close and must record finishReason even though we skip it below.
        const choiceFinished =
          typeof choice.finish_reason === "string" &&
          choice.finish_reason !== "";
        if (choiceFinished) finishReason = choice.finish_reason;
        if (choice.delta) {
          yield* chatDeltaContentEvents(choice.delta);
          const toolCalls = choice.delta.tool_calls as
            ChatToolCallDelta[] | undefined;
          if (toolCalls) accumulateChatToolCalls(pendingToolCalls, toolCalls);
        }

        // Any non-empty finish_reason ends the generation: flush assembled tool calls as
        // atomic sequences (covers "tool_calls" AND providers that close tool turns with "stop").
        if (choiceFinished) yield* flushToolCalls();
        return "continue";
      };
      const handleEvents = function* (
        events: { data: string }[],
      ): Generator<AdapterEvent, "continue" | "terminate"> {
        for (const event of events) {
          for (const payload of jsonDataPayloads(event.data)) {
            if ((yield* handleDataPayload(payload)) === "terminate")
              return "terminate";
          }
        }
        return "continue";
      };

      try {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if ((yield* handleEvents(parser.push(value))) === "terminate")
              return;
          }

          // Some providers send the terminal `data:` frame (carrying the final delta,
          // finish_reason, and/or usage) WITHOUT a trailing newline or blank line before closing
          // the socket. parser.end() dispatches it through the SAME handler so its
          // content/tool-calls are emitted and its terminal signal observed; otherwise a genuinely
          // complete stream loses its last frame and may be falsely failed below.
          if ((yield* handleEvents(parser.end())) === "terminate") return;
        } catch (err) {
          if (!(err instanceof SseFrameTooLargeError)) throw err;
          yield { type: "error", message: err.message };
          try {
            await reader.cancel();
          } catch {
            /* already closed */
          }
          return;
        }
        yield* flushToolCalls();
        // Reader EOF. A graceful close shows at least one terminal signal: `[DONE]` (returns above),
        // a non-null finish_reason, or a trailing usage chunk (providers emit usage only at
        // end-of-generation). If NONE of those were seen, the stream was cut mid-flight; fail
        // closed so the bridge emits a classified response.failed rather than a silent truncation.
        if (finishReason === undefined && pendingUsage === undefined) {
          debugProviderDiagnostic("openai-chat", "stream-truncated", {
            finishReason: null,
            hadUsage: false,
          });
          yield {
            type: "error",
            message:
              "upstream stream ended without a terminal signal ([DONE] or finish_reason) — possible truncation",
          };
          return;
        }
        // Graceful close that omitted [DONE] but delivered finish_reason and/or final usage.
        yield chatDoneEvent(pendingUsage, finishReason);
      } finally {
        reader.releaseLock();
      }
    },

    async parseResponse(response: Response): Promise<AdapterEvent[]> {
      const json =
        await readCappedResponseJson<Record<string, unknown>>(response);
      if (json.error) {
        const upstreamError = json.error as {
          message?: unknown;
          code?: unknown;
          type?: unknown;
          status?: unknown;
        };
        const message =
          typeof upstreamError.message === "string"
            ? upstreamError.message
            : "upstream error";
        const code =
          typeof upstreamError.code === "string"
            ? upstreamError.code
            : undefined;
        const errorType =
          typeof upstreamError.type === "string"
            ? upstreamError.type
            : undefined;
        const status = isCyberPolicyCode(code)
          ? 400
          : typeof upstreamError.status === "number" &&
              Number.isInteger(upstreamError.status)
            ? upstreamError.status
            : undefined;
        return [
          {
            type: "error",
            message,
            ...(code !== undefined ? { code } : {}),
            ...(errorType !== undefined ? { errorType } : {}),
            ...(status !== undefined ? { status } : {}),
          },
        ];
      }

      const events: AdapterEvent[] = [];
      const choices = json.choices as
        { message?: Record<string, unknown> }[] | undefined;
      if (
        !Array.isArray(choices) ||
        choices.length === 0 ||
        !choices[0].message
      ) {
        return [
          { type: "error", message: "upstream response contained no choices" },
        ];
      }

      const msg = choices[0].message;
      if (
        typeof msg.reasoning_content === "string" &&
        msg.reasoning_content.length > 0
      ) {
        events.push({
          type: "reasoning_raw_delta",
          text: msg.reasoning_content,
        });
      }
      if (typeof msg.content === "string") {
        events.push({ type: "text_delta", text: msg.content });
      }
      const toolCalls = msg.tool_calls as
        | { id: string; function: { name: string; arguments: string } }[]
        | undefined;
      if (toolCalls) {
        for (const tc of toolCalls) {
          events.push({
            type: "tool_call_start",
            id: tc.id,
            name: restoreToolName(tc.function.name),
          });
          events.push({
            type: "tool_call_delta",
            arguments: tc.function.arguments,
          });
          events.push({ type: "tool_call_end" });
        }
      }
      const usage = json.usage as Record<string, unknown> | undefined;
      events.push({
        type: "done",
        usage: usageFromOpenAIChat(usage),
      });
      return events;
    },

    // Fase C: teach the failover core OpenAI-style rate-limit signaling (x-ratelimit-* + retry-after).
    rateLimitFromHeaders(
      status: number,
      headers: Headers,
    ): AdapterRateLimitInfo | null {
      return parseOpenAIRateLimit(status, headers);
    },
  };
}
