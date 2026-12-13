import { useState, type FormEvent } from "react";
import type { TFn } from "../../../i18n/shared";
import { Notice } from "../../../ui";
import { Panel, PanelHeader } from "../../../components/primitives/panel";
import { ProgressTrack } from "../../../components/primitives/progress-track";
import { Badge } from "../../../components/primitives/badge";
import {
  useBudgetData,
  type BudgetAlertAction,
  type BudgetAlertType,
  type BudgetUpdatePayload,
} from "../hooks/useBudgetData";

const ALERT_ACTIONS: BudgetAlertAction[] = ["log", "posthog", "webhook"];

function parseOptionalPositiveNumber(raw: string): number | null | "invalid" {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) return "invalid";
  return num;
}

function formatEur(value: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "EUR",
      minimumFractionDigits: 2,
      maximumFractionDigits: 4,
    }).format(value);
  } catch {
    return `€${value.toFixed(2)}`;
  }
}

function formatInteger(value: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale).format(Math.round(value));
  } catch {
    return String(Math.round(value));
  }
}

function BudgetMeterRow({
  label,
  currentLabel,
  limitLabel,
  currentValue,
  limitValue,
  reached,
  t,
}: {
  label: string;
  currentLabel: string;
  limitLabel: string | null;
  currentValue: number;
  limitValue?: number;
  reached: boolean;
  t: TFn;
}) {
  const hasLimit = typeof limitValue === "number" && limitValue > 0;
  const pct = hasLimit
    ? Math.min(100, Math.round((currentValue / limitValue) * 100))
    : 0;

  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border/60 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-foreground">{label}</span>
        <Badge
          variant={reached ? "destructive" : hasLimit ? "secondary" : "outline"}
        >
          {reached
            ? t("usage.budget.statusReached")
            : hasLimit
              ? t("usage.budget.statusOk")
              : t("usage.budget.statusUnset")}
        </Badge>
      </div>
      <div className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
        <span className="mono font-medium text-foreground">{currentLabel}</span>
        <span className="mono">
          {limitLabel ? `/ ${limitLabel} (${pct}%)` : t("usage.budget.noLimit")}
        </span>
      </div>
      {hasLimit ? (
        <ProgressTrack
          value={currentValue}
          max={limitValue}
          label={label}
          className="block h-1.5 w-full overflow-hidden rounded-full bg-muted"
          fillClassName={
            reached
              ? "block h-full rounded-full bg-destructive transition-all"
              : "block h-full rounded-full bg-primary transition-all"
          }
        />
      ) : null}
    </div>
  );
}

