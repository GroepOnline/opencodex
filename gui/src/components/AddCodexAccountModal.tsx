import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../i18n/shared";
import {
  CODEX_OAUTH_PROVIDER,
  createCodexOAuthTransport,
} from "../hooks/codexOAuthTransport";
import { useOAuthLoginSession } from "../hooks/useOAuthLoginSession";
import { AddCodexAccountPickStep } from "./add-codex-account-pick-step";
import { OAuthLoginSessionPanel } from "./OAuthLoginSessionPanel";
import {
  ModalActions,
  ModalCard,
  ModalDesc,
  ModalDialog,
  ModalHead,
} from "./primitives/modal";

export default function AddCodexAccountModal({
  apiBase,
  onClose,
  onAdded,
  reauthAccountId,
}: {
  apiBase: string;
  onClose: () => void;
  onAdded: () => void;
  reauthAccountId?: string;
}) {
  const t = useT();
  const [id, setId] = useState("");
  const [error, setError] = useState("");
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const startedReauthRef = useRef<string | null>(null);
  const onAddedRef = useRef(onAdded);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onAddedRef.current = onAdded;
    onCloseRef.current = onClose;
  }, [onAdded, onClose]);

  const codexTransport = useMemo(() => createCodexOAuthTransport(t), [t]);

  const handleCancelled = useCallback(() => {
    if (!reauthAccountId) {
      setError(t("codexAuth.oauthCancelled"));
    }
  }, [reauthAccountId, t]);

  const oauthSession = useOAuthLoginSession({
    apiBase,
    t,
    onCancelled: handleCancelled,
    transport: codexTransport,
  });

  const {
    session,
    manualCode,
    manualCodeBusy,
    manualCodeFeedback,
    setManualCode,
    startLogin,
    cancelLogin,
    submitManualCode,
  } = oauthSession;

  const activeSession =
    session?.provider === CODEX_OAUTH_PROVIDER ? session : null;

  const startCodexLogin = useCallback(
    async (requestedId?: string) => {
      const targetAccountId =
        reauthAccountId ?? (requestedId?.trim() || undefined);
      setError("");
      await startLogin({
        provider: CODEX_OAUTH_PROVIDER,
        accountId: targetAccountId,
        isReauth: Boolean(reauthAccountId),
        onComplete: () => {
          onAddedRef.current();
          onCloseRef.current();
        },
        onError: (err) => {
          setError(err || t("codexAuth.loginFailed"));
        },
        onStartError: (err) => {
          setError(err || t("codexAuth.loginFailed"));
        },
        onTimeout: () => {
          setError(t("modal.loginTimeout"));
        },
        onNetworkError: () => {
          setError(t("modal.networkError"));
        },
      });
    },
    [reauthAccountId, startLogin, t],
  );

  const startCodexLoginRef = useRef(startCodexLogin);
  useEffect(() => {
    startCodexLoginRef.current = startCodexLogin;
  }, [startCodexLogin]);

  // Replay-safe under StrictMode: cleanup resets startedReauthRef so the
  // remounted effect starts automatic re-authentication again, while
  // callback or locale identity changes do not restart an active flow.
  useEffect(() => {
    if (!reauthAccountId) {
      startedReauthRef.current = null;
      return;
    }
    if (startedReauthRef.current === reauthAccountId) return;
    startedReauthRef.current = reauthAccountId;
    void startCodexLoginRef.current(reauthAccountId);
    return () => {
      startedReauthRef.current = null;
    };
  }, [reauthAccountId]);

  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    const focusable = dialog?.querySelector<HTMLElement>(
      "input:not([disabled]), button:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
    );
    if (focusable) focusable.focus();
    return () => {
      previousFocusRef.current?.focus();
    };
  }, []);

  const handleClose = useCallback(() => {
    if (activeSession) {
      void cancelLogin(CODEX_OAUTH_PROVIDER, { silent: true });
    }
    onCloseRef.current();
  }, [activeSession, cancelLogin]);

  const handleCancelActiveLogin = useCallback(() => {
    if (reauthAccountId) {
      void cancelLogin(CODEX_OAUTH_PROVIDER, {
        onConfirmed: () => {
          onCloseRef.current();
        },
      });
      return;
    }
    void cancelLogin(CODEX_OAUTH_PROVIDER);
  }, [cancelLogin, reauthAccountId]);

  const handleDialogCancel = useCallback(
    (e: React.SyntheticEvent) => {
      e.preventDefault();
      handleClose();
    },
    [handleClose],
  );

  const dialogLabel = reauthAccountId
    ? t("codexAuth.reauthenticate")
    : t("codexAuth.addTitle");

  return (
    <ModalDialog
      ref={dialogRef}
      aria-label={dialogLabel}
      onCancel={handleDialogCancel}
    >
      <ModalCard style={{ maxWidth: 440 }}>
        {activeSession ? (
          <>
            <ModalHead
              title={
                reauthAccountId
                  ? t("codexAuth.reauthenticate")
                  : t("codexAuth.oauthLogin")
              }
            />
            <ModalDesc>{t("codexAuth.oauthWaiting")}</ModalDesc>
            <OAuthLoginSessionPanel
              url={activeSession.url}
              instructions={activeSession.instructions}
              deviceCode={activeSession.deviceCode}
              flowId={activeSession.flowId}
              manualCode={manualCode}
              manualCodeBusy={manualCodeBusy}
              manualCodeFeedback={manualCodeFeedback}
              onManualCodeChange={setManualCode}
              onSubmitManualCode={() => {
                void submitManualCode(CODEX_OAUTH_PROVIDER);
              }}
              onCancel={handleCancelActiveLogin}
            />
          </>
        ) : reauthAccountId && error ? (
          <>
            <ModalHead title={t("codexAuth.reauthenticate")} />
            <div className="notice notice-err" role="alert">
              {error}
            </div>
            <ModalActions>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={handleClose}
              >
                {t("codexAuth.cancel")}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  void startCodexLogin(reauthAccountId);
                }}
              >
                {t("common.retry")}
              </button>
            </ModalActions>
          </>
        ) : reauthAccountId ? (
          <>
            <ModalHead title={t("codexAuth.reauthenticate")} />
            <ModalDesc>{t("codexAuth.oauthWaiting")}</ModalDesc>
          </>
        ) : (
          <AddCodexAccountPickStep
            id={id}
            error={error}
            onIdChange={setId}
            onStartOAuth={() => {
              void startCodexLogin(id);
            }}
            onClose={handleClose}
          />
        )}
      </ModalCard>
    </ModalDialog>
  );
}
