import { sanitizeCloudflareBlockPayload } from "../../adapters/upstream-http-error";
import {
  formatErrorResponse,
  type ResponsesTerminalStatus,
} from "../../bridge";
import {
  CodexAuthContextError,
  CodexDirectAuthenticationError,
  CodexPoolAuthenticationError,
} from "../../codex/auth-context";
import {
  isComboTargetInCooldown,
  parseRetryAfterMs,
  pickComboTarget,
  type ComboPick,
} from "../../combos";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { redactSecretString } from "../../lib/redact";
import { resolveClientRetryAfter } from "../../lib/retry-after";
import {
  acquireProviderFamilyAdmission,
  isProviderFamilyCooling,
  type ProviderFamilyRecoveryLease,
} from "../../providers/provider-cooldown";
import type { OcxConfig, OcxUsage } from "../../types";
import { ForwardAdmissionCredentialError } from "../auth-cors";
import {
  CompressedBodyTooLargeError,
  DecompressedBodyTooLargeError,
  UnsupportedContentEncodingError,
} from "../request-decompress";
import { usageFromResponsesPayload } from "../request-log";
import type { ConsumedComboFailure, HandleResponsesOptions } from "./types";

export function decodeRequestErrorResponse(
  err: unknown,
  label: string,
): Response {
  if (err instanceof UnsupportedContentEncodingError) {
    return formatErrorResponse(415, "invalid_request_error", err.message);
  }
  if (
    err instanceof DecompressedBodyTooLargeError ||
    err instanceof CompressedBodyTooLargeError
  ) {
    return formatErrorResponse(413, "invalid_request_error", err.message);
  }
  process.stderr.write(
    `[${label}] request body decode/parse failed: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}\n`,
  );
  return formatErrorResponse(400, "invalid_request_error", "Invalid JSON body");
}

export function comboUnavailableResponse(message: string): Response {
  return new Response(
    JSON.stringify({
      error: { message, type: "server_error", code: "combo_unavailable" },
    }),
    { status: 503, headers: { "Content-Type": "application/json" } },
  );
}

export function clientCancelledResponse(): Response {
  return formatErrorResponse(
    499,
    "client_cancelled",
    "Client cancelled request",
  );
}

const ADAPTER_MISSING_CREDENTIAL_MESSAGE =
  /requires a non-empty credential|requires a non-empty api\s*key|requires a non-empty apikey|\boauth token missing\b|\btoken missing\b|requires a Cursor access token|auth is required but unavailable/i;

function isAdapterMissingCredentialError(
  err: unknown,
  message: string,
): boolean {
  if (
    err instanceof CodexAuthContextError ||
    err instanceof CodexPoolAuthenticationError ||
    err instanceof CodexDirectAuthenticationError ||
    err instanceof ForwardAdmissionCredentialError
  ) {
    return true;
  }
  if (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "cursor_missing_credential"
  ) {
    return true;
  }
  return ADAPTER_MISSING_CREDENTIAL_MESSAGE.test(message);
}

