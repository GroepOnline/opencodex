import type { PermissionDeniedState } from "../api";
import { useT } from "../i18n/shared";
import { IconLock, IconX } from "../icons";

function roleLabelKey(
  role: unknown,
): "rbac.role.viewer" | "rbac.role.operator" | "rbac.role.owner" | null {
  if (role === "owner") return "rbac.role.owner";
  if (role === "operator") return "rbac.role.operator";
  if (role === "viewer") return "rbac.role.viewer";
  return null;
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
  const requiredRoleKey = roleLabelKey(state.requiredRole);
  const activeRoleKey = roleLabelKey(state.role);
  const copy = isOidcForbidden
    ? t("session.oidcForbiddenBanner")
    : requiredRoleKey && activeRoleKey
      ? t("session.insufficientRoleBanner", {
          requiredRole: t(requiredRoleKey),
          role: t(activeRoleKey),
        })
      : requiredRoleKey
        ? t("session.insufficientRoleBannerFallback", {
            requiredRole: t(requiredRoleKey),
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