export default function UsageBudgetPanel({
  apiBase,
  locale,
  t,
}: {
  apiBase: string;
  locale: string;
  t: TFn;
}) {
  const {
    data,
    unavailable,
    loading,
    saving,
    testing,
    error,
    saveMessage,
    testResult,
    saveBudgets,
    testWebhook,
  } = useBudgetData({ apiBase, t });

  const [draft, setDraft] = useState<{
    tokenDaily?: string;
    tokenWeekly?: string;
    costDailyEur?: string;
    alertActions?: BudgetAlertAction[];
    webhookUrl?: string;
  }>({});
  const [validationError, setValidationError] = useState<string | null>(null);

  const tokenDailyInput =
    draft.tokenDaily ??
    (data?.config.tokenDaily !== undefined
      ? String(data.config.tokenDaily)
      : "");
  const tokenWeeklyInput =
    draft.tokenWeekly ??
    (data?.config.tokenWeekly !== undefined
      ? String(data.config.tokenWeekly)
      : "");
  const costDailyEurInput =
    draft.costDailyEur ??
    (data?.config.costDailyEur !== undefined
      ? String(data.config.costDailyEur)
      : "");
  const alertActions =
    draft.alertActions ??
    (data && data.config.alertActions.length > 0
      ? data.config.alertActions
      : ["log"]);
  const webhookEdited = draft.webhookUrl !== undefined;
  const webhookUrlInput = draft.webhookUrl ?? data?.config.webhookUrl ?? "";

  const toggleAction = (action: BudgetAlertAction) => {
    const next = alertActions.includes(action)
      ? alertActions.filter((item) => item !== action)
      : [...alertActions, action];
    setDraft((prev) => ({ ...prev, alertActions: next }));
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setValidationError(null);

    const tokenDaily = parseOptionalPositiveNumber(tokenDailyInput);
    const tokenWeekly = parseOptionalPositiveNumber(tokenWeeklyInput);
    const costDailyEur = parseOptionalPositiveNumber(costDailyEurInput);
    if (
      tokenDaily === "invalid" ||
      tokenWeekly === "invalid" ||
      costDailyEur === "invalid"
    ) {
      setValidationError(t("usage.budget.invalidNumber"));
      return;
    }

    const payload: BudgetUpdatePayload = {
      tokenDaily,
      tokenWeekly,
      costDailyEur,
      alertActions,
    };
    if (webhookEdited) {
      payload.webhookUrl = webhookUrlInput.trim()
        ? webhookUrlInput.trim()
        : null;
    }

    const ok = await saveBudgets(payload);
    if (ok) {
      setDraft({});
    }
  };

  const handleTestWebhook = async () => {
    setValidationError(null);
    const override = webhookEdited ? webhookUrlInput.trim() : undefined;
    await testWebhook(override || undefined);
  };

  const titleId = "usage-budget-title";
  const summary = data?.summary;
  const firedSet = new Set<BudgetAlertType>(data?.firedAlerts ?? []);
  const lastDelivery = data?.lastWebhookDelivery ?? null;
  const canTestWebhook = Boolean(
    webhookEdited ? webhookUrlInput.trim() : data?.config.hasWebhookUrl,
  );

  const actionLabel = (action: BudgetAlertAction): string => {
    if (action === "log") return t("usage.budget.actionLog");
    if (action === "posthog") return t("usage.budget.actionPosthog");
    return t("usage.budget.actionWebhook");
  };

  if (unavailable || (!data && !error)) {
    return null;
  }

  return (
    <Panel titleId={titleId} style={{ marginTop: 16 }}>
      <PanelHeader titleId={titleId} title={t("usage.budget.title")} />
      <p className="muted text-control" style={{ marginTop: 4 }}>
        {t("usage.budget.subtitle")}
      </p>

      {error ? <Notice tone="err">{error}</Notice> : null}
      {validationError ? <Notice tone="err">{validationError}</Notice> : null}
      {saveMessage ? <Notice tone="ok">{saveMessage}</Notice> : null}

      {summary ? (
        <div
          className="grid grid-cols-1 gap-3 md:grid-cols-3"
          style={{ marginTop: 12 }}
        >
          <BudgetMeterRow
            label={t("usage.budget.dailyTokens")}
            currentLabel={formatInteger(summary.todayTokens, locale)}
            limitLabel={
              summary.limits.tokenDaily !== undefined
                ? formatInteger(summary.limits.tokenDaily, locale)
                : null
            }
            currentValue={summary.todayTokens}
            limitValue={summary.limits.tokenDaily}
            reached={
              firedSet.has("token-daily") ||
              (summary.limits.tokenDaily !== undefined &&
                summary.todayTokens >= summary.limits.tokenDaily)
            }
            t={t}
          />
          <BudgetMeterRow
            label={t("usage.budget.weeklyTokens")}
            currentLabel={formatInteger(summary.weekTokens, locale)}
            limitLabel={
              summary.limits.tokenWeekly !== undefined
                ? formatInteger(summary.limits.tokenWeekly, locale)
                : null
            }
            currentValue={summary.weekTokens}
            limitValue={summary.limits.tokenWeekly}
            reached={
              firedSet.has("token-weekly") ||
              (summary.limits.tokenWeekly !== undefined &&
                summary.weekTokens >= summary.limits.tokenWeekly)
            }
            t={t}
          />
          <BudgetMeterRow
            label={t("usage.budget.dailyCostEur")}
            currentLabel={formatEur(summary.todayCostEur, locale)}
            limitLabel={
              summary.limits.costDailyEur !== undefined
                ? formatEur(summary.limits.costDailyEur, locale)
                : null
            }
            currentValue={summary.todayCostEur}
            limitValue={summary.limits.costDailyEur}
            reached={
              firedSet.has("cost-daily") ||
              (summary.limits.costDailyEur !== undefined &&
                summary.todayCostEur >= summary.limits.costDailyEur)
            }
            t={t}
          />
        </div>
      ) : loading ? (
        <p className="muted text-control" style={{ marginTop: 12 }}>
          {t("usage.loading")}
        </p>
      ) : null}

      <form onSubmit={handleSubmit} className="mt-4 flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <div className="flex flex-col gap-1">
            <label
              htmlFor="budget-token-daily"
              className="text-xs font-medium text-muted-foreground"
            >
              {t("usage.budget.dailyTokensLimit")}
            </label>
            <input
              id="budget-token-daily"
              className="input"
              type="number"
              min="1"
              step="1"
              inputMode="numeric"
              value={tokenDailyInput}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, tokenDaily: e.target.value }))
              }
              placeholder="100000"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label
              htmlFor="budget-token-weekly"
              className="text-xs font-medium text-muted-foreground"
            >
              {t("usage.budget.weeklyTokensLimit")}
            </label>
            <input
              id="budget-token-weekly"
              className="input"
              type="number"
              min="1"
              step="1"
              inputMode="numeric"
              value={tokenWeeklyInput}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, tokenWeekly: e.target.value }))
              }
              placeholder="500000"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label
              htmlFor="budget-cost-daily-eur"
              className="text-xs font-medium text-muted-foreground"
            >
              {t("usage.budget.dailyCostEurLimit")}
            </label>
            <input
              id="budget-cost-daily-eur"
              className="input"
              type="number"
              min="0.01"
              step="0.01"
              inputMode="decimal"
              value={costDailyEurInput}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, costDailyEur: e.target.value }))
              }
              placeholder="5.00"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="flex flex-col gap-1">
            <label
              htmlFor="budget-webhook-url"
              className="text-xs font-medium text-muted-foreground"
            >
              {t("usage.budget.webhookUrl")}
            </label>
            <input
              id="budget-webhook-url"
              className="input"
              type="url"
              value={webhookUrlInput}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, webhookUrl: e.target.value }))
              }
              placeholder="https://hooks.example.com/budget"
            />
            {data?.config.webhookUrlRedacted && !webhookEdited ? (
              <span className="text-xs text-muted-foreground">
                {t("usage.budget.webhookRedactedNote")}
              </span>
            ) : null}
          </div>

          <fieldset className="flex flex-col gap-1.5 border-0 p-0">
            <legend className="text-xs font-medium text-muted-foreground">
              {t("usage.budget.alertActions")}
            </legend>
            <div className="flex flex-wrap items-center gap-4 pt-1">
              {ALERT_ACTIONS.map((action) => (
                <label
                  key={action}
                  className="inline-flex items-center gap-1.5 text-sm text-foreground"
                >
                  <input
                    type="checkbox"
                    checked={alertActions.includes(action)}
                    onChange={() => toggleAction(action)}
                  />
                  <span>{actionLabel(action)}</span>
                </label>
              ))}
            </div>
          </fieldset>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={saving || loading}
          >
            {saving ? t("usage.budget.saving") : t("usage.budget.save")}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={testing || !canTestWebhook}
            onClick={handleTestWebhook}
          >
            {testing
              ? t("usage.budget.testingWebhook")
              : t("usage.budget.testWebhook")}
          </button>
        </div>
      </form>

      {testResult ? (
        <div style={{ marginTop: 12 }}>
          <Notice tone={testResult.ok ? "ok" : "err"}>
            {testResult.ok
              ? t("usage.budget.webhookSuccess")
              : `${t("usage.budget.webhookFailed")}${testResult.error ? ` ${testResult.error}` : ""}`}
          </Notice>
        </div>
      ) : null}

      {lastDelivery ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t("usage.budget.lastWebhook")}</span>
          <Badge variant={lastDelivery.ok ? "secondary" : "destructive"}>
            {lastDelivery.ok
              ? t("usage.budget.deliveryOk")
              : t("usage.budget.deliveryFailed")}
          </Badge>
          {lastDelivery.statusCode !== undefined ? (
            <code className="mono">{`HTTP ${lastDelivery.statusCode}`}</code>
          ) : null}
          {lastDelivery.url ? (
            <span className="mono">{lastDelivery.url}</span>
          ) : null}
          {lastDelivery.error ? <span>{lastDelivery.error}</span> : null}
        </div>
      ) : null}
    </Panel>
  );
}
