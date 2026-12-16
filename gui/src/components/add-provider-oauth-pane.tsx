import { IconLock } from "../icons";
import { useT } from "../i18n/shared";
import type {
  ManualCodeFeedback,
  OAuthLoginSession,
} from "../hooks/useOAuthLoginSession";
import { OAuthLoginSessionPanel } from "./OAuthLoginSessionPanel";
import type { CatalogPreset } from "./provider-catalog/provider-presets";

export function AddProviderOAuthPane({
  preset,
  oauthSupported,
  oauthBusy,
  oauthMsg,
  oauthMsgTone,
  session,
  manualCode,
  manualCodeBusy,
  manualCodeFeedback,
  onRequestLogin,
  onCancelLogin,
  onUseApiKeyInstead,
  onManualCodeChange,
  onSubmitManualCode,
  onBack,
}: {
  preset: CatalogPreset;
  oauthSupported: string[];
  oauthBusy: boolean;
  oauthMsg: string;
  oauthMsgTone: "ok" | "warn";
  session: OAuthLoginSession | null;
  manualCode: string;
  manualCodeBusy: boolean;
  manualCodeFeedback: ManualCodeFeedback | null;
  onRequestLogin: (providerId: string) => void;
  onCancelLogin: (providerId: string) => void;
  onUseApiKeyInstead: () => void;
  onManualCodeChange: (value: string) => void;
  onSubmitManualCode: (providerId: string) => void;
  onBack: () => void;
}) {
  const t = useT();
  const providerId = preset.oauthProvider ?? "";
  const activeSession =
    oauthBusy && session?.provider === providerId ? session : null;
  const statusMessage = oauthMsg ? (
    <div
      className="text-label"
      style={{
        color:
          oauthMsgTone === "warn" ? "var(--amber-ink)" : "var(--accent-hover)",
      }}
    >
      {oauthMsg}
    </div>
  ) : null;

  if (activeSession) {
    return (
      <>
        <OAuthLoginSessionPanel
          url={activeSession.url}
          instructions={activeSession.instructions}
          deviceCode={activeSession.deviceCode}
          manualCode={manualCode}
          manualCodeBusy={manualCodeBusy}
          manualCodeFeedback={manualCodeFeedback}
          onManualCodeChange={onManualCodeChange}
          onSubmitManualCode={() => {
            if (providerId) onSubmitManualCode(providerId);
          }}
          onCancel={() => {
            if (providerId) onCancelLogin(providerId);
          }}
          footerLeading={
            <button
              type="button"
              className="link-btn"
              onClick={onUseApiKeyInstead}
            >
              {t("modal.useApiKeyInstead")}
            </button>
          }
          footerTrailing={
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onBack}
            >
              {t("modal.back")}
            </button>
          }
        />
        {statusMessage}
      </>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div className="muted text-control">
        {preset.note ?? t("modal.oauthDefaultNote")}
      </div>
      {oauthSupported.includes(providerId) ? (
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => onRequestLogin(providerId)}
          disabled={oauthBusy}
          style={{ width: "100%", padding: "12px 16px" }}
        >
          <IconLock />
          {oauthBusy
            ? t("prov.waitingBrowser")
            : t("modal.logInWith", { label: preset.label })}
        </button>
      ) : (
        <div
          className="text-control"
          style={{
            color: "var(--amber-ink)",
            background: "var(--amber-soft)",
            border: "1px solid var(--amber)",
            borderRadius: "var(--radius-sm)",
            padding: "10px 12px",
          }}
        >
          {t("modal.oauthComingSoon", { label: preset.label })}
        </div>
      )}
      {statusMessage}
      <div
        style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 2 }}
      >
        <button type="button" className="link-btn" onClick={onUseApiKeyInstead}>
          {t("modal.useApiKeyInstead")}
        </button>
        <div style={{ flex: 1 }} />
        <button type="button" className="btn btn-ghost" onClick={onBack}>
          {t("modal.back")}
        </button>
      </div>
    </div>
  );
}
