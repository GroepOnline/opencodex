/**
 * Thinking and raw-reasoning extraction for sidecar bridge loop replays.
 */
import type { AdapterEvent, OcxThinkingContent } from "../types";

/**
 * Collect the thinking blocks that preceded a sidecar tool call in this iteration's events, so the
 * replayed assistant turn can carry them. Anthropic extended thinking REQUIRES the assistant
 * message that contains tool_use to start with its signed thinking/redacted_thinking blocks —
 * replaying a bare toolCall 400s ("Expected `thinking` or `redacted_thinking`, but found
 * `tool_use`"). The signature validity gate stays in the anthropic adapter; other adapters
 * ignore or serialize the part harmlessly.
 *
 * Each signed block keeps its OWN signature and text: a signature authenticates the exact block
 * it closed, so flattening two blocks under the last signature 400s on replay.
 *
 * Raw reasoning (`reasoning_raw_delta`, what OpenAI-compatible providers emit instead of signed
 * thinking) accumulates into a SEPARATE UNSIGNED part. It must never join a signed block: the
 * anthropic serializer skips signature-less parts, while openai-chat serializes their text as
 * `reasoning_content` — which DeepSeek V4 thinking mode requires back alongside the replayed
 * tool_calls, and whose absence ended the turn as a provider 400 (issue #688).
 *
 * This assumes raw reasoning never interleaves INSIDE an unfinished signed block: Anthropic-family
 * adapters emit thinking_delta/signature and OpenAI-compatible ones emit reasoning_raw_delta, and
 * the two never share a stream. Honoring a genuinely mixed stream would need per-segment state,
 * not another accumulator.
 */
export function extractIterationThinking(
  events: AdapterEvent[],
): OcxThinkingContent[] {
  const parts: OcxThinkingContent[] = [];
  let thinking = "";
  let signature: string | undefined;
  let rawReasoning = "";

  const flushVisible = (): void => {
    if (!thinking && !signature) return;
    parts.push({
      type: "thinking",
      thinking,
      ...(signature ? { signature } : {}),
    });
    thinking = "";
    signature = undefined;
  };
  const flushRaw = (): void => {
    if (!rawReasoning) return;
    parts.push({ type: "thinking", thinking: rawReasoning });
    rawReasoning = "";
  };

  for (const e of events) {
    if (e.type === "thinking_delta") {
      flushRaw();
      thinking += e.thinking;
    } else if (e.type === "reasoning_raw_delta") {
      flushVisible();
      rawReasoning += e.text;
    } else if (e.type === "thinking_signature") {
      signature = e.signature;
      flushVisible();
    } else if (e.type === "redacted_thinking") {
      flushVisible();
      flushRaw();
      parts.push({ type: "thinking", thinking: "", redacted: [e.data] });
    }
  }
  flushVisible();
  flushRaw();
  return parts;
}
