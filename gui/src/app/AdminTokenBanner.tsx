import { IconLock } from "../icons";
import { useT } from "../i18n/shared";

export default function AdminTokenBanner({
  onUnlock,
}: {
  onUnlock: () => void;
}) {
  const t = useT();
  return (
    <div className="session-expired-banner admin-token-banner" role="alert">
      <div className="session-expired-banner-inner">
        <IconLock size={15} className="session-expired-icon" aria-hidden />
        <span className="session-expired-copy">
          {t("auth.adminLockedBanner")}{" "}
          <button
            type="button"
            className="session-expired-action admin-token-banner-action"
            onClick={onUnlock}
          >
            {t("auth.unlock")}
          </button>
        </span>
      </div>
    </div>
  );
}
