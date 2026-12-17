import type { ReactNode } from "react";
import { useT } from "../i18n/shared";
import { Spinner } from "./primitives/spinner";
import { LoginUrlBlock } from "./login-url-block";
import { useCopyFeedback } from "./use-copy-feedback";
import type { ManualCodeFeedback } from "../hooks/useOAuthLoginSession";

export interface OAuthLoginSessionPanelProps {
  url?: string;
  instructions?: string;
  deviceCode?: string;
  flowId?: string;
  manualCode: string;
  manualCodeBusy?: boolean;
  manualCodeFeedback?: ManualCodeFeedback | null;
  onManualCodeChange: (value: string) => void;
  onSubmitManualCode: () => void;
  onCancel?: () => void;
  footerLeading?: ReactNode;
  footerTrailing?: ReactNode;
}

/**
 * Shared two-zone OAuth waiting and recovery panel for both AddProviderModal
 * (onboarding) and ProviderAuthPanel (workspace settings).
 */
export function OAuthLoginSessionPanel({
  url = "",
  instructions = "",
  deviceCode = "",
  flowId,
  manualCode,
  manualCodeBusy = false,
  manualCodeFeedback = null,
  onManualCodeChange,
  onSubmitManualCode,
  onCancel,
  footerLeading,
  footerTrailing,
}: OAuthLoginSessionPanelProps) {
  const t = useT();
  const deviceCodeCopy = useCopyFeedback<string>();

  const deviceCodeOutcome = deviceCodeCopy.outcomeFor(deviceCode);
  const deviceCodeCopyLabel =
    deviceCodeOutcome === "copied"
      ? t("prov.codeCopied")
      : deviceCodeOutcome === "unavailable"
        ? t("prov.linkCopyUnavailable")
        : t("prov.copyCode");

  const hasFooter = Boolean(footerLeading || onCancel || footerTrailing);
  const isFlowMissing = flowId !== undefined && !flowId.trim();

  return (
    <div className="oauth-session-panel">
      <div className="oauth-session-zone oauth-session-zone--verify">
        <div className="oauth-session-header">
          <Spinner />
          <span className="oauth-session-title">
            {t("prov.waitingBrowser")}
          </span>
        </div>

        {instructions && (
          <p className="oauth-session-instructions">{instructions}</p>
        )}

        {deviceCode && (
          <div className="pwi-device-code-wrap oauth-session-device-strip">
            <div className="oauth-session-device-meta">
              <span className="oauth-session-device-label">
                {t("prov.deviceCode")}
              </span>
              <code className="pwi-device-code">{deviceCode}</code>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => deviceCodeCopy.copy(deviceCode, deviceCode)}
            >
              <span aria-live="polite">{deviceCodeCopyLabel}</span>
            </button>
          </div>
        )}

        {url && <LoginUrlBlock url={url} />}
      </div>

      <div className="oauth-session-zone oauth-session-zone--recovery">
        <div className="oauth-session-manual">
          <p className="oauth-session-manual-hint">
            {t("prov.pasteRedirectHint")}
          </p>
          <div className="oauth-session-manual-row">
            <input
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={manualCode}
              onChange={(e) => onManualCodeChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (!manualCodeBusy && manualCode.trim() && !isFlowMissing) {
                    onSubmitManualCode();
                  }
                }
              }}
              placeholder={t("prov.pasteRedirect")}
              aria-label={t("prov.pasteRedirect")}
              disabled={manualCodeBusy}
              className="input text-label oauth-session-manual-input"
            />
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={manualCodeBusy || !manualCode.trim() || isFlowMissing}
              onClick={onSubmitManualCode}
            >
              {manualCodeBusy
                ? t("prov.pasteSubmitting")
                : t("prov.pasteSubmit")}
            </button>
          </div>
          {manualCodeFeedback?.msg && (
            <div
              role={manualCodeFeedback.ok ? "status" : "alert"}
              aria-live={manualCodeFeedback.ok ? "polite" : "assertive"}
              className={`oauth-session-manual-feedback ${
                manualCodeFeedback.ok
                  ? "oauth-session-manual-feedback--ok"
                  : "oauth-session-manual-feedback--err"
              }`}
            >
              {manualCodeFeedback.msg}
            </div>
          )}
        </div>

        {hasFooter && (
          <div className="oauth-session-footer">
            <div className="oauth-session-footer-leading">{footerLeading}</div>
            <div className="oauth-session-footer-actions">
              {onCancel && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={onCancel}
                >
                  {t("common.cancel")}
                </button>
              )}
              {footerTrailing}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
