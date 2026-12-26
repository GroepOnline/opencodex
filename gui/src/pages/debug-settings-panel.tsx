import { useI18n } from "../i18n/shared";
import { useRoleGate } from "../role-context";
import { PageHeader, PageSubtitle } from "../components/primitives/page-header";
import { IconRefresh } from "../icons";
import { Switch } from "../ui";
import type { DebugSettings, LogStream } from "./debug-shared";
import { isDebugFlagEnabled } from "./debug-shared";

export function DebugSettingsPanel({
  debug,
  debugBusy,
  stream,
  onSetFlag,
  onReset,
  onStreamChange,
}: {
  debug: DebugSettings;
  debugBusy: boolean;
  stream: LogStream;
  onSetFlag: (
    flag: "debug" | "usage" | "injection" | "claude",
    enabled: boolean,
  ) => void;
  onReset: () => void;
  onStreamChange: (stream: LogStream) => void;
}) {
  const { t } = useI18n();
  const operatorGate = useRoleGate("operator");

  return (
    <div className="card debug-settings-card">
      <div className="debug-settings-row">
        <div className="debug-flag-list">
          {(["debug", "usage", "injection", "claude"] as const).map((flag) => {
            const checked = isDebugFlagEnabled(debug, flag);
            return (
              <div
                key={flag}
                className="debug-flag"
                title={operatorGate.reason}
              >
                <Switch
                  on={checked}
                  disabled={debugBusy || operatorGate.disabled}
                  label={t(`debug.${flag}`)}
                  onClick={() => onSetFlag(flag, !checked)}
                />
                <span className="text-control">{t(`debug.${flag}`)}</span>
              </div>
            );
          })}
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={debugBusy || operatorGate.disabled}
          title={operatorGate.reason}
          onClick={onReset}
        >
          {t("debug.reset")}
        </button>
      </div>
      {!operatorGate.allowed && operatorGate.reason && (
        <p className="role-gate-hint">{operatorGate.reason}</p>
      )}

      {(debug.enabled || debug.usage || debug.injection) && (
        <div className="debug-stream-row">
          {debug.enabled && (
            <button
              type="button"
              className={`btn btn-sm${stream === "provider" ? " btn-primary" : " btn-ghost"}`}
              onClick={() => onStreamChange("provider")}
            >
              {t("debug.streamProvider")}
            </button>
          )}
          {debug.usage && (
            <button
              type="button"
              className={`btn btn-sm${stream === "usage" ? " btn-primary" : " btn-ghost"}`}
              onClick={() => onStreamChange("usage")}
            >
              {t("debug.streamUsage")}
            </button>
          )}
          {debug.injection && (
            <button
              type="button"
              className={`btn btn-sm${stream === "injection" ? " btn-primary" : " btn-ghost"}`}
              onClick={() => onStreamChange("injection")}
            >
              {t("debug.streamInjection")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function DebugPageHeader({
  embedded,
  refreshing,
  streamEnabled,
  follow,
  onRefresh,
  onFollowChange,
}: {
  embedded?: boolean;
  refreshing: boolean;
  streamEnabled: boolean;
  follow: boolean;
  onRefresh: () => void;
  onFollowChange: (follow: boolean) => void;
}) {
  const { t } = useI18n();

  const actions = (
    <div className="debug-header-actions">
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={refreshing || !streamEnabled}
        onClick={onRefresh}
      >
        <IconRefresh /> {t("debug.refresh")}
      </button>
      <label className="muted text-control debug-follow">
        <input
          type="checkbox"
          checked={follow}
          onChange={(e) => onFollowChange(e.target.checked)}
        />
        {t("debug.follow")}
      </label>
    </div>
  );

  if (embedded) {
    return (
      <>
        <div className="row debug-header-actions debug-header-actions--embedded">
          {actions}
        </div>
        <PageSubtitle>{t("debug.subtitle")}</PageSubtitle>
      </>
    );
  }

  return (
    <PageHeader
      title={t("debug.title")}
      description={t("debug.subtitle")}
      actions={actions}
    />
  );
}
