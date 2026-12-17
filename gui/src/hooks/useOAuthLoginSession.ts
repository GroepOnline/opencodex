import { useCallback, useEffect, useRef, useState } from "react";
import type { TFn } from "../i18n/shared";
import { readJsonIfOk } from "../fetch-json";
import { newClientId } from "../pages/claude-code-types";
import type { OAuthAccount, OAuthStatus } from "../pages/providers-shared";

export const OAUTH_LOGIN_POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_POLLS = 150;

export type OAuthLoginSession = {
  provider: string;
  url: string;
  instructions: string;
  deviceCode: string;
  flowId: string;
};

export type ManualCodeFeedback = {
  msg: string;
  ok: boolean;
};

export type OAuthStatusResponse = OAuthStatus & {
  accounts?: OAuthAccount[];
  isCancelled?: boolean;
};

export interface OAuthTransportStartParams {
  apiBase: string;
  provider: string;
  flowId: string;
  isAddAccount?: boolean;
  accountId?: string;
  isReauth?: boolean;
  signal: AbortSignal;
}

export type OAuthTransportStartResult =
  | {
      ok: true;
      url?: string;
      instructions?: string;
      deviceCode?: string;
      flowId?: string;
    }
  | {
      ok: false;
      error?: string;
      isCancelAfterError?: boolean;
    };

export interface OAuthTransportPollParams {
  apiBase: string;
  provider: string;
  flowId: string;
  accountId?: string;
  isReauth?: boolean;
  signal: AbortSignal;
}

export interface OAuthTransportSubmitCodeParams {
  apiBase: string;
  provider: string;
  input: string;
  flowId: string;
}

export type OAuthTransportSubmitCodeResult =
  { ok: true } | { ok: false; error?: string };

export interface OAuthTransportCancelParams {
  apiBase: string;
  provider: string;
  flowId?: string;
}

export interface OAuthLoginTransport {
  /** When true, flowId is issued by the server in start() rather than generated client-side. */
  hasServerIssuedFlowId?: boolean;
  start: (
    params: OAuthTransportStartParams,
  ) => Promise<OAuthTransportStartResult>;
  pollStatus: (
    params: OAuthTransportPollParams,
  ) => Promise<OAuthStatusResponse | null>;
  submitCode: (
    params: OAuthTransportSubmitCodeParams,
  ) => Promise<OAuthTransportSubmitCodeResult>;
  cancel: (params: OAuthTransportCancelParams) => Promise<boolean>;
  isTerminalCancelStatus?: (status: OAuthStatusResponse) => boolean;
}

export interface StartOAuthLoginOptions {
  provider: string;
  addAccount?: boolean;
  accountId?: string;
  isReauth?: boolean;
  maxPolls?: number;
  isComplete?: (status: OAuthStatusResponse) => boolean;
  onComplete?: (status: OAuthStatusResponse) => void;
  onError?: (error: string, status?: OAuthStatusResponse) => void;
  onTimeout?: () => void;
  onStartError?: (error: string) => void;
  onNetworkError?: () => void;
}

export interface CancelOAuthLoginOptions {
  silent?: boolean;
  onConfirmed?: () => void;
}

type ActiveGeneration = {
  provider: string;
  generation: number;
  flowId: string;
  accountId?: string;
  isReauth?: boolean;
};

