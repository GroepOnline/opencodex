import type { AdapterEvent, OcxParsedRequest } from "../types";
import type { UpstreamAttemptBudget } from "../lib/upstream-attempt-budget";
import type { PromptCacheRequestObservation } from "../prompt-cache/observability";

/** Metadata about the caller's incoming request, for auth-forwarding adapters. */
export interface IncomingMeta {
  headers: Headers;
  abortSignal?: AbortSignal;
  /** Shared physical-send budget for this client request. */
  attemptBudget?: UpstreamAttemptBudget;
  /**
   * Image-normalization ladder bias for upstream-413 tightened retries: every image
   * starts one tier lower (devlog/260714_image_normalization_pipeline/030). Only the
   * anthropic adapter consumes it; others ignore it.
   */
  imageTierBias?: number;
}

/** Normalized usage returned by an adapter after a successful (or partial) upstream response. */
export interface AdapterUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningOutputTokens?: number;
  /** Absolute active-context size after the response, when the provider exposes it. */
  contextTotalTokens?: number;
  totalTokens?: number;
  /** Marks the numbers as display-time estimates rather than provider-reported values. */
  estimated?: boolean;
}

/**
 * Provider-agnostic rate-limit observation parsed from an upstream response.
 * Adapters declare how to read their own provider's rate-limit signaling so the
 * core never hard-codes OpenAI/Anthropic header shapes (decoupling contract).
 */
export interface AdapterRateLimitInfo {
  /** True when the upstream asked the caller to stop and retry later (cooldown trigger). */
  retryable: boolean;
  /** Seconds to wait before retrying, when the provider supplies one (else null). */
  retryAfterSec?: number | null;
  /** Hard spend/quota cap with NO retry-after — must NOT be retried (Anthropic spend cap). */
  hardCap?: boolean;
  /** Transient overload that is safe to fail over (e.g. Anthropic 529). */
  overload?: boolean;
  /** Remaining request/token budget windows, when the provider exposes them. */
  requestsRemaining?: number | null;
  tokensRemaining?: number | null;
}

export interface ProviderAdapter {
  name: string;

  /**
   * Convert an already-read provider HTTP error into client-safe text. This hook must be pure and
   * return fully redacted output: callers may pass untrusted provider headers and payload text.
   */
  formatErrorBody?(
    status: number,
    headers: Headers,
    payloadText: string,
  ): string;

  /**
   * Normalize a provider-specific usage payload into the adapter-agnostic shape the proxy
   * logs and meters. Optional: when omitted, the core falls back to its generic mapping.
   * Keeps per-provider usage quirks (cache token fields, context checkpoints) inside the adapter.
   */
  normalizeUsage?(raw: unknown): AdapterUsage | null;

  /**
   * Parse provider-specific rate-limit signaling from response headers. Optional: when omitted,
   * the core applies a generic `retry-after` / status-code policy. This is the decoupling seam
   * that lets each adapter teach the proxy its own 429/529/cooldown semantics (Fase C).
   */
  rateLimitFromHeaders?(
    status: number,
    headers: Headers,
  ): AdapterRateLimitInfo | null;

  /**
   * Build the upstream request. May be async: adapters that resolve a short-lived credential
   * (e.g. Vertex AI ADC token) return a Promise. Sync adapters return the object directly; callers
   * must `await` the result (awaiting a non-Promise is a no-op).
   */
  buildRequest(
    parsed: OcxParsedRequest,
    incoming?: IncomingMeta,
  ): AdapterRequest | Promise<AdapterRequest>;

  fetchResponse?(
    request: AdapterRequest,
    ctx?: AdapterFetchContext,
  ): Promise<Response>;

  parseStream(response: Response): AsyncGenerator<AdapterEvent>;
  parseResponse?(response: Response): Promise<AdapterEvent[]>;
  runTurn?(
    parsed: OcxParsedRequest,
    incoming: IncomingMeta,
    emit: (event: AdapterEvent) => void,
  ): Promise<void>;
}

export interface AdapterRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  /** Exact reasoning parameter emitted by the adapter, for request-log diagnostics only. */
  reasoningLog?: {
    effectiveEffort: string;
    wireField:
      | "reasoning_effort"
      | "thinking_budget"
      | "thinking.type"
      | "enable_thinking"
      | "reasoning.effort";
    wireValue: string | number | boolean;
  };
  usageLog?: {
    inputTokens?: number;
    estimated?: boolean;
  };
  /** Structural prompt-cache diagnostics derived from the exact outbound body. */
  promptCacheLog?: PromptCacheRequestObservation;
}

export interface AdapterFetchContext {
  /** Remains attached to the returned response body after the response headers arrive. */
  abortSignal?: AbortSignal;
  /** Deadline for receiving response headers on each attempt, not for consuming the response body. */
  timeoutMs?: number;
  /** Return final non-2xx responses untouched so the caller can own the error-body read. */
  returnRawErrors?: boolean;
  /** Let an outer account-pool layer own Antigravity 429 handling without same-account retries. */
  skip429Retry?: boolean;
  /** Whether the upstream response will be consumed as a stream; adapters may select low-latency transport settings. */
  stream?: boolean;
  /** Shared physical-send budget for this client request. */
  attemptBudget?: UpstreamAttemptBudget;
}
