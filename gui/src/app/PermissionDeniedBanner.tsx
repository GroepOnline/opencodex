import type { PermissionDeniedState } from "../api";
import { useT } from "../i18n/shared";
import { IconLock, IconX } from "../icons";
import type { ManagementRole } from "../management-role";

function roleLabelKey(
  role: ManagementRole,
): "role.viewer" | "role.operator" | "role.owner" {
  if (role === "owner") return "role.owner";
  if (role === "operator") return "role.operator";
  return "role.viewer";
}

export default function PermissionDeniedBanner({
  state,
  onDismiss,
}: {
  state: PermissionDeniedState;
  onDismiss: () => void;
}) {
  const t = useT();
  if (!state.denied) return null;

  const isOidcForbidden = state.code === "oidc_forbidden";
  const copy = isOidcForbidden
    ? t("session.oidcForbiddenBanner")
    : state.requiredRole && state.role
      ? t("session.insufficientRoleBanner", {
          requiredRole: t(roleLabelKey(state.requiredRole)),
          role: t(roleLabelKey(state.role)),
        })
      : state.requiredRole
        ? t("session.insufficientRoleBannerFallback", {
            requiredRole: t(roleLabelKey(state.requiredRole)),
          })
        : t("session.insufficientRoleGeneric");

  return (
    <div
      className="session-expired-banner permission-denied-banner"
      role="alert"
    >
      <div className="session-expired-banner-inner">
        <IconLock size={15} className="session-expired-icon" aria-hidden />
        <span className="session-expired-copy">
          {copy}
          {isOidcForbidden && (
            <>
              {" "}
              <a href="/oauth/logout" className="session-expired-action">
                {t("session.signOutSwitch")}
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
