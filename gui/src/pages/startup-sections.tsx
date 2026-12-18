import type { ReactNode } from "react";
import { useState } from "react";
import { useI18n, type TKey } from "../i18n/shared";
import {
  recommendedStartupCommand,
  startupRiskDetailKey,
} from "../startup-health-ui";
import { IconAlert, IconCheck, IconChevron, IconPower } from "../icons";
import { Panel, PanelHeader } from "../components/primitives/panel";
import {
  CollapsibleGroup,
  CollapsibleGroupHead,
  CollapsibleGroupName,
  CollapsibleGroupToggle,
} from "../components/primitives/collapsible-group";
import { StatGroup } from "../components/primitives/stat";
import type {
  StartupHealthData,
  StartupInstallAction,
  TrayStatusData,
} from "./startup-shared";
import { PROTECTION_KEYS, STATUS_KEYS, SUMMARY_KEYS } from "./startup-shared";

function StartupStateBadge({
  ok,
  yes,
  no,
}: {
  ok: boolean;
  yes: string;
  no: string;
}) {
  return (
    <span className={`badge ${ok ? "badge-green" : "badge-amber"}`}>
      {ok ? yes : no}
    </span>
  );
}

function StartupStateItem({
  label,
  value,
}: {
  label: ReactNode;
  value: ReactNode;
}) {
  return (
    <section className="stat stat--text">
      <div className="label">{label}</div>
      <div className="value">{value}</div>
    </section>
  );
}

export function StartupHeroSection({
  failed,
  data,
}: {
  failed: boolean;
  data: StartupHealthData;
}) {
  const { t } = useI18n();
  const statusClass = failed
    ? "startup-hero--risk"
    : data.status === "protected"
      ? "startup-hero--safe"
      : data.status === "at-risk"
        ? "startup-hero--risk"
        : "startup-hero--native";
  const StatusIcon =
    failed || data.status === "at-risk" ? IconAlert : IconCheck;

  const routingKey: TKey =
    data.routingKind === "opencodex-local"
      ? "startup.routing.proxy"
      : data.routingKind === "custom-local"
        ? "startup.routing.customLocal"
        : data.routingKind === "custom-remote"
          ? "startup.routing.customRemote"
          : data.routingKind === "unknown"
            ? "startup.routing.unknown"
            : "startup.routing.native";

  const heroTitleId = "startup-hero-title";

  return (
    <>
      <Panel
        className={`panel startup-hero ${statusClass}`}
        titleId={heroTitleId}
        aria-live="polite"
      >
        <div className="startup-hero-icon">
          <StatusIcon />
        </div>
        <div className="startup-hero-copy">
          <span
            className={`badge ${failed || data.status === "at-risk" ? "badge-amber" : "badge-green"}`}
          >
            {t(failed ? "startup.status.atRisk" : STATUS_KEYS[data.status])}
          </span>
          <h3 id={heroTitleId}>
            {t(failed ? "startup.error" : SUMMARY_KEYS[data.status])}
          </h3>
          <p>
            {failed
              ? t("startup.staleData")
              : data.status === "at-risk"
                ? t(startupRiskDetailKey(data))
                : t("startup.safeDetail")}
          </p>
        </div>
      </Panel>

      <StatGroup className="startup-state-grid" label={t("startup.title")}>
        <StartupStateItem label={t("startup.routing")} value={t(routingKey)} />
        <StartupStateItem
          label={t("startup.restartProtection")}
          value={t(PROTECTION_KEYS[data.protection])}
        />
        <StartupStateItem
          label={t("startup.preference")}
          value={t(
            data.autostartEnabled ? "startup.enabled" : "startup.disabled",
          )}
        />
      </StatGroup>
    </>
  );
}