export function classifyAdapterBuildRequestError(
  err: unknown,
  abortSignal?: AbortSignal,
): { status: number; errorType: string; message: string } {
  if (
    abortSignal?.aborted ||
    (err instanceof Error && err.name === "AbortError")
  ) {
    return {
      status: 499,
      errorType: "client_cancelled",
      message: "Client cancelled request",
    };
  }
  const message = redactSecretString(
    err instanceof Error ? err.message : String(err),
  ).replace(/(https?:\/\/)[^/\s"'@]*@/g, "$1<redacted>@");
  const missingCred = isAdapterMissingCredentialError(err, message);
  return {
    status: missingCred ? 401 : 500,
    errorType: missingCred ? "authentication_error" : "server_error",
    message,
  };
}

/**
 * Adapter `buildRequest` throws on empty credentials (and similar config bugs).
 * Catching here keeps `/v1/messages` JSON instead of Bun's HTML 500 fallback,
 * which Claude Desktop 3P surfaces as a generic gateway failure.
 */
export function adapterBuildRequestError(err: unknown): Response {
  const { status, errorType, message } = classifyAdapterBuildRequestError(err);
  return formatErrorResponse(status, errorType, message);
}

/** Maps buildRequest throws to JSON responses; honors client abort as 499. */
export function resolveAdapterBuildRequestError(
  err: unknown,
  abortSignal?: AbortSignal,
): Response {
  const { status, errorType, message } = classifyAdapterBuildRequestError(
    err,
    abortSignal,
  );
  return formatErrorResponse(status, errorType, message);
}

export function sanitizedRetryAfter(
  value: string | null,
  now: number,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  return parseRetryAfterMs(trimmed, now) !== undefined ? trimmed : undefined;
}

export function usageFromComboFailureText(text: string): OcxUsage | undefined {
  try {
    const payload = JSON.parse(text) as Record<string, unknown>;
    const nested = payload.response;
    const source =
      nested && typeof nested === "object" && !Array.isArray(nested)
        ? (nested as Record<string, unknown>)
        : payload;
    return usageFromResponsesPayload(source.usage);
  } catch {
    return undefined;
  }
}

export async function consumeComboFailure(
  response: Response,
  signal?: AbortSignal,
  now = Date.now(),
): Promise<ConsumedComboFailure> {
  const fallback = `Provider error ${response.status}`;
  let classificationText = fallback;
  let usage: OcxUsage | undefined;
  let upstreamCode: string | undefined;
  try {
    const body = await readBoundedResponseBody(response, { signal });
    usage = usageFromComboFailureText(body.text);
    if (body.displaySafe) {
      const safeText = redactSecretString(
        sanitizeCloudflareBlockPayload(body.text, response.status),
      ).slice(0, 500);
      if (safeText) classificationText = safeText;
      try {
        const parsed = JSON.parse(body.text) as {
          error?: { code?: unknown } | string;
        };
        const nested =
          typeof parsed?.error === "object" && parsed.error
            ? parsed.error.code
            : undefined;
        if (typeof nested === "string" && nested.length > 0) {
          upstreamCode = nested;
        }
      } catch {
        /* non-JSON upstream body — message-only classification */
      }
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    classificationText = fallback;
  }
  const message =
    classificationText === fallback
      ? fallback
      : `${fallback}: ${classificationText}`;
  const upstreamRetryAfter = response.headers.get("retry-after");
  const clientRetryAfter = resolveClientRetryAfter({
    status: response.status,
    message,
    upstreamRetryAfter,
    now,
  });
  const cooldownRetryAfter = resolveClientRetryAfter({
    status: response.status,
    message,
    upstreamRetryAfter,
    now,
    includeDefault: false,
  });
  return {
    response: formatErrorResponse(response.status, "upstream_error", message, {
      ...(upstreamCode !== undefined ? { code: upstreamCode } : {}),
      ...(clientRetryAfter !== undefined
        ? { retryAfter: clientRetryAfter }
        : {}),
    }),
    classificationText,
    ...(upstreamCode !== undefined ? { upstreamCode } : {}),
    ...(cooldownRetryAfter !== undefined
      ? { retryAfter: cooldownRetryAfter }
      : {}),
    ...(usage ? { usage } : {}),
  };
}

export function createChildPassthroughCallbackGate(
  options: HandleResponsesOptions,
) {
  type Pending =
    { kind: "terminal"; status: ResponsesTerminalStatus } | { kind: "cancel" };
  let state: "pending" | "committed" | "discarded" = "pending";
  let pending: Pending | undefined;
  let accepted = false;
  const publish = (value: Pending): void => {
    if (value.kind === "terminal") {
      options.onNativePassthroughTerminal?.(value.status);
    } else {
      options.onNativePassthroughCancel?.();
    }
  };
  const receive = (value: Pending): void => {
    if (state === "discarded" || accepted) return;
    accepted = true;
    if (state === "committed") return publish(value);
    pending ??= value;
  };
  return {
    onTerminal: (status: ResponsesTerminalStatus) =>
      receive({ kind: "terminal", status }),
    onCancel: () => receive({ kind: "cancel" }),
    commit: () => {
      if (state !== "pending") return;
      state = "committed";
      if (pending) publish(pending);
      pending = undefined;
    },
    discard: () => {
      state = "discarded";
      pending = undefined;
    },
  };
}

export function buildComboChildHeaders(parentHeaders: HeadersInit): Headers {
  const childHeaders = new Headers(parentHeaders);
  childHeaders.delete("content-length");
  childHeaders.delete("content-encoding");
  return childHeaders;
}

const UNREADABLE_ENCRYPTED_AGENT_TASK_MESSAGE =
  "Routed V2 worker task is encrypted for the native ChatGPT backend and cannot be read by the selected provider. Use plaintext V2 agent-message delivery or select a native ChatGPT model.";

export function unreadableEncryptedAgentTaskResponse(): Response {
  return new Response(
    JSON.stringify({
      error: {
        message: UNREADABLE_ENCRYPTED_AGENT_TASK_MESSAGE,
        type: "invalid_request_error",
        code: "unreadable_encrypted_agent_task",
      },
    }),
    { status: 400, headers: { "Content-Type": "application/json" } },
  );
}

export function acquireComboTargetWithFamilyAdmission(args: {
  config: OcxConfig;
  comboId: string;
  candidate: ComboPick | null;
  now: number;
  rotateOnPick?: boolean;
  payloadEligible: (target: ComboPick["target"]) => boolean;
}): { pick: ComboPick; recoveryLease?: ProviderFamilyRecoveryLease } | null {
  const { config, comboId, now, rotateOnPick, payloadEligible } = args;
  let selected = args.candidate;
  while (selected) {
    const admission = acquireProviderFamilyAdmission(
      config,
      selected.target.provider,
      now,
    );
    if (admission.allowed) {
      return { pick: selected, recoveryLease: admission.recoveryLease };
    }
    selected = pickComboTarget(config, comboId, {
      exclude: selected.attempted,
      rotateOnPick,
      eligible: (target) =>
        payloadEligible(target) &&
        !isComboTargetInCooldown(comboId, target, now) &&
        !isProviderFamilyCooling(config, target.provider, now),
    });
  }
  return null;
}
