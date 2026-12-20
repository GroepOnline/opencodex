import { useId, useState, type FormEvent } from "react";
import type { TFn } from "../../../i18n/shared";
import { IconAlert } from "../../../icons";
import { Notice } from "../../../ui";
import { Panel, PanelHeader } from "../../../components/primitives/panel";
import { Badge } from "../../../components/primitives/badge";
import { ProgressTrack } from "../../../components/primitives/progress-track";
import {
  SegmentedControl,
  SegmentedOption,
} from "../../../components/primitives/segmented-control";
import { formatTokens } from "../../../format-tokens";
import { useBudgetData } from "../hooks/useBudgetData";
import {
  budgetProgressRatio,
  budgetTone,
  formatEur,
  type BudgetAlertAction,
  type BudgetEnforcementMode,
  type SanitizedBudgetConfig,
  type WebhookDeliveryRecord,
} from "../model/budgets";

interface BudgetFormDraft {
  tokenDaily: string;
  tokenWeekly: string;
  costDailyEur: string;
  enforcementMode: BudgetEnforcementMode;
  alertActions: BudgetAlertAction[];
  webhookUrl: string;
  webhookSecret: string;
  isSecretCleared: boolean;
}

function draftFromConfig(config?: SanitizedBudgetConfig): BudgetFormDraft {
  return {
    tokenDaily:
      config?.tokenDaily !== undefined ? String(config.tokenDaily) : "",
    tokenWeekly:
      config?.tokenWeekly !== undefined ? String(config.tokenWeekly) : "",
    costDailyEur:
      config?.costDailyEur !== undefined ? String(config.costDailyEur) : "",
    enforcementMode: config?.enforcementMode ?? "alert",
    alertActions: config?.alertActions ? [...config.alertActions] : ["log"],
    webhookUrl: config?.webhookUrl ?? "",
    webhookSecret: "",
    isSecretCleared: false,
  };
}

function sameAlertActions(
  a: BudgetAlertAction[],
  b: BudgetAlertAction[],
): boolean {
  if (a.length !== b.length) return false;
  const remaining = new Map<BudgetAlertAction, number>();
  for (const item of b) remaining.set(item, (remaining.get(item) ?? 0) + 1);
  for (const item of a) {
    const count = remaining.get(item) ?? 0;
    if (count === 0) return false;
    remaining.set(item, count - 1);
  }
  return true;
}

function isDraftDirty(
  draft: BudgetFormDraft,
  config: SanitizedBudgetConfig,
): boolean {
  const baseline = draftFromConfig(config);
  return (
    draft.tokenDaily.trim() !== baseline.tokenDaily.trim() ||
    draft.tokenWeekly.trim() !== baseline.tokenWeekly.trim() ||
    draft.costDailyEur.trim() !== baseline.costDailyEur.trim() ||
    draft.enforcementMode !== baseline.enforcementMode ||
    !sameAlertActions(draft.alertActions, baseline.alertActions) ||
    draft.webhookUrl.trim() !== baseline.webhookUrl.trim() ||
    draft.webhookSecret.trim().length > 0 ||
    (draft.isSecretCleared && config.hasWebhookSecret)
  );
}

function sameDraft(left: BudgetFormDraft, right: BudgetFormDraft): boolean {
  return (
    left.tokenDaily === right.tokenDaily &&
    left.tokenWeekly === right.tokenWeekly &&
    left.costDailyEur === right.costDailyEur &&
    left.enforcementMode === right.enforcementMode &&
    sameAlertActions(left.alertActions, right.alertActions) &&
    left.webhookUrl === right.webhookUrl &&
    left.webhookSecret === right.webhookSecret &&
    left.isSecretCleared === right.isSecretCleared
  );
}

function parsePositiveInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isInteger(num) && num > 0 ? num : Number.NaN;
}

function parsePositiveFloat(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) && num > 0 ? num : Number.NaN;
}

function DeliveryStatusBadge({
  status,
  t,
}: {
  status: WebhookDeliveryRecord["status"];
  t: TFn;
}) {
  if (status === "delivered") {
    return (
      <Badge variant="secondary">{t("usage.budgets.deliveryDelivered")}</Badge>
    );
  }
  if (status === "rejected") {
    return (
      <Badge variant="destructive">{t("usage.budgets.deliveryRejected")}</Badge>
    );
  }
  return (
    <Badge variant="destructive">{t("usage.budgets.deliveryFailed")}</Badge>
  );
}

