import { IconAlert } from "../icons";
import { useT } from "../i18n/shared";

export default function SessionExpiredBanner({
  signInHref,
}: {
  signInHref: string;
}) {
  const t = useT();
  return (
    <div className="session-expired-banner" role="alert">
      <div className="session-expired-banner-inner">
        <IconAlert size={15} className="session-expired-icon" aria-hidden />
        <span className="session-expired-copy">
          {t("session.expiredBanner")}{" "}
          <a href={signInHref} className="session-expired-action">
            {t("session.signInAgain")}
          </a>
        </span>
      </div>
    </div>
  );
}
