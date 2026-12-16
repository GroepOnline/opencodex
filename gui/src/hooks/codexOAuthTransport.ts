import type { TFn } from "../i18n/shared";
import { readJsonIfOk } from "../fetch-json";
import type {
  OAuthLoginTransport,
  OAuthStatusResponse,
} from "./useOAuthLoginSession";

export const CODEX_OAUTH_PROVIDER = "codex";

const POLL_TICK_TIMEOUT_MS = 10_000;

type CodexLoginResponse = {
  url?: string;
  flowId?: string;
  instructions?: string;
  error?: string;
  message?: string;
};

type CodexLoginStatusBody = {
  status?: string;
  error?: string;
  accountId?: string;
  email?: string;
};

function createBoundedPollSignal(signal: AbortSignal): AbortSignal {
  if (
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.any === "function" &&
    typeof AbortSignal.timeout === "function"
  ) {
    return AbortSignal.any([signal, AbortSignal.timeout(POLL_TICK_TIMEOUT_MS)]);
  }
  return signal;
}

export function createCodexOAuthTransport(t: TFn): OAuthLoginTransport {
  return {
    serverIssuedFlowId: true,

    async start({ apiBase, accountId, reauth, signal }) {
      const trimmedId = accountId?.trim() ?? "";
      const payload =
        reauth && trimmedId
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
        await fetch(`${apiBase}/api/codex-auth/login/cancel`, {
          signal,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        if (signal.aborted) {
          return { ok: false };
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
        return { ok: false, error: "", cancelAfterError: true };
      }
      if (data.error && !data.url) {
        return { ok: false, error: data.error };
      }
      return {
        ok: true,
        url: data.url ?? "",
        instructions: data.instructions ?? "",
        deviceCode: "",
        flowId: data.flowId ?? "",
      };
    },

    async pollStatus({ apiBase, flowId, accountId, reauth, signal }) {
      const trimmedId = accountId?.trim() ?? "";
      const reauthQuery = reauth ? "&reauth=1" : "";
      const statusUrl = flowId
        ? `${apiBase}/api/codex-auth/login-status?flowId=${encodeURIComponent(flowId)}${trimmedId ? `&accountId=${encodeURIComponent(trimmedId)}` : ""}${reauthQuery}`
        : `${apiBase}/api/codex-auth/login-status`;

      const tickSignal = createBoundedPollSignal(signal);
      const stRes = await fetch(statusUrl, { signal: tickSignal });
      const st = await readJsonIfOk<CodexLoginStatusBody>(stRes);
      if (!st) return null;

      if (st.status === "done") {
        return { loggedIn: true, done: true };
      }
      if (st.status === "expired") {
        return {
          loggedIn: false,
          error: st.error || t("codexAuth.loginFailed"),
          cancelled: true,
        };
      }
      if (st.status === "error") {
        const errMsg = st.error || t("codexAuth.loginFailed");
        return {
          loggedIn: false,
          error: errMsg,
          cancelled: /cancel/i.test(errMsg),
        };
      }
      if (st.status === "idle") {
        return {
          loggedIn: false,
          cancelled: true,
        };
      }
      return { loggedIn: false };
    },

    async submitCode({ apiBase, input, flowId }) {
      const res = await fetch(`${apiBase}/api/codex-auth/login/code`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flowId, input }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        return { ok: false, error: data.error || res.statusText };
      }
      return { ok: true };
    },

    async cancel({ apiBase, flowId }) {
      try {
        const res = await fetch(`${apiBase}/api/codex-auth/login/cancel`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(flowId ? { flowId } : {}),
        });
        if (!res.ok) return false;
        const body = (await res.json().catch(() => null)) as {
          cancelled?: boolean;
        } | null;
        return body?.cancelled === true;
      } catch {
        return false;
      }
    },

    isTerminalCancelStatus(status: OAuthStatusResponse) {
      return status.cancelled === true || status.error === "Login cancelled";
    },
  };
}
