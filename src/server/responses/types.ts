import type { ResponsesTerminalStatus } from "../../bridge";
import type { CodexAuthContext } from "../../codex/auth-context";
import type { UpstreamAttemptBudget } from "../../lib/upstream-attempt-budget";
import type { RouteResult } from "../../router";
import type { OcxConfig, OcxUsage } from "../../types";

export interface ConsumedComboFailure {
  response: Response;
  classificationText: string;
  /** Structured upstream `error.code` when present in the failure body. */
  upstreamCode?: string;
  /** Valid numeric/date value used only for cooldown calculation. */
  retryAfter?: string;
  /** Reserved for 040 usage attribution without adding another body read. */
  usage?: OcxUsage;
}

export interface HandleResponsesOptions {
  forceEmptyResponseId?: boolean;
  abortSignal?: AbortSignal;
  /** One-shot TTFT callback: first non-empty model output observed (WP4). */
  onFirstOutput?: () => void;
  onCodexAuthContextResolved?: (context: CodexAuthContext | undefined) => void;
  recordTerminalOutcomes?: boolean;
  setTerminalOutcomeRecorder?: (
    recorder:
      | ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void)
      | undefined,
  ) => void;
  onNativePassthroughTerminal?: (status: ResponsesTerminalStatus) => void;
  onNativePassthroughCancel?: () => void;
  /**
   * When true, body `prompt_cache_key` is a Claude Desktop shared cache cohort
   * (system/tools hash), not a per-session id — do not use it for Anthropic pool affinity.
   */
  promptCacheKeyIsSharedCohort?: boolean;
  /** Internal recursion guard; callers outside this module must not set it. */
  comboAttempt?: boolean;
  /**
   * Internal: this combo attempt belongs to a provider-fallback hop chain, not to a
   * combo the user configured. Such a hop must otherwise behave exactly like the plain request
   * it replaced, so single-provider behaviour that combos disable on purpose — currently the
   * Anthropic terminal-guard continuation — stays enabled.
   */
  providerFallbackAttempt?: boolean;
  /** Internal combo handoff: allow a later same-provider model after a reset-derived 429/402. */
  deferCodexResetDerivedCooldown?: boolean;
  /** 030-owned handoff when a child consumed the original failure under bounds. */
  onConsumedComboFailure?: (failure: ConsumedComboFailure) => void;
  /** Internal request-scoped physical upstream-send budget. */
  attemptBudget?: UpstreamAttemptBudget;
  /**
   * Live server config for disk writes when the routing `config` is a clone (provider-fallback
   * chain). Mutations still use the routing config; only `saveConfigPreservingClaudeCode` uses
   * this root so claudeCode hand-edit protection and combo maps stay on the live instance.
   */
  persistConfig?: OcxConfig;
  /** Internal: reserve stickyLimit=1 round-robin targets before concurrent I/O completes. */
  rotateComboOnPick?: boolean;
  /** Internal: decorate the request only after a combo target is selected. */
  onComboTargetSelected?: (route: RouteResult, headers: Headers) => void;
}

export function linkAbortSignal(
  upstream: AbortController,
  signal?: AbortSignal,
): () => void {
  if (!signal) return () => undefined;
  if (signal.aborted) {
    upstream.abort(signal.reason);
    return () => undefined;
  }
  const onAbort = () => upstream.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}