function BudgetMeter({
  label,
  actualText,
  limitText,
  ratio,
  tone,
}: {
  label: string;
  actualText: string;
  limitText: string;
  ratio: number;
  tone: "ok" | "warn" | "err";
}) {
  const fillClass =
    tone === "err"
      ? "budget-bar-fill budget-bar-fill-err"
      : tone === "warn"
        ? "budget-bar-fill budget-bar-fill-warn"
        : "budget-bar-fill";
  return (
    <div className="budget-meter">
      <div className="budget-meter-head">
        <span className="budget-meter-label">{label}</span>
        <span className="budget-meter-value mono">
          {actualText} / {limitText}
        </span>
      </div>
      <ProgressTrack
        value={ratio * 100}
        max={100}
        label={label}
        className="budget-bar-track"
        fillClassName={fillClass}
      />
    </div>
  );
}

export default function UsageBudgetsPanel({
  apiBase,
  locale,
  t,
}: {
  apiBase: string;
  locale: string;
  t: TFn;
}) {
  const {
    status,
    deliveries,
    isLoading,
    isSaving,
    isTestingWebhook,
    error,
    deliveriesError,
    saveMessage,
    testResult,
    clearTestResult,
    reload,
    saveBudgets,
    testWebhook,
  } = useBudgetData({ apiBase, t });

  const [draftOverride, setDraftOverride] = useState<BudgetFormDraft | null>(
    null,
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [isBlockConfirmed, setIsBlockConfirmed] = useState(false);
  const [wasBlockConfirmationRequired, setWasBlockConfirmationRequired] =
    useState(false);
  const titleId = "usage-budgets-title";
  const webhookSecretId = useId();
  if (isLoading && !status) {
    return (
      <Panel titleId={titleId} style={{ marginTop: 16 }}>
        <PanelHeader titleId={titleId} title={t("usage.budgets.title")} />
        <p className="muted text-control">{t("usage.budgets.loading")}</p>
      </Panel>
    );
  }

  if (!status) {
    return (
      <Panel titleId={titleId} style={{ marginTop: 16 }}>
        <PanelHeader titleId={titleId} title={t("usage.budgets.title")} />
        <div className="notice notice-err budget-inline-notice" role="status">
          <span className="budget-inline-notice__content">
            <IconAlert aria-hidden="true" />
            <span>{error ?? t("usage.budgets.loadError")}</span>
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={reload}
            disabled={isLoading}
          >
            {t("usage.budgets.retry")}
          </button>
        </div>
      </Panel>
    );
  }

  const form = draftOverride ?? draftFromConfig(status.config);
  const isDirty = isDraftDirty(form, status.config);
  const requiresBlockConfirmation =
    form.enforcementMode === "block" && status.exceeded.length > 0;
  if (wasBlockConfirmationRequired !== requiresBlockConfirmation) {
    setWasBlockConfirmationRequired(requiresBlockConfirmation);
    if (!requiresBlockConfirmation) setIsBlockConfirmed(false);
  }
  const showWebhookAlertWarning =
    form.webhookUrl.trim().length > 0 && !form.alertActions.includes("webhook");

  const patchForm = (patch: Partial<BudgetFormDraft>) => {
    if (
      patch.enforcementMode !== undefined &&
      patch.enforcementMode !== form.enforcementMode
    ) {
      setIsBlockConfirmed(false);
    }
    const webhookUrlChanged =
      patch.webhookUrl !== undefined && patch.webhookUrl !== form.webhookUrl;
    const webhookSecretChanged =
      patch.webhookSecret !== undefined &&
      patch.webhookSecret !== form.webhookSecret;
    const webhookSecretClearChanged =
      patch.isSecretCleared !== undefined &&
      patch.isSecretCleared !== form.isSecretCleared;
    if (
      webhookUrlChanged ||
      webhookSecretChanged ||
      webhookSecretClearChanged
    ) {
      clearTestResult();
    }
    setDraftOverride((prev) => ({
      ...(prev ?? draftFromConfig(status.config)),
      ...patch,
    }));
  };

  const toggleAction = (action: BudgetAlertAction) => {
    const nextActions = form.alertActions.includes(action)
      ? form.alertActions.filter((item) => item !== action)
      : [...form.alertActions, action];
    patchForm({ alertActions: nextActions });
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!status) return;
    setFormError(null);
    if (requiresBlockConfirmation && !isBlockConfirmed) {
      setFormError(t("usage.budgets.blockConfirmRequired"));
      return;
    }
    const parsedDaily = parsePositiveInt(form.tokenDaily);
    const parsedWeekly = parsePositiveInt(form.tokenWeekly);
    const parsedCost = parsePositiveFloat(form.costDailyEur);
    if (
      Number.isNaN(parsedDaily) ||
      Number.isNaN(parsedWeekly) ||
      Number.isNaN(parsedCost)
    ) {
      setFormError(t("usage.budgets.invalidLimits"));
      return;
    }
    const submittedDraft = form;
    const ok = await saveBudgets({
      tokenDaily: parsedDaily,
      tokenWeekly: parsedWeekly,
      costDailyEur: parsedCost,
      alertActions: form.alertActions,
      webhookUrl: form.webhookUrl.trim() || null,
      ...(form.isSecretCleared
        ? { clearWebhookSecret: true }
        : form.webhookSecret.trim()
          ? { webhookSecret: form.webhookSecret.trim() }
          : {}),
      enforcementMode: form.enforcementMode,
    });
    if (ok) {
      setDraftOverride((current) =>
        current && !sameDraft(current, submittedDraft) ? current : null,
      );
      setIsBlockConfirmed(false);
    }
  };

  const unconfiguredLabel = t("usage.budgets.unlimited");
  const hasStoredSecret =
    Boolean(status.config.hasWebhookSecret) && !form.isSecretCleared;

  return (
    <Panel titleId={titleId} style={{ marginTop: 16 }}>
      <PanelHeader
        titleId={titleId}
        title={t("usage.budgets.title")}
        actions={
          <Badge
            variant={
              status.exceeded.length > 0
                ? "destructive"
                : status.enforcementMode === "block"
                  ? "default"
                  : "secondary"
            }
          >
            {status.exceeded.length > 0
              ? t("usage.budgets.statusExceeded")
              : status.enforcementMode === "block"
                ? t("usage.budgets.modeBlock")
                : t("usage.budgets.modeAlert")}
          </Badge>
        }
      />

      {error ? (
        <div
          className="notice notice-err budget-inline-notice"
          role="status"
          style={{ marginBottom: 14 }}
        >
          <span className="budget-inline-notice__content">
            <IconAlert aria-hidden="true" />
            <span>{error}</span>
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={reload}
            disabled={isLoading}
          >
            {t("usage.budgets.retry")}
          </button>
        </div>
      ) : null}
      {formError ? <Notice tone="err">{formError}</Notice> : null}
      {saveMessage ? <Notice tone="ok">{saveMessage}</Notice> : null}

      <div className="budget-meters-grid">
        <BudgetMeter
          label={t("usage.budgets.tokenDaily")}
          actualText={formatTokens(status.todayTokens, locale)}
          limitText={
            status.limits.tokenDaily
              ? formatTokens(status.limits.tokenDaily, locale)
              : unconfiguredLabel
          }
          ratio={budgetProgressRatio(
            status.todayTokens,
            status.limits.tokenDaily,
          )}
          tone={budgetTone(status.todayTokens, status.limits.tokenDaily)}
        />
        <BudgetMeter
          label={t("usage.budgets.tokenWeekly")}
          actualText={formatTokens(status.weekTokens, locale)}
          limitText={
            status.limits.tokenWeekly
              ? formatTokens(status.limits.tokenWeekly, locale)
              : unconfiguredLabel
          }
          ratio={budgetProgressRatio(
            status.weekTokens,
            status.limits.tokenWeekly,
          )}
          tone={budgetTone(status.weekTokens, status.limits.tokenWeekly)}
        />
        <BudgetMeter
          label={t("usage.budgets.costDailyEur")}
          actualText={formatEur(status.todayCostEur, locale)}
          limitText={
            status.limits.costDailyEur
              ? formatEur(status.limits.costDailyEur, locale)
              : unconfiguredLabel
          }
          ratio={budgetProgressRatio(
            status.todayCostEur,
            status.limits.costDailyEur,
          )}
          tone={budgetTone(status.todayCostEur, status.limits.costDailyEur)}
        />
      </div>

      <form className="budget-form" onSubmit={(e) => void handleSubmit(e)}>
        <div className="budget-form-grid">
          <label className="budget-field">
            <span>{t("usage.budgets.tokenDaily")}</span>
            <input
              type="number"
              min={1}
              step={1}
              value={form.tokenDaily}
              onChange={(e) => patchForm({ tokenDaily: e.target.value })}
              placeholder={unconfiguredLabel}
            />
          </label>
          <label className="budget-field">
            <span>{t("usage.budgets.tokenWeekly")}</span>
            <input
              type="number"
              min={1}
              step={1}
              value={form.tokenWeekly}
              onChange={(e) => patchForm({ tokenWeekly: e.target.value })}
              placeholder={unconfiguredLabel}
            />
          </label>
          <label className="budget-field">
            <span>{t("usage.budgets.costDailyEur")}</span>
            <input
              type="number"
              min={0.01}
              step={0.01}
              value={form.costDailyEur}
              onChange={(e) => patchForm({ costDailyEur: e.target.value })}
              placeholder={unconfiguredLabel}
            />
          </label>
        </div>

        <div className="budget-controls-row">
          <div className="budget-field">
            <span>{t("usage.budgets.enforcementMode")}</span>
            <SegmentedControl label={t("usage.budgets.enforcementMode")}>
              <SegmentedOption
                pressed={form.enforcementMode === "alert"}
                label={t("usage.budgets.modeAlert")}
                className={`usage-segmented-btn${form.enforcementMode === "alert" ? " active" : ""}`}
                onClick={() => patchForm({ enforcementMode: "alert" })}
              >
                {t("usage.budgets.modeAlert")}
              </SegmentedOption>
              <SegmentedOption
                pressed={form.enforcementMode === "block"}
                label={t("usage.budgets.modeBlock")}
                className={`usage-segmented-btn${form.enforcementMode === "block" ? " active" : ""}`}
                onClick={() => patchForm({ enforcementMode: "block" })}
              >
                {t("usage.budgets.modeBlock")}
              </SegmentedOption>
            </SegmentedControl>
            {form.enforcementMode === "block" ? (
              <p className="budget-helper-text">
                {t("usage.budgets.modeBlockHelp")}
              </p>
            ) : null}
          </div>

          <fieldset className="budget-field">
            <legend>{t("usage.budgets.alertActions")}</legend>
            <div className="budget-actions-group">
              {(["log", "posthog", "webhook"] as const).map((action) => (
                <label key={action} className="budget-checkbox">
                  <input
                    type="checkbox"
                    checked={form.alertActions.includes(action)}
                    onChange={() => toggleAction(action)}
                  />
                  <span>
                    {action === "log"
                      ? t("usage.budgets.actionLog")
                      : action === "posthog"
                        ? t("usage.budgets.actionPosthog")
                        : t("usage.budgets.actionWebhook")}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        </div>

        <div className="budget-webhook-grid">
          <label className="budget-field">
            <span>{t("usage.budgets.webhookUrl")}</span>
            <input
              type="url"
              value={form.webhookUrl}
              onChange={(e) => patchForm({ webhookUrl: e.target.value })}
              placeholder="https://hooks.example.com/budget"
            />
          </label>
          <div className="budget-field">
            <label htmlFor={webhookSecretId}>
              {t("usage.budgets.webhookSecret")}
              {hasStoredSecret ? (
                <span className="muted"> ({t("usage.budgets.secretSet")})</span>
              ) : null}
            </label>
            <div className="budget-secret-row">
              <input
                id={webhookSecretId}
                type="password"
                value={form.webhookSecret}
                onChange={(e) =>
                  patchForm({
                    webhookSecret: e.target.value,
                    isSecretCleared: false,
                  })
                }
                placeholder={
                  hasStoredSecret
                    ? t("usage.budgets.secretKeepPlaceholder")
                    : t("usage.budgets.secretPlaceholder")
                }
                autoComplete="new-password"
              />
              {hasStoredSecret ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() =>
                    patchForm({ webhookSecret: "", isSecretCleared: true })
                  }
                >
                  {t("usage.budgets.clearSecret")}
                </button>
              ) : null}
            </div>
          </div>
        </div>

        {showWebhookAlertWarning ? (
          <div className="notice-warn budget-inline-notice" role="status">
            <span className="budget-inline-notice__content">
              <IconAlert aria-hidden="true" />
              <span>{t("usage.budgets.webhookActionWarning")}</span>
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() =>
                patchForm({
                  alertActions: form.alertActions.includes("webhook")
                    ? form.alertActions
                    : [...form.alertActions, "webhook"],
                })
              }
            >
              {t("usage.budgets.enableWebhookAction")}
            </button>
          </div>
        ) : null}

        <div className="budget-submit-bar">
          {requiresBlockConfirmation ? (
            <label className="budget-checkbox budget-confirm-checkbox">
              <input
                type="checkbox"
                checked={isBlockConfirmed}
                onChange={(e) => setIsBlockConfirmed(e.target.checked)}
              />
              <span>{t("usage.budgets.blockConfirmLabel")}</span>
            </label>
          ) : null}
          <div className="budget-submit-row">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={isTestingWebhook || !form.webhookUrl.trim()}
              onClick={() =>
                void testWebhook({
                  webhookUrl: form.webhookUrl.trim(),
                  ...(form.isSecretCleared
                    ? { clearWebhookSecret: true }
                    : form.webhookSecret.trim()
                      ? { webhookSecret: form.webhookSecret.trim() }
                      : {}),
                })
              }
            >
              {isTestingWebhook
                ? t("usage.budgets.testingWebhook")
                : t("usage.budgets.testWebhook")}
            </button>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={
                isSaving ||
                !status ||
                !isDirty ||
                (requiresBlockConfirmation && !isBlockConfirmed)
              }
            >
              {isSaving ? t("usage.budgets.saving") : t("usage.budgets.save")}
            </button>
          </div>
        </div>
      </form>

      {testResult ? (
        <Notice tone={testResult.isOk ? "ok" : "err"}>
          {testResult.isOk
            ? t("usage.budgets.webhookDelivered")
            : `${t("usage.budgets.webhookFailed")}${testResult.error ? `: ${testResult.error}` : ""}`}
        </Notice>
      ) : null}

      <div className="budget-deliveries">
        <h3 className="budget-deliveries-title">
          {t("usage.budgets.deliveriesTitle")}
        </h3>
        {deliveriesError ? (
          <div className="notice notice-err budget-inline-notice" role="status">
            <span className="budget-inline-notice__content">
              <IconAlert aria-hidden="true" />
              <span>{deliveriesError}</span>
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={reload}
              disabled={isLoading}
            >
              {t("usage.budgets.retry")}
            </button>
          </div>
        ) : deliveries.length === 0 ? (
          <p className="muted text-control">
            {t("usage.budgets.deliveriesEmpty")}
          </p>
        ) : (
          <div className="usage-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>{t("usage.budgets.colTime")}</th>
                  <th>{t("usage.budgets.colEvent")}</th>
                  <th>{t("usage.budgets.colStatus")}</th>
                  <th>{t("usage.budgets.colHttp")}</th>
                  <th>{t("usage.budgets.colAttempts")}</th>
                  <th>{t("usage.budgets.colSigned")}</th>
                  <th>{t("usage.budgets.colDetail")}</th>
                </tr>
              </thead>
              <tbody>
                {deliveries.slice(0, 10).map((item) => (
                  <tr key={item.id}>
                    <td className="mono">
                      {new Date(item.timestamp).toLocaleTimeString(locale)}
                    </td>
                    <td className="mono">{item.eventType}</td>
                    <td>
                      <DeliveryStatusBadge status={item.status} t={t} />
                    </td>
                    <td className="mono">
                      {item.httpStatus !== undefined ? item.httpStatus : "—"}
                    </td>
                    <td className="mono">{item.attempts}</td>
                    <td>
                      {item.isSigned
                        ? t("usage.budgets.signedYes")
                        : t("usage.budgets.signedNo")}
                    </td>
                    <td className="muted">
                      {item.error ?? `${item.durationMs}ms`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Panel>
  );
}
