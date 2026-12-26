import type {
  BudgetAlertAction,
  BudgetEnforcementMode,
  SanitizedBudgetConfig,
} from "../model/budgets";

export interface BudgetFormDraft {
  tokenDaily: string;
  tokenWeekly: string;
  costDailyEur: string;
  enforcementMode: BudgetEnforcementMode;
  alertActions: BudgetAlertAction[];
  webhookUrl: string;
  webhookSecret: string;
  isSecretCleared: boolean;
}

export function draftFromConfig(
  config?: SanitizedBudgetConfig,
): BudgetFormDraft {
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

export function sameAlertActions(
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

export function isDraftDirty(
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

export function sameDraft(
  left: BudgetFormDraft,
  right: BudgetFormDraft,
): boolean {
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

export function parsePositiveInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isInteger(num) && num > 0 ? num : Number.NaN;
}

export function parsePositiveFloat(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) && num > 0 ? num : Number.NaN;
}