async function postCancelLogin({
  apiBase,
  provider,
  flowId,
}: OAuthTransportCancelParams): Promise<boolean> {
  try {
    const res = await fetch(`${apiBase}/api/oauth/login/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, ...(flowId ? { flowId } : {}) }),
    });
    if (!res.ok) {
      console.debug(
        "[oauth] cancel login returned non-OK status",
        provider,
        res.status,
      );
      return false;
    }
    const body = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    return body?.cancelled === true;
  } catch (err: unknown) {
    console.debug("[oauth] cancel login request failed", provider, err);
    return false;
  }
}

export const defaultOAuthLoginTransport: OAuthLoginTransport = {
  async start({
    apiBase,
    provider,
    flowId,
    isAddAccount = false,
    accountId,
    signal,
  }) {
    const reauthTargetId = accountId?.trim() || undefined;
    const res = await fetch(`${apiBase}/api/oauth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify({
        provider,
        flowId,
        ...(isAddAccount || reauthTargetId ? { addAccount: true } : {}),
        ...(reauthTargetId ? { accountId: reauthTargetId, reauth: true } : {}),
      }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
      };
      return { ok: false, error: data.error ?? "" };
    }
    const data = (await res.json().catch(() => null)) as {
      url?: string;
      instructions?: string;
      deviceCode?: string;
    } | null;
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { ok: false, error: "", isCancelAfterError: true };
    }
    return {
      ok: true,
      url: data.url ?? "",
      instructions: data.instructions ?? "",
      deviceCode: data.deviceCode ?? "",
    };
  },

  async pollStatus({ apiBase, provider, signal }) {
    const statusRes = await fetch(
      `${apiBase}/api/oauth/status?provider=${encodeURIComponent(provider)}`,
      { signal },
    ).catch(() => null);
    const raw = statusRes
      ? ((await readJsonIfOk<OAuthStatusResponse & Record<string, unknown>>(
          statusRes,
        )) ?? null)
      : null;
    if (!raw) return null;
    if (raw.cancelled === true && raw.isCancelled !== true) {
      return { ...raw, isCancelled: true };
    }
    return raw;
  },

  async submitCode({ apiBase, provider, input, flowId }) {
    const res = await fetch(`${apiBase}/api/oauth/login/code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider,
        input,
        flowId,
      }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
      };
      return {
        ok: false,
        error: data.error || res.statusText || `HTTP ${res.status}`,
      };
    }
    return { ok: true };
  },

  cancel: postCancelLogin,

  isTerminalCancelStatus(status) {
    return (
      status.isCancelled === true ||
      Reflect.get(status, "cancelled") === true ||
      status.error === "Login cancelled"
    );
  },
};

function isTerminalCancelForTransport(
  transport: OAuthLoginTransport,
  status: OAuthStatusResponse,
): boolean {
  if (transport.isTerminalCancelStatus) {
    return transport.isTerminalCancelStatus(status);
  }
  return (
    status.error === "Login cancelled" ||
    status.isCancelled === true ||
    Reflect.get(status, "cancelled") === true
  );
}

function waitForPollInterval(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, OAUTH_LOGIN_POLL_INTERVAL_MS);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function useOAuthLoginSession({
  apiBase,
  t,
  onCancelled,
  transport,
}: {
  apiBase: string;
  t: TFn;
  onCancelled?: (provider: string) => void;
  transport?: OAuthLoginTransport;
}) {
  const [busyProvider, setBusyProvider] = useState<string | null>(null);
  const [session, setSession] = useState<OAuthLoginSession | null>(null);
  const [manualCode, setManualCode] = useState("");
  const [manualCodeBusy, setManualCodeBusy] = useState(false);
  const [manualCodeFeedback, setManualCodeFeedback] =
    useState<ManualCodeFeedback | null>(null);

  const transportRef = useRef<OAuthLoginTransport>(
    transport ?? defaultOAuthLoginTransport,
  );
  useEffect(() => {
    transportRef.current = transport ?? defaultOAuthLoginTransport;
  }, [transport]);

  const aliveRef = useRef(true);
  const oauthLoginGenerationRef = useRef<Map<string, number>>(new Map());
  const cancelInFlightRef = useRef<
    Map<
      string,
      { generation: number; flowId?: string; terminalObserved?: boolean }
    >
  >(new Map());
  const activeRef = useRef<ActiveGeneration | null>(null);
  const sessionAbortRef = useRef<AbortController | null>(null);
  const sessionProviderRef = useRef<string | null>(null);
  const manualCodeRef = useRef("");
  const manualCodeBusyRef = useRef(false);

  const updateManualCode = useCallback((value: string) => {
    manualCodeRef.current = value;
    setManualCode(value);
  }, []);

  const bumpGeneration = useCallback((provider: string): number => {
    const next = (oauthLoginGenerationRef.current.get(provider) ?? 0) + 1;
    oauthLoginGenerationRef.current.set(provider, next);
    return next;
  }, []);

  const isCurrent = useCallback((provider: string, generation: number) => {
    return (
      aliveRef.current &&
      oauthLoginGenerationRef.current.get(provider) === generation &&
      activeRef.current?.provider === provider &&
      activeRef.current?.generation === generation
    );
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    const generations = oauthLoginGenerationRef.current;
    return () => {
      aliveRef.current = false;
      sessionAbortRef.current?.abort();
      sessionAbortRef.current = null;
      const active = activeRef.current;
      activeRef.current = null;
      sessionProviderRef.current = null;
      if (active) {
        const next = (generations.get(active.provider) ?? 0) + 1;
        generations.set(active.provider, next);
        void Promise.resolve(
          transportRef.current.cancel({
            apiBase,
            provider: active.provider,
            flowId: active.flowId || undefined,
          }),
        ).catch(() => false);
      }
    };
  }, [apiBase]);

  const clearSessionState = useCallback(
    (provider: string, options?: { keepBusy?: boolean }) => {
      if (!options?.keepBusy) {
        setBusyProvider((current) => (current === provider ? null : current));
      }
      setSession((current) =>
        current?.provider === provider ? null : current,
      );
      if (sessionProviderRef.current === provider) {
        sessionProviderRef.current = null;
        manualCodeRef.current = "";
        manualCodeBusyRef.current = false;
        setManualCode("");
        setManualCodeBusy(false);
        setManualCodeFeedback(null);
      }
    },
    [],
  );

  const cancelLogin = useCallback(
    async (provider?: string, options?: CancelOAuthLoginOptions) => {
      const target = provider ?? activeRef.current?.provider;
      if (!target) {
        options?.onConfirmed?.();
        return;
      }
      const activeTransport = transportRef.current;
      const matchingActive =
        activeRef.current?.provider === target ? activeRef.current : null;
      const flowId = matchingActive?.flowId || undefined;
      const generationAtCancel =
        oauthLoginGenerationRef.current.get(target) ?? 0;
      const cancelInFlight: {
        generation: number;
        flowId?: string;
        terminalObserved?: boolean;
      } = {
        generation: generationAtCancel,
        ...(flowId ? { flowId } : {}),
      };
      cancelInFlightRef.current.set(target, cancelInFlight);
      let confirmed: boolean;
      try {
        confirmed = await Promise.resolve(
          activeTransport.cancel({
            apiBase,
            provider: target,
            flowId,
          }),
        ).catch(() => false);
        const stillCurrent =
          aliveRef.current &&
          oauthLoginGenerationRef.current.get(target) === generationAtCancel;
        if (!confirmed && stillCurrent) {
          const checkController = new AbortController();
          const status = await activeTransport
            .pollStatus({
              apiBase,
              provider: target,
              flowId: flowId ?? "",
              accountId: matchingActive?.accountId,
              isReauth: matchingActive?.isReauth,
              signal: checkController.signal,
            })
            .catch(() => null);
          if (status && isTerminalCancelForTransport(activeTransport, status)) {
            cancelInFlight.terminalObserved = true;
          }
        }
        if (!confirmed && cancelInFlight.terminalObserved === true) {
          confirmed = true;
        }
      } finally {
        if (cancelInFlightRef.current.get(target) === cancelInFlight) {
          cancelInFlightRef.current.delete(target);
        }
      }
      if (!aliveRef.current) return;
      if (oauthLoginGenerationRef.current.get(target) !== generationAtCancel) {
        return;
      }
      if (!confirmed) {
        setManualCodeFeedback({ ok: false, msg: t("modal.networkError") });
        return;
      }
      bumpGeneration(target);
      if (activeRef.current?.provider === target) {
        sessionAbortRef.current?.abort();
        sessionAbortRef.current = null;
        activeRef.current = null;
      }
      clearSessionState(target);
      options?.onConfirmed?.();
      if (!options?.silent) {
        onCancelled?.(target);
      }
    },
    [apiBase, bumpGeneration, clearSessionState, onCancelled, t],
  );

  const startLogin = useCallback(
    async (options: StartOAuthLoginOptions) => {
      const {
        provider,
        addAccount = false,
        accountId,
        isReauth: requestedReauth,
        maxPolls = DEFAULT_MAX_POLLS,
        isComplete,
        onComplete,
        onError,
        onTimeout,
        onStartError,
        onNetworkError,
      } = options;
      const activeTransport = transportRef.current;
      const previousActive = activeRef.current;
      sessionAbortRef.current?.abort();
      if (previousActive && previousActive.provider !== provider) {
        bumpGeneration(previousActive.provider);
        void Promise.resolve(
          activeTransport.cancel({
            apiBase,
            provider: previousActive.provider,
            flowId: previousActive.flowId || undefined,
          }),
        ).catch(() => false);
      }
      const sessionController = new AbortController();
      sessionAbortRef.current = sessionController;
      const generation = bumpGeneration(provider);
      const initialFlowId = activeTransport.hasServerIssuedFlowId
        ? ""
        : newClientId();
      const normalizedAccountId = accountId?.trim() || undefined;
      const isReauth = Boolean(requestedReauth);
      activeRef.current = {
        provider,
        generation,
        flowId: initialFlowId,
        accountId: normalizedAccountId,
        isReauth,
      };
      sessionProviderRef.current = provider;

      setBusyProvider(provider);
      setSession({
        provider,
        url: "",
        instructions: "",
        deviceCode: "",
        flowId: initialFlowId,
      });
      manualCodeRef.current = "";
      manualCodeBusyRef.current = false;
      setManualCode("");
      setManualCodeBusy(false);
      setManualCodeFeedback(null);

      let resolvedFlowId = initialFlowId;
      try {
        const startResult = await activeTransport.start({
          apiBase,
          provider,
          flowId: initialFlowId,
          isAddAccount: addAccount,
          accountId: normalizedAccountId,
          isReauth,
          signal: sessionController.signal,
        });
        if (!isCurrent(provider, generation)) return;
        if (!startResult.ok) {
          if (startResult.isCancelAfterError) {
            void Promise.resolve(
              activeTransport.cancel({
                apiBase,
                provider,
                flowId: initialFlowId || undefined,
              }),
            ).catch(() => false);
          }
          activeRef.current = null;
          clearSessionState(provider);
          onStartError?.(startResult.error ?? "");
          return;
        }
        resolvedFlowId = startResult.flowId ?? initialFlowId;
        if (activeRef.current?.provider === provider) {
          activeRef.current = {
            ...activeRef.current,
            flowId: resolvedFlowId,
          };
        }
        setSession({
          provider,
          url: startResult.url ?? "",
          instructions: startResult.instructions ?? "",
          deviceCode: startResult.deviceCode ?? "",
          flowId: resolvedFlowId,
        });

        for (let i = 0; i < maxPolls && isCurrent(provider, generation); i++) {
          await waitForPollInterval(sessionController.signal);
          if (!isCurrent(provider, generation)) return;
          const status = await activeTransport
            .pollStatus({
              apiBase,
              provider,
              flowId: resolvedFlowId,
              accountId: normalizedAccountId,
              isReauth,
              signal: sessionController.signal,
            })
            .catch(() => null);
          if (!isCurrent(provider, generation)) return;
          if (!status) continue;
          const cancelInFlight = cancelInFlightRef.current.get(provider);
          if (cancelInFlight?.generation === generation) {
            if (isTerminalCancelForTransport(activeTransport, status)) {
              cancelInFlight.terminalObserved = true;
            }
            continue;
          }
          if (status.error) {
            activeRef.current = null;
            clearSessionState(provider);
            onError?.(status.error, status);
            return;
          }
          const done = isComplete
            ? isComplete(status)
            : Boolean(status.loggedIn);
          if (done) {
            activeRef.current = null;
            clearSessionState(provider);
            onComplete?.(status);
            return;
          }
        }

        if (isCurrent(provider, generation)) {
          activeRef.current = null;
          clearSessionState(provider);
          void Promise.resolve(
            activeTransport.cancel({
              apiBase,
              provider,
              flowId: resolvedFlowId || undefined,
            }),
          ).catch(() => false);
          if (
            aliveRef.current &&
            oauthLoginGenerationRef.current.get(provider) === generation
          ) {
            onTimeout?.();
          }
        }
      } catch {
        if (
          isCurrent(provider, generation) &&
          !sessionController.signal.aborted
        ) {
          void Promise.resolve(
            activeTransport.cancel({
              apiBase,
              provider,
              flowId: resolvedFlowId || undefined,
            }),
          ).catch(() => false);
          activeRef.current = null;
          clearSessionState(provider);
          onNetworkError?.();
        }
      } finally {
        if (sessionAbortRef.current === sessionController) {
          sessionAbortRef.current = null;
        }
        if (isCurrent(provider, generation)) {
          activeRef.current = null;
          setBusyProvider((current) => (current === provider ? null : current));
        }
      }
    },
    [apiBase, bumpGeneration, clearSessionState, isCurrent],
  );

  const submitManualCode = useCallback(
    async (provider?: string) => {
      const target = provider ?? activeRef.current?.provider;
      const input = manualCodeRef.current.trim();
      if (!target || !input || manualCodeBusyRef.current) return;
      const generation = oauthLoginGenerationRef.current.get(target);
      const active = activeRef.current;
      if (
        sessionProviderRef.current !== target ||
        !active ||
        active.provider !== target ||
        active.generation !== generation ||
        !active.flowId
      ) {
        return;
      }
      const isMatchingManualSubmission = () =>
        aliveRef.current &&
        sessionProviderRef.current === target &&
        oauthLoginGenerationRef.current.get(target) === generation;
      manualCodeBusyRef.current = true;
      setManualCodeBusy(true);
      setManualCodeFeedback(null);
      try {
        const result = await transportRef.current.submitCode({
          apiBase,
          provider: target,
          input,
          flowId: active.flowId,
        });
        if (!isMatchingManualSubmission()) {
          return;
        }
        if (!result.ok) {
          setManualCodeFeedback({
            ok: false,
            msg: t("prov.pasteFail", { error: result.error || "" }),
          });
          return;
        }
        manualCodeRef.current = "";
        setManualCode("");
        setManualCodeFeedback({ ok: true, msg: t("prov.pasteOk") });
      } catch {
        if (isMatchingManualSubmission()) {
          setManualCodeFeedback({ ok: false, msg: t("modal.networkError") });
        }
      } finally {
        if (isMatchingManualSubmission()) {
          manualCodeBusyRef.current = false;
          setManualCodeBusy(false);
        }
      }
    },
    [apiBase, t],
  );

  return {
    busyProvider,
    session,
    manualCode,
    manualCodeBusy,
    manualCodeFeedback,
    setManualCode: updateManualCode,
    startLogin,
    cancelLogin,
    submitManualCode,
  };
}