export function StartupDetailsSection({
  data,
  failed,
  loading = false,
  installBusy,
  installResult,
  onInstall,
}: {
  data: StartupHealthData;
  failed: boolean;
  loading?: boolean;
  installBusy: StartupInstallAction | null;
  installResult: {
    kind: "success" | "error";
    action: StartupInstallAction;
    repair?: boolean;
    detail?: string;
  } | null;
  onInstall: (
    action: StartupInstallAction,
    opts?: { repair?: boolean },
  ) => void;
}) {
  const { t } = useI18n();
  // Repair only rewrites stale assets — conflict/disabled need uninstall/reinstall, not repair.
  const serviceNeedsRepair =
    data.serviceSupported &&
    data.serviceInstalled &&
    data.serviceStale &&
    !data.serviceConflict;
  const shimNeedsRepair = data.shimInstalled && !data.shimHealthy;
  const actionsDisabled = installBusy !== null || failed || loading;
  const detailsTitleId = "startup-details-title";

  return (
    <Panel className="panel startup-details" titleId={detailsTitleId}>
      <PanelHeader
        titleId={detailsTitleId}
        title={t("startup.details")}
        actions={<span className="muted mono">{data.platform}</span>}
      />
      <div className="startup-detail-row">
        <div>
          <strong>{t("startup.service")}</strong>
          <span>{t("startup.serviceHint")}</span>
        </div>
        <div className="startup-detail-actions">
          <StartupStateBadge
            ok={data.serviceViable}
            yes={t("startup.viable")}
            no={t(
              data.serviceConflict
                ? "startup.conflict"
                : data.serviceStale
                  ? "startup.stale"
                  : data.serviceInstalled
                    ? "startup.unhealthy"
                    : data.serviceSupported
                      ? "startup.notInstalled"
                      : "startup.unsupported",
            )}
          />
          {data.serviceSupported && !data.serviceInstalled && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              aria-label={`${t("startup.service")} - ${t("startup.install")}`}
              disabled={actionsDisabled}
              onClick={() => onInstall("install-service")}
            >
              {t(
                installBusy === "install-service"
                  ? "startup.installing"
                  : "startup.install",
              )}
            </button>
          )}
          {serviceNeedsRepair && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              aria-label={`${t("startup.service")} - ${t("startup.repair")}`}
              disabled={actionsDisabled}
              onClick={() => onInstall("install-service", { repair: true })}
            >
              {t(
                installBusy === "install-service"
                  ? "startup.repairing"
                  : "startup.repair",
              )}
            </button>
          )}
        </div>
      </div>
      <div className="startup-detail-row">
        <div>
          <strong>{t("startup.shim")}</strong>
          <span>{t("startup.shimHint")}</span>
        </div>
        <div className="startup-detail-actions">
          <StartupStateBadge
            ok={data.shimHealthy && data.autostartEnabled}
            yes={t(
              data.shimCoverage === "cli-only"
                ? "startup.cliOnly"
                : "startup.healthy",
            )}
            no={t(
              data.shimInstalled
                ? data.shimHealthy && !data.autostartEnabled
                  ? "startup.installedDisabled"
                  : "startup.stale"
                : "startup.notInstalled",
            )}
          />
          {!data.shimInstalled && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              aria-label={`${t("startup.shim")} - ${t("startup.install")}`}
              disabled={actionsDisabled}
              onClick={() => onInstall("install-shim")}
            >
              {t(
                installBusy === "install-shim"
                  ? "startup.installing"
                  : "startup.install",
              )}
            </button>
          )}
          {shimNeedsRepair && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              aria-label={`${t("startup.shim")} - ${t("startup.repair")}`}
              disabled={actionsDisabled}
              onClick={() => onInstall("install-shim", { repair: true })}
            >
              {t(
                installBusy === "install-shim"
                  ? "startup.repairing"
                  : "startup.repair",
              )}
            </button>
          )}
        </div>
      </div>
      {installResult && (
        <div
          className={`notice ${installResult.kind === "success" ? "notice-ok" : "notice-warn"} startup-action-notice`}
          role="status"
          aria-live="polite"
        >
          {installResult.kind === "success"
            ? installResult.action === "install-service"
              ? t(
                  installResult.repair
                    ? "startup.serviceRepaired"
                    : "startup.serviceInstalled",
                )
              : t(
                  installResult.repair
                    ? "startup.shimRepaired"
                    : "startup.shimInstalled",
                )
            : `${t("startup.installFailed")} ${installResult.detail ?? ""}`}
        </div>
      )}
    </Panel>
  );
}

