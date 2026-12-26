import { useI18n } from "../i18n/shared";
import { RoleGate } from "../role-context";
import { IconPower } from "../icons";
import { Panel, PanelHeader } from "../components/primitives/panel";
import type { TrayStatusData } from "./startup-shared";

export function StartupTraySection({
  tray,
  isTrayLoading,
  hasTrayError,
  isTrayBusy,
  onTrayAction,
}: {
  tray: TrayStatusData | null;
  isTrayLoading: boolean;
  hasTrayError: boolean;
  isTrayBusy: boolean;
  onTrayAction: (action: "install" | "start" | "stop" | "uninstall") => void;
}) {
  const { t } = useI18n();
  const trayTitleId = "startup-tray-title";

  return (
    <Panel className="panel startup-actions" titleId={trayTitleId}>
      <PanelHeader
        titleId={trayTitleId}
        title={t("startup.tray.title")}
        actions={<IconPower />}
      />
      <p className="muted">{t("startup.tray.hint")}</p>
      <div className="startup-detail-row">
        <div>
          <strong>{t("startup.tray.login")}</strong>
          <span>{t("startup.tray.notProtection")}</span>
        </div>
        {isTrayLoading || hasTrayError || !tray ? (
          <span className="badge badge-amber">
            {t(
              isTrayLoading
                ? "startup.tray.loading"
                : "startup.tray.unavailable",
            )}
          </span>
        ) : (
          <span
            className={`badge ${tray.running && !tray.stale ? "badge-green" : "badge-amber"}`}
          >
            {tray.running && !tray.stale
              ? t("startup.tray.running")
              : t(
                  tray.stale
                    ? "startup.tray.stale"
                    : tray.installed
                      ? "startup.tray.stopped"
                      : "startup.tray.notInstalled",
                )}
          </span>
        )}
      </div>
      <RoleGate requiredRole="owner" showHint>
        <div className="startup-tray-buttons">
          {!isTrayLoading &&
            !hasTrayError &&
            tray &&
            !tray.installed &&
            !tray.stale && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={isTrayBusy}
                onClick={() => onTrayAction("install")}
              >
                {t("startup.tray.install")}
              </button>
            )}
          {!isTrayLoading &&
            !hasTrayError &&
            tray?.installed &&
            !tray.stale &&
            !tray.running && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={isTrayBusy}
                onClick={() => onTrayAction("start")}
              >
                {t("startup.tray.start")}
              </button>
            )}
          {!isTrayLoading && !hasTrayError && tray?.running && !tray.stale && (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={isTrayBusy}
              onClick={() => onTrayAction("stop")}
            >
              {t("startup.tray.stop")}
            </button>
          )}
          {!isTrayLoading &&
            !hasTrayError &&
            tray &&
            (tray.installed || tray.stale) && (
              <button
                type="button"
                className="btn btn-danger"
                disabled={isTrayBusy}
                onClick={() => {
                  if (window.confirm(t("startup.tray.uninstall")))
                    onTrayAction("uninstall");
                }}
              >
                {t("startup.tray.uninstall")}
              </button>
            )}
        </div>
      </RoleGate>
      {(hasTrayError || tray?.stale) && (
        <div className="notice notice-warn startup-tray-error" role="alert">
          {t("startup.tray.error")}
        </div>
      )}
    </Panel>
  );
}
