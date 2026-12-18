import { IconLock, IconX } from "../icons";
import { useT } from "../i18n/shared";
import type { PermissionDeniedState } from "../api";
import type { ManagementRole } from "../session-identity";

function roleLabelKey(
  role: ManagementRole,
): "session.role.viewer" | "session.role.operator" | "session.role.owner" {
  if (role === "owner") return "session.role.owner";
  if (role === "operator") return "session.role.operator";
  return "session.role.viewer";
}

export default function PermissionDeniedBanner({
  denied,
  onDismiss,
}: {
  denied: PermissionDeniedState;
  onDismiss: () => void;
}) {
  const t = useT();
  const isForbidden = denied.code === "oidc_forbidden";

  let message: string;
  if (isForbidden) {
    message = t("auth.oidcForbiddenBanner");
  } else if (denied.role && denied.requiredRole) {
    message = t("auth.insufficientRoleBanner", {
      role: t(roleLabelKey(denied.role)),
      requiredRole: t(roleLabelKey(denied.requiredRole)),
    });
  } else if (denied.requiredRole) {
    message = t("auth.insufficientRoleRequiredOnlyBanner", {
      requiredRole: t(roleLabelKey(denied.requiredRole)),
    });
  } else {
    message = t("auth.insufficientRoleGenericBanner");
  }

  return (
    <div
      className="session-expired-banner permission-denied-banner"
      role="alert"
    >
      <div className="session-expired-banner-inner">
        <IconLock size={15} className="session-expired-icon" aria-hidden />
        <span className="session-expired-copy">
          {message}
          {isForbidden && (
            <>
              {" "}
              <a href="/oauth/logout" className="session-expired-action">
                {t("auth.signOutAndSwitch")}
              </a>
            </>
          )}
        </span>
        <button
          type="button"
          className="permission-denied-dismiss"
          aria-label={t("common.close")}
          onClick={onDismiss}
        >
          <IconX size={15} aria-hidden />
        </button>
      </div>
    </div>
  );
}
