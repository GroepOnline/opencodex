import {
  classifyAttempt,
  comboIdLabel,
  isProviderFallbackComboId,
} from "../../availability";
import {
  formatErrorResponse,
  type ResponsesTerminalStatus,
} from "../../bridge";
import type { CodexAuthContext } from "../../codex/auth-context";
import {
  advanceComboAfterFailure,
  comboDefaultEffort,
  concreteComboRequestBody,
  getCombo,
  isComboTargetInCooldown,
  noteComboSuccess,
  pickComboTarget,
  targetKey,
  type ComboPick,
} from "../../combos";
import { createUpstreamAttemptBudget } from "../../lib/upstream-attempt-budget";
import { releaseRequestProviderAccount } from "../../providers/account-runtime";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import {
  acquireProviderFamilyAdmission,
  coolProviderFamilyAfter429,
  isProviderFamilyCooling,
  settleProviderFamilyRecovery,
  type ProviderFamilyRecoveryLease,
} from "../../providers/provider-cooldown";
import { routeModel } from "../../router";
import type { OcxConfig } from "../../types";
import { supportedLadderFor } from "../effort-policy";
import {
  beginRequestAttempt,
  finishRequestAttempt,
  sealRequestAttemptIdentity,
  type RequestLogContext,
} from "../request-log";
import { hasUnreadableEncryptedAgentTask } from "./encrypted-payload";
import {
  buildComboChildHeaders,
  clientCancelledResponse,
  comboUnavailableResponse,
  consumeComboFailure,
  createChildPassthroughCallbackGate,
  unreadableEncryptedAgentTaskResponse,
} from "./error-responses";
import type { ConsumedComboFailure, HandleResponsesOptions } from "./types";

export type HandleResponsesDispatch = (
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  options?: HandleResponsesOptions,
) => Promise<Response>;

