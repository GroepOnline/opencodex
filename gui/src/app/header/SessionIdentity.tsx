import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import {
  IconAlert,
  IconChevronDown,
  IconLogIn,
  IconLogOut,
  IconUser,
} from "../../icons";
import { useT } from "../../i18n/shared";
import type {
  ManagementRole,
  SessionIdentitySource,
} from "../../session-identity";

function roleLabelKey(
  role: ManagementRole,
): "role.viewer" | "role.operator" | "role.owner" {
  if (role === "owner") return "role.owner";
  if (role === "operator") return "role.operator";
  return "role.viewer";
}

function logoutHrefFor(source: SessionIdentitySource): string | null {
  if (source === "oidc") return "/oauth/logout";
  if (source === "cf-access") return "/cdn-cgi/access/logout";
  return null;
}

export default function SessionIdentity({
  email,
  source = "oidc",
  role = null,
  expired = false,
  signInHref = "/oauth/login",
}: {
  email: string | null;
  source?: SessionIdentitySource;
  role?: ManagementRole | null;
  expired?: boolean;
  signInHref?: string;
}) {
  if (!email && !expired) return null;
  return (
    <AccountMenu
      key={`${email ?? ""}:${expired ? "expired" : "active"}`}
      email={email}
      source={source}
      role={role}
      expired={expired}
      signInHref={signInHref}
    />
  );
}

function AccountMenu({
  email,
  source,
  role,
  expired,
  signInHref,
}: {
  email: string | null;
  source: SessionIdentitySource;
  role: ManagementRole | null;
  expired: boolean;
  signInHref: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const triggerId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const actionRef = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    if (!open) return;
    actionRef.current?.focus();
    const closeIfOutside = (event: MouseEvent | FocusEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", closeIfOutside);
    document.addEventListener("focusin", closeIfOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", closeIfOutside);
      document.removeEventListener("focusin", closeIfOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const logoutHref = logoutHrefFor(source);
  const roleLabel = role ? t(roleLabelKey(role)) : null;
  const statusLabel = expired
    ? t("session.expiredStatus")
    : source === "cf-access"
      ? t("session.signedInViaCloudflare")
      : source === "oidc"
        ? t("session.signedInViaChefGroep")
        : null;

  const actionHref = expired ? signInHref : logoutHref;

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (open) actionRef.current?.focus();
      else setOpen(true);
    }
  };

  const triggerAriaLabel = expired
    ? t("session.expiredAccountMenu")
    : roleLabel
      ? t("session.accountMenuWithRole", {
          email: email ?? "",
          role: roleLabel,
        })
      : t("session.accountMenu", { email: email ?? "" });
  const triggerTitle = expired
    ? t("session.expiredStatus")
    : t("session.signedInAs", { email: email ?? "" });

  return (
    <div className="session-identity-menu" ref={containerRef}>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        className={`session-identity session-identity-trigger${expired ? " session-identity--expired" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={triggerAriaLabel}
        title={triggerTitle}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={handleTriggerKeyDown}
      >
        {expired ? (
          <IconAlert
            size={15}
            className="session-identity-expired-icon"
            aria-hidden
          />
        ) : (
          <IconUser size={15} aria-hidden />
        )}
        <span
          className={
            expired
              ? "session-identity-expired-label"
              : "session-identity-email"
          }
        >
          {expired ? t("session.expiredChip") : email}
        </span>
        {!expired && roleLabel && role && (
          <span
            className={`session-role-badge session-role-badge--${role}`}
            aria-hidden="true"
          >
            {roleLabel}
          </span>
        )}
        <IconChevronDown
          size={13}
          className={`session-identity-chevron${open ? " is-open" : ""}`}
          aria-hidden
        />
      </button>

      {open && (
        <div
          id={menuId}
          role="menu"
          aria-labelledby={triggerId}
          className="session-popover"
        >
          <div className="session-popover-header">
            {email && <p className="session-popover-email">{email}</p>}
            {!expired && roleLabel && role && (
              <span
                className={`session-role-badge session-role-badge--${role} session-popover-role`}
              >
                {roleLabel}
              </span>
            )}
            {statusLabel && (
              <p className="session-popover-status">{statusLabel}</p>
            )}
          </div>
          {actionHref && (
            <>
              <hr className="session-popover-divider" />
              <div className="session-popover-actions">
                <a
                  ref={actionRef}
                  href={actionHref}
                  role="menuitem"
                  className="session-popover-item"
                  onClick={() => setOpen(false)}
                >
                  {expired ? (
                    <IconLogIn size={15} aria-hidden />
                  ) : (
                    <IconLogOut size={15} aria-hidden />
                  )}
                  <span>
                    {expired ? t("session.signInAgain") : t("session.signOut")}
                  </span>
                </a>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
