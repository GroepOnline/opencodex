import { useT } from "../i18n/shared";
import { useRoleGate } from "../role-context";
import { IconAlert, IconPause, IconPlay, IconX } from "../icons";
import { displayAccountId } from "../lib/privacy";
import type { CodexAccountEntry } from "./codex-account-pool-types";
import type { CodexAccountModeState } from "../codex-multi-state";
import QuotaBars from "./QuotaBars";
import {
  CodexPauseToggleLabel,
  CodexTicketBadge,
} from "./codex-account-pool-helpers";
import {
  doctorCopyButtonLabel,
  formatOAuthHealthLabel,
  formatOAuthHealthSummary,
  oauthHealthBadgeClass,
  oauthHealthIsCooldown,
  oauthHealthShowsDoctor,
  oauthHealthShowsReauth,
} from "../oauth-health-display";

export function CodexAccountPoolCards({
  pool,
  activeId,
  accountModeState,
  switchActionLabel,
  threshold,
  onOpenReset,
  onSwitch,
  onTogglePause,
  pauseUpdatingId,
  pauseBusy,
  onReauth,
  onEditAlias,
  onRemove,
  onCopyDoctor,
  doctorCopyOutcomeFor,
}: {
  pool: CodexAccountEntry[];
  activeId: string | null;
  accountModeState: CodexAccountModeState | null;
  switchActionLabel: string;
  threshold: number;
  onOpenReset: (account: CodexAccountEntry) => void;
  onSwitch: (account: CodexAccountEntry) => void;
  onTogglePause: (account: CodexAccountEntry) => void;
  pauseUpdatingId: string | null;
  pauseBusy: boolean;
  onReauth: (id: string) => void;
  onEditAlias: (account: CodexAccountEntry) => void;
  onRemove: (id: string) => void;
  onCopyDoctor?: (accountId: string) => void;
  doctorCopyOutcomeFor?: (accountId: string) => "copied" | "unavailable" | null;
}) {
  const t = useT();
  const operatorGate = useRoleGate("operator");
  const ownerGate = useRoleGate("owner");
  const isNext = (account: CodexAccountEntry) =>
    !account.paused && activeId === account.id;

  return (
    <>
      {pool.map((a) => {
        const healthStatus = a.health?.status;
        const showReauth =
          Boolean(a.needsReauth) || oauthHealthShowsReauth(healthStatus);
        const inCooldown = oauthHealthIsCooldown(healthStatus);
        const healthLabel = formatOAuthHealthLabel(t, a.health);
        const healthSummary = formatOAuthHealthSummary(
          t,
          "codex",
          a.id,
          a.health,
        );
        return (
          <div
            key={a.id}
            className={`card ${isNext(a) ? "card-active" : ""}`}
            style={{ marginBottom: 8 }}
          >
            <div className="card-head">
              <span
                className={`dot ${showReauth ? "dot-amber" : isNext(a) ? "dot-blue" : "dot-muted"}`}
              />
              <strong>{a.alias ?? a.email}</strong>
              <span className="card-badges">
                {a.plan && <span className="badge badge-green">{a.plan}</span>}
                {a.paused && (
                  <span
                    className="badge badge-muted"
                    title={t("codexAuth.pausedHint")}
                  >
                    {t("codexAuth.paused")}
                  </span>
                )}
                <CodexTicketBadge
                  t={t}
                  account={a}
                  onClick={() => onOpenReset(a)}
                />
                {healthLabel && (
                  <span
                    className={oauthHealthBadgeClass(
                      healthStatus,
                      a.health?.reason,
                    )}
                  >
                    {healthLabel}
                  </span>
                )}
                {showReauth && !healthLabel && (
                  <span className="badge badge-amber">
                    {t("codexAuth.needsReauth")}
                  </span>
                )}
                {isNext(a) && !showReauth && !inCooldown && (
                  <span className="badge badge-primary">
                    {t(
                      accountModeState === "direct"
                        ? "codexAuth.poolPrepared"
                        : "codexAuth.nextSession",
                    )}
                  </span>
                )}
              </span>
              {!a.paused && !isNext(a) && !showReauth && !inCooldown && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm codex-account-switch"
                  disabled={!operatorGate.allowed}
                  aria-disabled={!operatorGate.allowed || undefined}
                  title={operatorGate.reason ?? undefined}
                  onClick={() => onSwitch(a)}
                >
                  {switchActionLabel}
                </button>
              )}
              <button
                type="button"
                className={`btn btn-sm ${showReauth ? "btn-primary" : "btn-ghost"} codex-auth-action-btn`}
                disabled={!ownerGate.allowed}
                aria-disabled={!ownerGate.allowed || undefined}
                onClick={() => onReauth(a.id)}
                title={ownerGate.reason ?? t("codexAuth.reauthenticate")}
              >
                {t("codexAuth.reauthenticate")}
              </button>
              {onCopyDoctor && oauthHealthShowsDoctor(healthStatus) && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm codex-auth-action-btn"
                  onClick={() => onCopyDoctor(a.id)}
                >
                  <span aria-live="polite">
                    {doctorCopyButtonLabel(t, doctorCopyOutcomeFor?.(a.id))}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm btn-ghost codex-auth-action-btn"
                onClick={() => onTogglePause(a)}
                disabled={pauseBusy || !operatorGate.allowed}
                aria-disabled={!operatorGate.allowed || undefined}
                title={
                  operatorGate.reason ??
                  (a.paused ? t("codexAuth.pausedHint") : undefined)
                }
                aria-label={
                  a.paused
                    ? `${t("codexAuth.resume")}. ${t("codexAuth.pausedHint")}`
                    : t("codexAuth.pause")
                }
              >
                {a.paused ? <IconPlay width={15} /> : <IconPause width={15} />}
                <CodexPauseToggleLabel
                  t={t}
                  paused={a.paused}
                  saving={pauseUpdatingId === a.id}
                />
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={!ownerGate.allowed}
                aria-disabled={!ownerGate.allowed || undefined}
                title={ownerGate.reason ?? undefined}
                onClick={() => void onEditAlias(a)}
              >
                {t("prov.editAlias")}
              </button>
              <button
                type="button"
                className="btn-icon btn-icon-danger card-right"
                aria-label={`${t("common.remove")} — ${a.email}`}
                title={ownerGate.reason ?? `${t("common.remove")} — ${a.email}`}
                disabled={!ownerGate.allowed}
                aria-disabled={!ownerGate.allowed || undefined}
                onClick={(e) => {
                  e.stopPropagation();
                  void onRemove(a.id);
                }}
              >
                <IconX width={15} />
              </button>
            </div>
            <div className="card-sub">
              {a.email}
              {a.plan ? ` · ${a.plan}` : ""} · {t("prov.accountId")}:{" "}
              {displayAccountId(a.id)}
            </div>
            {healthSummary && (
              <div className="card-sub faint">{healthSummary}</div>
            )}
            {inCooldown && (
              <div className="card-sub faint">
                {t("pws.healthCooldownHint")}
              </div>
            )}
            {showReauth ? (
              <div className="card-sub faint">
                {t("codexAuth.tokenExpired")}
              </div>
            ) : (
              !inCooldown && (
                <QuotaBars
                  quota={a.quota}
                  plan={a.plan}
                  threshold={threshold}
                  t={t}
                  pending={a.quota == null}
                />
              )
            )}
          </div>
        );
      })}
    </>
  );
}

export function CodexAccountPoolReauthBanner({
  onReauth,
}: {
  onReauth: () => void;
}) {
  const t = useT();
  const ownerGate = useRoleGate("owner");
  return (
    <div
      className="notice-warn"
      style={{
        marginBottom: 12,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
      }}
    >
      <span>
        <IconAlert width={15} /> {t("codexAuth.tokenExpired")}
      </span>
      <button
        type="button"
        className="btn btn-primary btn-sm"
        onClick={onReauth}
        disabled={!ownerGate.allowed}
        aria-disabled={!ownerGate.allowed || undefined}
        title={ownerGate.reason ?? t("codexAuth.reauthenticate")}
      >
        {t("codexAuth.reauthenticate")}
      </button>
    </div>
  );
}