function acquireComboTargetWithFamilyAdmission(args: {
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

type ComboAttemptOutcome =
  | { kind: "done"; response: Response }
  | {
      kind: "advance";
      lastFailure: Response;
      nextPick: ComboPick | null;
      nextLease?: ProviderFamilyRecoveryLease;
    };

async function runComboAttempt(args: {
  req: Request;
  rawBody: unknown;
  comboId: string;
  combo: NonNullable<ReturnType<typeof getCombo>>;
  config: OcxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  providerFallbackChain: boolean;
  comboIdentity: Record<string, unknown>;
  adoptFailedChildLog: (childLog: RequestLogContext) => void;
  payloadEligible: (target: ComboPick["target"]) => boolean;
  pick: ComboPick;
  attemptRecoveryLease?: ProviderFamilyRecoveryLease;
  dispatch: HandleResponsesDispatch;
}): Promise<ComboAttemptOutcome> {
  const {
    req,
    rawBody,
    comboId,
    combo,
    config,
    logCtx,
    options,
    providerFallbackChain,
    comboIdentity,
    adoptFailedChildLog,
    payloadEligible,
    pick,
    dispatch,
  } = args;
  let attemptRecoveryLease = args.attemptRecoveryLease;

  const childLog: RequestLogContext = {
    model: pick.target.model,
    provider: pick.target.provider,
    ...(logCtx.conversationId ? { conversationId: logCtx.conversationId } : {}),
    ...(logCtx.surface ? { surface: logCtx.surface } : {}),
    ...(logCtx.clientAddress ? { clientAddress: logCtx.clientAddress } : {}),
    ...(logCtx.clientUserAgent
      ? { clientUserAgent: logCtx.clientUserAgent }
      : {}),
  };
  const targetRoute = routeModel(
    config,
    `${pick.target.provider}/${pick.target.model}`,
  );
  const childBody = concreteComboRequestBody(
    rawBody,
    pick.target,
    comboDefaultEffort(config, comboId),
    supportedLadderFor({
      provider: targetRoute.provider,
      modelId: targetRoute.modelId,
    }),
  );
  const childHeaders = buildComboChildHeaders(req.headers);
  options.onComboTargetSelected?.(targetRoute, childHeaders);
  const childRequest = new Request(req.url, {
    method: req.method,
    headers: childHeaders,
    body: JSON.stringify(childBody),
  });

  let resolvedAuth: CodexAuthContext | undefined;
  let terminalRecorder:
    | ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void)
    | undefined;
  const started = Date.now();
  const attempt = beginRequestAttempt(
    (logCtx.attempts?.length ?? 0) + 1,
    pick.target.provider,
    pick.target.model,
    config.providers[pick.target.provider]!.adapter,
  );
  childLog.activeAttempt = attempt;
  let attemptRetained = false;
  const retainCancelledAttempt = (): void => {
    if (attemptRetained) return;
    sealRequestAttemptIdentity(
      attempt,
      childLog.provider,
      childLog.providerAdapter ?? attempt.adapter,
    );
    finishRequestAttempt(attempt, 499, Date.now() - started, childLog.usage);
    (logCtx.attempts ??= []).push(attempt);
    attemptRetained = true;
  };
  let consumedChildFailure: ConsumedComboFailure | undefined;
  const callbackGate = createChildPassthroughCallbackGate(options);
  let bindingAdopted = false;

  try {
    const currentTargetProvider = pick.target.provider;
    const deferCodexResetDerivedCooldown =
      combo.strategy === "failover" &&
      combo.targets
        .slice(pick.targetIndex + 1)
        .some(
          (target) =>
            target.provider === currentTargetProvider &&
            payloadEligible(target) &&
            !isComboTargetInCooldown(comboId, target) &&
            !isProviderFamilyCooling(config, target.provider),
        );
    const response = await dispatch(childRequest, config, childLog, {
      ...options,
      comboAttempt: true,
      providerFallbackAttempt: providerFallbackChain,
      attemptBudget: options.attemptBudget ?? createUpstreamAttemptBudget(),
      deferCodexResetDerivedCooldown,
      onFirstOutput: () => {
        if (attempt.firstOutputMs === undefined) {
          attempt.firstOutputMs = Math.max(0, Date.now() - started);
        }
        options.onFirstOutput?.();
      },
      onCodexAuthContextResolved: (value) => {
        resolvedAuth = value;
      },
      setTerminalOutcomeRecorder: (value) => {
        terminalRecorder = value;
      },
      onConsumedComboFailure: (value) => {
        consumedChildFailure = value;
      },
      onNativePassthroughTerminal: callbackGate.onTerminal,
      onNativePassthroughCancel: callbackGate.onCancel,
    });

    if (options.abortSignal?.aborted) {
      callbackGate.discard();
      retainCancelledAttempt();
      return { kind: "done", response: clientCancelledResponse() };
    }

    if (response.ok) {
      settleProviderFamilyRecovery(attemptRecoveryLease, true);
      attemptRecoveryLease = undefined;
      sealRequestAttemptIdentity(
        attempt,
        childLog.provider,
        childLog.providerAdapter ?? attempt.adapter,
      );
      (logCtx.attempts ??= []).push(attempt);
      attemptRetained = true;
      noteComboSuccess(comboId, combo, pick.target);
      bindingAdopted = true;
      Object.assign(logCtx, childLog, {
        ...comboIdentity,
        attempts: logCtx.attempts,
        activeAttempt: attempt,
        activeAttemptStartedAt: started,
        resolvedModel: childLog.resolvedModel ?? childLog.model,
      });
      options.onCodexAuthContextResolved?.(resolvedAuth);
      options.setTerminalOutcomeRecorder?.(terminalRecorder);
      callbackGate.commit();
      return { kind: "done", response };
    }

    callbackGate.discard();
    if (response.status === 499) {
      retainCancelledAttempt();
      return { kind: "done", response: clientCancelledResponse() };
    }
    let failure: ConsumedComboFailure;
    try {
      failure =
        consumedChildFailure ??
        (await consumeComboFailure(response, options.abortSignal));
    } catch (error) {
      if (options.abortSignal?.aborted) {
        retainCancelledAttempt();
        return { kind: "done", response: clientCancelledResponse() };
      }
      throw error;
    }
    if (options.abortSignal?.aborted) {
      retainCancelledAttempt();
      return { kind: "done", response: clientCancelledResponse() };
    }
    sealRequestAttemptIdentity(
      attempt,
      childLog.provider,
      childLog.providerAdapter ?? attempt.adapter,
    );
    finishRequestAttempt(
      attempt,
      response.status,
      Date.now() - started,
      failure.usage,
    );
    (logCtx.attempts ??= []).push(attempt);
    attemptRetained = true;
    const lastFailure = failure.response;
    if (
      classifyAttempt({
        status: failure.response.status,
        message: failure.classificationText,
        code: failure.upstreamCode,
      }) === "surface"
    ) {
      settleProviderFamilyRecovery(attemptRecoveryLease, false);
      attemptRecoveryLease = undefined;
      adoptFailedChildLog(childLog);
      bindingAdopted = true;
      return { kind: "done", response: lastFailure };
    }
    console.warn(
      `[combo] ${comboIdLabel(comboId)}: ${targetKey(pick.target)} failed with ${response.status} after ${Date.now() - started}ms`,
    );
    const failureNow = Date.now();
    if (response.status === 429) {
      coolProviderFamilyAfter429(
        config,
        pick.target.provider,
        failure.retryAfter,
        failureNow,
      );
    } else {
      settleProviderFamilyRecovery(attemptRecoveryLease, false);
    }
    attemptRecoveryLease = undefined;
    const nextCandidate = advanceComboAfterFailure(config, pick, {
      retryAfter: failure.retryAfter,
      now: failureNow,
      rotateOnPick: options.rotateComboOnPick,
      eligible: (target) =>
        payloadEligible(target) &&
        !isProviderFamilyCooling(config, target.provider, failureNow),
    });
    const next = acquireComboTargetWithFamilyAdmission({
      config,
      comboId,
      candidate: nextCandidate,
      now: failureNow,
      rotateOnPick: options.rotateComboOnPick,
      payloadEligible,
    });
    if (!next) {
      adoptFailedChildLog(childLog);
      bindingAdopted = true;
      return { kind: "advance", lastFailure, nextPick: null };
    }
    return {
      kind: "advance",
      lastFailure,
      nextPick: next.pick,
      nextLease: next.recoveryLease,
    };
  } catch (error) {
    settleProviderFamilyRecovery(attemptRecoveryLease, false);
    attemptRecoveryLease = undefined;
    callbackGate.discard();
    if (options.abortSignal?.aborted) {
      retainCancelledAttempt();
      return { kind: "done", response: clientCancelledResponse() };
    }
    throw error;
  } finally {
    settleProviderFamilyRecovery(attemptRecoveryLease, false);
    if (!bindingAdopted) releaseRequestProviderAccount(childLog);
  }
}

export async function runComboResponses(
  req: Request,
  rawBody: unknown,
  comboId: string,
  config: OcxConfig,
  logCtx: RequestLogContext,
  options: HandleResponsesOptions,
  dispatch: HandleResponsesDispatch,
): Promise<Response> {
  const requestedModel =
    typeof (rawBody as { model?: unknown } | null)?.model === "string"
      ? (rawBody as { model: string }).model
      : `combo/${comboId}`;
  const providerFallbackChain =
    options.providerFallbackAttempt === true ||
    isProviderFallbackComboId(comboId);
  const comboIdentity = providerFallbackChain
    ? { requestedModel }
    : { requestedModel, model: requestedModel, provider: "combo", comboId };
  Object.assign(logCtx, comboIdentity);
  const combo = getCombo(config, comboId);
  if (!combo) {
    return formatErrorResponse(
      404,
      "invalid_request_error",
      `Unknown combo: ${comboIdLabel(comboId)}`,
    );
  }
  const adoptFailedChildLog = (childLog: RequestLogContext): void => {
    Object.assign(logCtx, childLog, {
      ...comboIdentity,
      attempts: logCtx.attempts,
      activeAttempt: undefined,
      activeAttemptStartedAt: undefined,
    });
  };

  const unreadableEncryptedAgentTask = hasUnreadableEncryptedAgentTask(
    (rawBody as { input?: unknown } | undefined)?.input,
  );
  const canDecryptUnreadableAgentTask = (
    target: (typeof combo.targets)[number],
  ): boolean => {
    const provider = config.providers[target.provider];
    if (!provider || provider.disabled === true) return false;
    try {
      const route = routeModel(config, `${target.provider}/${target.model}`);
      return isCanonicalOpenAiForwardProvider(route.provider);
    } catch {
      return false;
    }
  };
  const payloadEligible = (target: (typeof combo.targets)[number]): boolean =>
    !unreadableEncryptedAgentTask || canDecryptUnreadableAgentTask(target);

  if (
    unreadableEncryptedAgentTask &&
    !combo.targets.some(canDecryptUnreadableAgentTask)
  ) {
    return unreadableEncryptedAgentTaskResponse();
  }

  const initialNow = Date.now();
  const initialCandidate = pickComboTarget(config, comboId, {
    rotateOnPick: options.rotateComboOnPick,
    eligible: (target) =>
      payloadEligible(target) &&
      !isComboTargetInCooldown(comboId, target, initialNow) &&
      !isProviderFamilyCooling(config, target.provider, initialNow),
  });
  const initial = acquireComboTargetWithFamilyAdmission({
    config,
    comboId,
    candidate: initialCandidate,
    now: initialNow,
    rotateOnPick: options.rotateComboOnPick,
    payloadEligible,
  });
  if (!initial) {
    return comboUnavailableResponse(
      `No available targets for combo: ${comboIdLabel(comboId)}`,
    );
  }

  const attemptBudget = options.attemptBudget ?? createUpstreamAttemptBudget();
  const comboOptions =
    options.attemptBudget === attemptBudget
      ? options
      : { ...options, attemptBudget };

  let pick: ReturnType<typeof pickComboTarget> = initial.pick;
  let recoveryLease = initial.recoveryLease;
  let lastFailure: Response | null = null;
  while (pick) {
    const attemptRecoveryLease = recoveryLease;
    recoveryLease = undefined;
    if (comboOptions.abortSignal?.aborted) {
      settleProviderFamilyRecovery(attemptRecoveryLease, false);
      return clientCancelledResponse();
    }
    if (attemptBudget.remaining === 0) {
      settleProviderFamilyRecovery(attemptRecoveryLease, false);
      return (
        lastFailure ??
        formatErrorResponse(
          502,
          "upstream_error",
          "OCX upstream attempt budget exhausted",
        )
      );
    }
    const outcome = await runComboAttempt({
      req,
      rawBody,
      comboId,
      combo,
      config,
      logCtx,
      options: comboOptions,
      providerFallbackChain,
      comboIdentity,
      adoptFailedChildLog,
      payloadEligible,
      pick,
      attemptRecoveryLease,
      dispatch,
    });
    if (outcome.kind === "done") return outcome.response;
    lastFailure = outcome.lastFailure;
    pick = outcome.nextPick;
    recoveryLease = outcome.nextLease;
  }
  return lastFailure!;
}
