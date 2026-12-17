import { resolveCodexPoolOutcome } from "../../availability";
import type { ResponsesTerminalStatus } from "../../bridge";
import {
  codexProbeLeaseId,
  codexProbeQuotaScope,
  type CodexAuthContext,
} from "../../codex/auth-context";
import {
  formatCodexProviderForLog,
  recordCodexUpstreamOutcome,
  type CodexUpstreamOutcome,
} from "../../codex/routing";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import type { UpstreamAttemptBudget } from "../../lib/upstream-attempt-budget";
import {
  classifyUpstreamResponse,
  upstreamOutcomePolicy,
  type UpstreamRail,
} from "../../lib/upstream-outcome";
import type {
  OcxConfig,
  OcxParsedRequest,
  OcxProviderConfig,
} from "../../types";
import {
  resolveAdapter,
  resolveWireProtocolOverride,
} from "../adapter-resolve";
import {
  noteAttemptSend,
  recordAdapterRequestMetadata,
  type RequestLogContext,
} from "../request-log";
import { resolveAdapterBuildRequestError } from "./error-responses";
import { fetchWithHeaderTimeout, providerFetch } from "./fetch-helpers";

/**
 * Adapters whose continuation state must survive Codex's store:false requests.
 */
export function adapterNeedsForcedContinuation(name: string): boolean {
  return name === "kiro" || name === "cursor";
}

export function outcomeRailForAdapter(name: string): UpstreamRail {
  if (name === "cursor") return "cursor";
  if (name === "google") return "google";
  if (name === "kiro") return "kiro";
  return "generic";
}

export async function upstreamAllowsRotateOrCool(
  adapterName: string,
  response: Response,
  signal?: AbortSignal,
): Promise<boolean> {
  const outcome = await classifyUpstreamResponse(
    outcomeRailForAdapter(adapterName),
    response,
    signal,
  );
  return upstreamOutcomePolicy(outcome).rotateOrCool;
}

export function adapterOwnsAttemptBudget(name: string): boolean {
  return name === "google" || name === "kiro";
}

export function sidecarOutcomeRecorder(
  config: OcxConfig,
  authCtx: CodexAuthContext,
  threadId?: string | null,
): ((outcome: CodexUpstreamOutcome) => void) | undefined {
  return authCtx.kind === "pool" || authCtx.kind === "main-pool"
    ? (outcome) =>
        recordCodexUpstreamOutcome(config, authCtx.accountId, outcome, {
          threadId,
          probeLeaseId: authCtx.probeLeaseId,
        })
    : undefined;
}

export const DEFAULT_SHADOW_SOURCE_MODELS = [
  "gpt-5.4-mini",
  "gpt-5.6-luna",
] as const;

export function isShadowSourceModel(
  modelId: string,
  configured?: unknown,
): boolean {
  if (modelId.includes("/")) return false;
  const configuredStrings = Array.isArray(configured)
    ? configured.filter(
        (v): v is string => typeof v === "string" && v.trim() !== "",
      )
    : [];
  const prefixes =
    configuredStrings.length > 0
      ? configuredStrings
      : DEFAULT_SHADOW_SOURCE_MODELS;
  return prefixes.some((prefix) => modelId.startsWith(prefix.trim()));
}

export function codexLogAccountId(authCtx: CodexAuthContext): string | null {
  return authCtx.kind === "pool" || authCtx.kind === "main-pool"
    ? authCtx.accountId
    : null;
}

export function usesCodexForwardPoolAuth(
  authCtx: CodexAuthContext,
  provider: OcxProviderConfig,
): authCtx is Extract<CodexAuthContext, { kind: "pool" | "main-pool" }> {
  return (
    (authCtx.kind === "pool" || authCtx.kind === "main-pool") &&
    provider.authMode === "forward" &&
    provider.adapter === "openai-responses"
  );
}

function normalizeCodexUnsupportedModelDetail(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US");
}

function isAllowListedCodexAccountModel400(
  status: number,
  bodyText: string,
  modelId: string,
): boolean {
  if (status !== 400) return false;
  try {
    const payload = JSON.parse(bodyText) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return false;
    }
    const detail = (payload as { detail?: unknown }).detail;
    if (typeof detail !== "string") return false;
    const expected = `The '${modelId}' model is not supported when using Codex with a ChatGPT account.`;
    return (
      normalizeCodexUnsupportedModelDetail(detail) ===
      normalizeCodexUnsupportedModelDetail(expected)
    );
  } catch {
    return false;
  }
}

export async function peekUpstreamErrorText(
  response: Response,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const body = await readBoundedResponseBody(response.clone(), { signal });
    return body.displaySafe ? body.text : undefined;
  } catch {
    return undefined;
  }
}

export async function shouldRetryCodexPoolAccountModel400(
  response: Response,
  modelId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (response.status !== 400) return false;
  try {
    const body = await readBoundedResponseBody(response.clone(), { signal });
    return (
      body.displaySafe &&
      !body.truncated &&
      isAllowListedCodexAccountModel400(response.status, body.text, modelId)
    );
  } catch {
    return false;
  }
}

/** Pre-stream quota/billing rejections that warrant one alternate-account attempt (#584). */
export async function shouldRetryCodexPoolAccountQuota(
  response: Response,
  signal?: AbortSignal,
): Promise<boolean> {
  if (response.status !== 429 && response.status !== 402) return false;
  const outcome = await classifyUpstreamResponse("generic", response, signal);
  return upstreamOutcomePolicy(outcome).rotateOrCool;
}

