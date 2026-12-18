import { useT } from "../../i18n/shared";

export default function ProviderModelsNotices({
  actionStatus,
  isActionOk,
  hasReauthRequirement,
  isShowingConfiguredFallback,
  onOpenAccounts,
}: {
  actionStatus: string;
  isActionOk: boolean;
  hasReauthRequirement: boolean;
  isShowingConfiguredFallback: boolean;
  onOpenAccounts?: () => void;
}) {
  const t = useT();
  return (
    <>
      {actionStatus && (
        <p
          className="muted text-label"
          role="status"
          style={{ color: isActionOk ? undefined : "var(--amber)" }}
        >
          {actionStatus}
        </p>
      )}
      {hasReauthRequirement && (
        <div className="pws-inline-error" role="status">
          <span>{t("pws.modelsNeedsReauth")}</span>
          {onOpenAccounts && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onOpenAccounts}
            >
              {t("pws.tab.accounts")}
            </button>
          )}
        </div>
      )}
      {isShowingConfiguredFallback && !hasReauthRequirement && (
        <p className="muted text-label" style={{ marginBottom: 10 }}>
          {t("pws.modelsConfiguredFallback")}
        </p>
      )}
    </>
  );
}
