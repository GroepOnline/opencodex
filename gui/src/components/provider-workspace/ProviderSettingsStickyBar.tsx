import { useT } from "../../i18n/shared";

export default function ProviderSettingsStickyBar({
  isSaving,
  onDiscard,
  onSave,
}: {
  isSaving: boolean;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const t = useT();
  return (
    <div className="pwi-settings-sticky-bar">
      <span className="muted">{t("pws.settingsUnsavedBar")}</span>
      <div className="pwi-settings-sticky-bar-actions">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={onDiscard}
          disabled={isSaving}
        >
          {t("pws.discardSettings")}
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={onSave}
          disabled={isSaving}
        >
          {isSaving ? t("pws.saving") : t("pws.saveSettings")}
        </button>
      </div>
    </div>
  );
}
