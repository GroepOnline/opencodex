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
};

export interface StartOAuthLoginOptions {
  provider: string;
  addAccount?: boolean;
  accountId?: string;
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
}

type ActiveGeneration = {
  provider: string;
  generation: number;
  flowId: string;
};

async function postCancelLogin(
  apiBase: string,
  provider: string,
  flowId?: string,
): Promise<boolean> {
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
    const body = (await res.json().catch(() => null)) as {
      cancelled?: boolean;
    } | null;
    return body?.cancelled === true;
  } catch (err: unknown) {
    console.debug("[oauth] cancel login request failed", provider, err);
    return false;
  }
}

export function useOAuthLoginSession({
  apiBase,
  t,
  onCancelled,
}: {
  apiBase: string;
  t: TFn;
  onCancelled?: (provider: string) => void;
}) {
  const [busyProvider, setBusyProvider] = useState<string | null>(null);
  const [session, setSession] = useState<OAuthLoginSession | null>(null);
  const [manualCode, setManualCode] = useState("");
  const [manualCodeBusy, setManualCodeBusy] = useState(false);
  const [manualCodeFeedback, setManualCodeFeedback] =
    useState<ManualCodeFeedback | null>(null);

  const aliveRef = useRef(true);
  const oauthLoginGenerationRef = useRef<Map<string, number>>(new Map());
  const cancelInFlightRef = useRef<
    Map<
      string,
      { generation: number; flowId?: string; terminalObserved?: boolean }
    >
  >(new Map());
  const activeRef = useRef<ActiveGeneration | null>(null);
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
      const active = activeRef.current;
      activeRef.current = null;
      sessionProviderRef.current = null;
      if (active) {
        const next = (generations.get(active.provider) ?? 0) + 1;
        generations.set(active.provider, next);
        void postCancelLogin(apiBase, active.provider, active.flowId);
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
      if (!target) return;
      const flowId =
        activeRef.current?.provider === target
          ? activeRef.current.flowId
          : undefined;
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
        confirmed = await postCancelLogin(apiBase, target, flowId);
        const stillCurrent =
          aliveRef.current &&
          oauthLoginGenerationRef.current.get(target) === generationAtCancel;
        if (!confirmed && stillCurrent) {
          const statusRes = await fetch(
            `${apiBase}/api/oauth/status?provider=${encodeURIComponent(target)}`,
          ).catch(() => null);
          const status = statusRes
            ? ((await readJsonIfOk<OAuthStatusResponse>(statusRes)) ?? null)
            : null;
          if (status?.error === "Login cancelled") {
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
        activeRef.current = null;
      }
      clearSessionState(target);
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
        maxPolls = DEFAULT_MAX_POLLS,
        isComplete,
        onComplete,
        onError,
        onTimeout,
        onStartError,
        onNetworkError,
      } = options;
      const previousActive = activeRef.current;
      if (previousActive && previousActive.provider !== provider) {
        bumpGeneration(previousActive.provider);
        void postCancelLogin(
          apiBase,
          previousActive.provider,
          previousActive.flowId,
        );
      }
      const generation = bumpGeneration(provider);
      const flowId = newClientId();
      activeRef.current = { provider, generation, flowId };
      sessionProviderRef.current = provider;
      const reauthTargetId = accountId?.trim() || undefined;

      setBusyProvider(provider);
      setSession({
        provider,
        url: "",
        instructions: "",
        deviceCode: "",
        flowId,
      });
      manualCodeRef.current = "";
      manualCodeBusyRef.current = false;
      setManualCode("");
      setManualCodeBusy(false);
      setManualCodeFeedback(null);

      try {
        const res = await fetch(`${apiBase}/api/oauth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            provider,
            flowId,
            ...(addAccount || reauthTargetId ? { addAccount: true } : {}),
            ...(reauthTargetId
              ? { accountId: reauthTargetId, reauth: true }
              : {}),
          }),
        });
        if (!isCurrent(provider, generation)) return;
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          activeRef.current = null;
          clearSessionState(provider);
          onStartError?.(data.error ?? "");
          return;
        }
        const data = (await res.json().catch(() => null)) as {
          url?: string;
          instructions?: string;
          deviceCode?: string;
        } | null;
        if (!isCurrent(provider, generation)) return;
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          void postCancelLogin(apiBase, provider, flowId);
          activeRef.current = null;
          clearSessionState(provider);
          onStartError?.("");
          return;
        }
        setSession({
          provider,
          url: data.url ?? "",
          instructions: data.instructions ?? "",
          deviceCode: data.deviceCode ?? "",
          flowId,
        });

        for (let i = 0; i < maxPolls && isCurrent(provider, generation); i++) {
          await new Promise((resolve) =>
            setTimeout(resolve, OAUTH_LOGIN_POLL_INTERVAL_MS),
          );
          if (!isCurrent(provider, generation)) return;
          const statusRes = await fetch(
            `${apiBase}/api/oauth/status?provider=${encodeURIComponent(provider)}`,
          ).catch(() => null);
          const status = statusRes
            ? ((await readJsonIfOk<OAuthStatusResponse>(statusRes)) ?? null)
            : null;
          if (!isCurrent(provider, generation)) return;
          if (!status) continue;
          const cancelInFlight = cancelInFlightRef.current.get(provider);
          if (cancelInFlight?.generation === generation) {
            if (status.error === "Login cancelled") {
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
          await postCancelLogin(apiBase, provider, flowId);
          if (
            aliveRef.current &&
            oauthLoginGenerationRef.current.get(provider) === generation
          ) {
            onTimeout?.();
          }
        }
      } catch {
        if (isCurrent(provider, generation)) {
          void postCancelLogin(apiBase, provider, flowId);
          activeRef.current = null;
          clearSessionState(provider);
          onNetworkError?.();
        }
      } finally {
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
        active.generation !== generation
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
        const res = await fetch(`${apiBase}/api/oauth/login/code`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            provider: target,
            input,
            flowId: active.flowId,
          }),
        });
        if (!isMatchingManualSubmission()) {
          return;
        }
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          if (!isMatchingManualSubmission()) {
            return;
          }
          setManualCodeFeedback({
            ok: false,
            msg: t("prov.pasteFail", { error: data.error || res.statusText }),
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