export function StartupTraySection({
  tray,
  trayLoading,
  trayError,
  trayBusy,
  onTrayAction,
}: {
  tray: TrayStatusData | null;
  trayLoading: boolean;
  trayError: boolean;
  trayBusy: boolean;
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
        {trayLoading || trayError || !tray ? (
          <span className="badge badge-amber">
            {t(
              trayLoading ? "startup.tray.loading" : "startup.tray.unavailable",
            )}
          </span>
        ) : (
          <StartupStateBadge
            ok={tray.running && !tray.stale}
            yes={t("startup.tray.running")}
            no={t(
              tray.stale
                ? "startup.tray.stale"
                : tray.installed
                  ? "startup.tray.stopped"
                  : "startup.tray.notInstalled",
            )}
          />
        )}
      </div>
      <div className="startup-tray-buttons">
        {!trayLoading &&
          !trayError &&
          tray &&
          !tray.installed &&
          !tray.stale && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={trayBusy}
              onClick={() => onTrayAction("install")}
            >
              {t("startup.tray.install")}
            </button>
          )}
        {!trayLoading &&
          !trayError &&
          tray?.installed &&
          !tray.stale &&
          !tray.running && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={trayBusy}
              onClick={() => onTrayAction("start")}
            >
              {t("startup.tray.start")}
            </button>
          )}
        {!trayLoading && !trayError && tray?.running && !tray.stale && (
          <button
            type="button"
            className="btn btn-ghost"
            disabled={trayBusy}
            onClick={() => onTrayAction("stop")}
          >
            {t("startup.tray.stop")}
          </button>
        )}
        {!trayLoading &&
          !trayError &&
          tray &&
          (tray.installed || tray.stale) && (
            <button
              type="button"
              className="btn btn-danger"
              disabled={trayBusy}
              onClick={() => {
                if (window.confirm(t("startup.tray.uninstall")))
                  onTrayAction("uninstall");
              }}
            >
              {t("startup.tray.uninstall")}
            </button>
          )}
      </div>
      {(trayError || tray?.stale) && (
        <div className="notice notice-warn startup-tray-error" role="alert">
          {t("startup.tray.error")}
        </div>
      )}
    </Panel>
  );
}

export function StartupRecoverySection({
  data,
  copied,
  onCopy,
}: {
  data: StartupHealthData;
  copied: string | null;
  onCopy: (command: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(true);
  const recoveryTitleId = "startup-recovery-title";
  const recommended = recommendedStartupCommand(data);

  return (
    <CollapsibleGroup
      collapsed={!open}
      labelledBy={recoveryTitleId}
      className="startup-recovery"
    >
      <CollapsibleGroupHead collapsed={!open}>
        <CollapsibleGroupToggle
          titleId={recoveryTitleId}
          controls="startup-recovery-body"
          expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          <IconChevron
            className="ocx-chevron"
            width={15}
            height={15}
            aria-hidden="true"
          />
          <CollapsibleGroupName>{t("startup.recovery")}</CollapsibleGroupName>
        </CollapsibleGroupToggle>
      </CollapsibleGroupHead>
      {open ? (
        <div id="startup-recovery-body" className="ocx-group-body">
          <Panel
            className="panel startup-actions"
            titleId="startup-recovery-panel"
          >
            <p className="muted">
              {t(
                data.routingKind === "custom-local"
                  ? "startup.riskDetailCustomLocal"
                  : "startup.recoveryHint",
              )}
            </p>
            {data.routingKind !== "custom-local" && (
              <div className="startup-command-list">
                {data.serviceSupported && (
                  <div className="startup-command-row">
                    <div>
                      <strong>{t("startup.command.service")}</strong>
                      <code>{data.commands.installService}</code>
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => onCopy(data.commands.installService)}
                    >
                      {copied === data.commands.installService
                        ? t("startup.copied")
                        : t("startup.copy")}
                    </button>
                  </div>
                )}
                <div className="startup-command-row">
                  <div>
                    <strong>{t("startup.command.shim")}</strong>
                    <code>{data.commands.installShim}</code>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onCopy(data.commands.installShim)}
                  >
                    {copied === data.commands.installShim
                      ? t("startup.copied")
                      : t("startup.copy")}
                  </button>
                </div>
                <div className="startup-command-row">
                  <div>
                    <strong>{t("startup.command.native")}</strong>
                    <code>{data.commands.restoreNative}</code>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onCopy(data.commands.restoreNative)}
                  >
                    {copied === data.commands.restoreNative
                      ? t("startup.copied")
                      : t("startup.copy")}
                  </button>
                </div>
              </div>
            )}
            {recommended && (
              <div
                className="notice notice-warn startup-action-notice"
                role="alert"
              >
                <IconPower /> {t("startup.recommended", { cmd: recommended })}
              </div>
            )}
          </Panel>
        </div>
      ) : null}
    </CollapsibleGroup>
  );
}
