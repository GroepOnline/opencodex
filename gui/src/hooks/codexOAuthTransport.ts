import type { TFn } from "../i18n/shared";
import { readJsonIfOk } from "../fetch-json";
import type {
  OAuthLoginTransport,
  OAuthStatusResponse,
} from "./useOAuthLoginSession";

export const CODEX_OAUTH_PROVIDER = "codex";

export const POLL_TICK_TIMEOUT_MS = 10_000;

type CodexLoginResponse = {
  url?: string;
  flowId?: string;
  instructions?: string;
  error?: string;
  message?: string;
};

type CodexLoginStatusBody = {
  status?: string;
  code?: string;
  error?: string;
  accountId?: string;
  email?: string;
};

function createBoundedPollSignal(signal: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  if (
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.any === "function" &&
    typeof AbortSignal.timeout === "function"
  ) {
    return {
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(POLL_TICK_TIMEOUT_MS),
      ]),
      cleanup: () => undefined,
    };
  }
  const controller = new AbortController();
  if (signal.aborted) {
    controller.abort(signal.reason);
    return { signal: controller.signal, cleanup: () => undefined };
  }
  const onAbort = () => {
    controller.abort(signal.reason);
  };
  const timer = setTimeout(() => {
    controller.abort(
      typeof DOMException === "function"
        ? new DOMException("The operation timed out.", "TimeoutError")
        : new Error("TimeoutError"),
    );
  }, POLL_TICK_TIMEOUT_MS);
  signal.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    },
  };
}

function isExplicitCancellationStatus(st: CodexLoginStatusBody): boolean {
  if (st.status === "cancelled") return true;
  if (st.code === "cancelled" || st.code === "login_cancelled") return true;
  return st.error === "Login cancelled";
}

export function createCodexOAuthTransport(t: TFn): OAuthLoginTransport {
  return {
    hasServerIssuedFlowId: true,

    async start({ apiBase, accountId, isReauth, signal }) {
      const trimmedId = accountId?.trim() ?? "";
      const payload =
        isReauth && trimmedId
          ? { id: trimmedId, reauth: true }
          : trimmedId
            ? { id: trimmedId }
            : {};

      const requestLogin = () =>
        fetch(`${apiBase}/api/codex-auth/login`, {
          signal,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });

      let resp = await requestLogin();
      if (signal.aborted) {
        return { ok: false };
      }

      if (resp.status === 409) {
        const conflictBody = (await resp.json().catch(() => null)) as Record<
          string,
          unknown
        > | null;
        const conflictFlowId =
          typeof conflictBody?.flowId === "string" && conflictBody.flowId.trim()
            ? conflictBody.flowId.trim()
            : "";
        const cancelPayload: Record<string, string> = {};
        if (conflictFlowId) cancelPayload.flowId = conflictFlowId;
        if (trimmedId) cancelPayload.accountId = trimmedId;

        try {
          const cancelRes = await fetch(
            `${apiBase}/api/codex-auth/login/cancel`,
            {
              signal,
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(cancelPayload),
            },
          );
          if (signal.aborted) {
            return { ok: false };
          }
          if (!cancelRes.ok) {
            return {
              ok: false,
              error: t("codexAuth.oauthAlreadyInProgress"),
            };
          }
        } catch {
          if (signal.aborted) {
            return { ok: false };
          }
          return { ok: false, error: t("modal.networkError") };
        }
        resp = await requestLogin();
        if (signal.aborted) {
          return { ok: false };
        }
        if (resp.status === 409) {
          return { ok: false, error: t("codexAuth.oauthAlreadyInProgress") };
        }
      }

      if (!resp.ok) {
        const errBody = (await resp.json().catch(() => ({}))) as {
          error?: unknown;
          message?: unknown;
        };
        const msg =
          typeof errBody.error === "string" && errBody.error
            ? errBody.error
            : typeof errBody.message === "string" && errBody.message
              ? errBody.message
              : "";
        return { ok: false, error: msg };
      }

      const data = (await resp
        .json()
        .catch(() => null)) as CodexLoginResponse | null;
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        return { ok: false, error: "", isCancelAfterError: true };
      }
      const loginUrl = typeof data.url === "string" ? data.url.trim() : "";
      const flowId = typeof data.flowId === "string" ? data.flowId.trim() : "";
      if (data.error && !loginUrl) {
        return { ok: false, error: data.error };
      }
      if (!loginUrl || !flowId) {
        return {
          ok: false,
          error: data.error || t("codexAuth.loginFailed"),
          isCancelAfterError: true,
        };
      }
      return {
        ok: true,
        url: loginUrl,
        instructions: data.instructions ?? "",
        deviceCode: "",
        flowId,
      };
    },

    async pollStatus({ apiBase, flowId, accountId, isReauth, signal }) {
      const trimmedFlowId = flowId.trim();
      const trimmedId = accountId?.trim() ?? "";
      const params = new URLSearchParams();
      if (trimmedFlowId) params.set("flowId", trimmedFlowId);
      if (trimmedId) params.set("accountId", trimmedId);
      if (isReauth && trimmedId) params.set("reauth", "1");
      const query = params.toString();
      const statusUrl = `${apiBase}/api/codex-auth/login-status${query ? `?${query}` : ""}`;

      const bounded = createBoundedPollSignal(signal);
      try {
        const stRes = await fetch(statusUrl, { signal: bounded.signal });
        const st = await readJsonIfOk<CodexLoginStatusBody>(stRes);
        if (!st) return null;

        if (st.status === "done") {
          return { loggedIn: true, done: true };
        }
        if (st.status === "expired") {
          return {
            loggedIn: false,
            error: st.error || t("codexAuth.loginFailed"),
            isCancelled: true,
          };
        }
        if (st.status === "cancelled") {
          return {
            loggedIn: false,
            error: st.error || t("codexAuth.oauthCancelled"),
            isCancelled: true,
          };
        }
        if (st.status === "error") {
          const errMsg = st.error || t("codexAuth.loginFailed");
          return {
            loggedIn: false,
            error: errMsg,
            isCancelled: isExplicitCancellationStatus(st),
          };
        }
        return { loggedIn: false };
      } catch {
        return null;
      } finally {
        bounded.cleanup();
      }
    },

    async submitCode({ apiBase, input, flowId }) {
      try {
        const res = await fetch(`${apiBase}/api/codex-auth/login/code`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ flowId, input }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          return {
            ok: false,
            error:
              (typeof data.error === "string" && data.error.trim()) ||
              res.statusText ||
              t("codexAuth.loginFailed"),
          };
        }
        return { ok: true };
      } catch {
        return { ok: false, error: t("modal.networkError") };
      }
    },

    async cancel({ apiBase, flowId }) {
      try {
        const res = await fetch(`${apiBase}/api/codex-auth/login/cancel`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(flowId ? { flowId } : {}),
        });
        if (!res.ok) return false;
        const body = (await res.json().catch(() => null)) as Record<
          string,
          unknown
        > | null;
        return body?.cancelled === true;
      } catch {
        return false;
      }
    },

    isTerminalCancelStatus(status: OAuthStatusResponse) {
      return (
        status.isCancelled === true ||
        Reflect.get(status, "cancelled") === true ||
        status.error === "Login cancelled"
      );
    },
  };
}