export interface CodexPoolAccountRetryArgs {
  req: Request;
  config: OcxConfig;
  route: { providerName: string; modelId: string; provider: OcxProviderConfig };
  parsed: OcxParsedRequest;
  logCtx: RequestLogContext;
  options: {
    abortSignal?: AbortSignal;
    onCodexAuthContextResolved?: (ctx: CodexAuthContext) => void;
    deferCodexResetDerivedCooldown?: boolean;
    attemptBudget?: UpstreamAttemptBudget;
  };
  firstAuthCtx: Extract<CodexAuthContext, { kind: "pool" | "main-pool" }>;
  firstResponse: Response;
  outcomeStatus: number;
  upstream: AbortController;
  connectMs: number;
  passthroughEstimate?: number;
  stream: boolean;
}

export type CodexPoolAccountRetryResult =
  | {
      kind: "retried";
      authCtx: Extract<CodexAuthContext, { kind: "pool" | "main-pool" }>;
      request: Awaited<
        ReturnType<ReturnType<typeof resolveAdapter>["buildRequest"]>
      >;
      upstreamResponse: Response;
      selectedForwardHeaders: Headers;
    }
  | { kind: "no-alternate" }
  | {
      kind: "transport";
      error: unknown;
      authCtx: Extract<CodexAuthContext, { kind: "pool" | "main-pool" }>;
    }
  | {
      kind: "build-request-failed";
      response: Response;
    };

/**
 * One bounded alternate-account retry for Codex pool auth. Used for allow-listed
 * model-400 and for pre-stream 429/402 quota failures (#584).
 */
export async function retryCodexPoolOnAlternateAccount(
  args: CodexPoolAccountRetryArgs,
): Promise<CodexPoolAccountRetryResult> {
  const {
    req,
    config,
    route,
    parsed,
    logCtx,
    options,
    firstAuthCtx,
    firstResponse,
    outcomeStatus,
    upstream,
    connectMs,
    passthroughEstimate,
    stream,
  } = args;
  if (options.attemptBudget?.remaining === 0) return { kind: "no-alternate" };
  const hop = await resolveCodexPoolOutcome({
    headers: req.headers,
    config,
    firstAuthCtx,
    firstResponse,
    outcomeStatus,
    modelId: route.modelId,
    routedProvider: route.provider,
    deferCodexResetDerivedCooldown: options.deferCodexResetDerivedCooldown,
  });
  if (!hop) return { kind: "no-alternate" };
  const retryAuthCtx = hop.authCtx;
  const retryHeaders = hop.headers;
  const retryProvider = hop.provider;
  const retryAdapter = resolveAdapter(
    resolveWireProtocolOverride(
      route.providerName,
      route.modelId,
      retryProvider,
    ),
    config.cacheRetention,
  );
  let request;
  try {
    request = await retryAdapter.buildRequest(parsed, {
      headers: retryHeaders,
    });
  } catch (err) {
    return {
      kind: "build-request-failed",
      response: resolveAdapterBuildRequestError(err, options.abortSignal),
    };
  }
  recordAdapterRequestMetadata(logCtx, request);

  await firstResponse.body?.cancel().catch(() => undefined);
  options.onCodexAuthContextResolved?.(retryAuthCtx);
  route.provider = retryProvider;
  logCtx.provider = formatCodexProviderForLog(
    route.providerName,
    retryAuthCtx.accountId,
    config,
  );

  noteAttemptSend(logCtx.activeAttempt, passthroughEstimate);
  if (options.attemptBudget && !options.attemptBudget.tryBegin()) {
    return { kind: "no-alternate" };
  }
  try {
    const upstreamResponse = await fetchWithHeaderTimeout(
      request.url,
      {
        method: request.method,
        headers: request.headers,
        body: request.body,
      },
      upstream.signal,
      connectMs,
      stream,
      providerFetch(route.provider),
    );
    return {
      kind: "retried",
      authCtx: retryAuthCtx,
      request,
      upstreamResponse,
      selectedForwardHeaders: retryHeaders,
    };
  } catch (error) {
    return { kind: "transport", error, authCtx: retryAuthCtx };
  }
}

export function codexForwardTerminalOutcomeRecorder(
  config: OcxConfig,
  authCtx: CodexAuthContext,
  provider: OcxProviderConfig,
  modelId?: string,
  logCtx?: RequestLogContext,
  threadId?: string | null,
):
  | ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void)
  | undefined {
  if (!usesCodexForwardPoolAuth(authCtx, provider)) return undefined;
  return (status, httpStatusOverride) => {
    if (status === "incomplete") {
      recordCodexUpstreamOutcome(config, authCtx.accountId, 200, {
        threadId,
        modelId,
        probeLeaseId: codexProbeLeaseId(authCtx),
        probeQuotaScope: codexProbeQuotaScope(authCtx),
      });
      return;
    }
    const outcome =
      status === "completed"
        ? 200
        : (httpStatusOverride ?? logCtx?.terminalHttpStatus ?? 502);
    recordCodexUpstreamOutcome(config, authCtx.accountId, outcome, {
      threadId,
      modelId,
      probeLeaseId: codexProbeLeaseId(authCtx),
      probeQuotaScope: codexProbeQuotaScope(authCtx),
    });
  };
}
