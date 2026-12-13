import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { IconChevronDown, IconLogOut, IconUser } from "../../icons";
import { useT } from "../../i18n/shared";
import type { SessionIdentitySource } from "../../session-identity";

export default function SessionIdentity({
  email,
  source = "oidc",
}: {
  email: string | null;
  source?: SessionIdentitySource;
}) {
  if (!email) return null;
  return <AccountMenu key={email} email={email} source={source} />;
}

function AccountMenu({
  email,
  source,
}: {
  email: string;
  source: SessionIdentitySource;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const triggerId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const signOutRef = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    if (!open) return;
    signOutRef.current?.focus();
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

  const statusLabel =
    source === "cf-access"
      ? t("session.signedInViaCloudflare")
      : t("session.signedInViaChefGroep");

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (open) signOutRef.current?.focus();
      else setOpen(true);
    }
  };

  return (
    <div className="session-identity-menu" ref={containerRef}>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        className="session-identity session-identity-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={t("session.accountMenu", { email })}
        title={t("session.signedInAs", { email })}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={handleTriggerKeyDown}
      >
        <IconUser size={15} aria-hidden />
        <span className="session-identity-email">{email}</span>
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
            <p className="session-popover-email">{email}</p>
            <p className="session-popover-status">{statusLabel}</p>
          </div>
          <hr className="session-popover-divider" />
          <div className="session-popover-actions">
            <a
              ref={signOutRef}
              href="/oauth/logout"
              role="menuitem"
              className="session-popover-item"
              onClick={() => setOpen(false)}
            >
              <IconLogOut size={15} aria-hidden />
              <span>{t("session.signOut")}</span>
            </a>
          </div>
        </div>
      )}
    </div>
  );
}
