export type BudgetEnforcementMode = "alert" | "block";
export type BudgetAlertAction = "log" | "posthog" | "webhook";
export type BudgetAlertType = "token-daily" | "token-weekly" | "cost-daily";

export interface SanitizedBudgetConfig {
  tokenDaily?: number;
  tokenWeekly?: number;
  costDailyEur?: number;
  alertActions: BudgetAlertAction[];
  webhookUrl?: string;
  hasWebhookSecret: boolean;
  enforcementMode: BudgetEnforcementMode;
}

export interface BudgetStatusResponse {
  todayTokens: number;
  weekTokens: number;
  todayCostEur: number;
  dayStart: number;
  weekStart: number;
  enforcementMode: BudgetEnforcementMode;
  exceeded: BudgetAlertType[];
  limits: {
    tokenDaily?: number;
    tokenWeekly?: number;
    costDailyEur?: number;
  };
  config: SanitizedBudgetConfig;
}

export interface WebhookDeliveryRecord {
  id: string;
  timestamp: number;
  eventType: BudgetAlertType | "test";
  url: string;
  status: "delivered" | "failed" | "rejected";
  httpStatus?: number;
  attempts: number;
  durationMs: number;
  isSigned: boolean;
  error?: string;
}

export interface BudgetUpdatePayload {
  tokenDaily?: number | null;
  tokenWeekly?: number | null;
  costDailyEur?: number | null;
  alertActions: BudgetAlertAction[];
  webhookUrl?: string | null;
  webhookSecret?: string;
  clearWebhookSecret?: boolean;
  enforcementMode: BudgetEnforcementMode;
}

export function budgetProgressRatio(actual: number, limit?: number): number {
  if (!limit || !Number.isFinite(limit) || limit <= 0) return 0;
  return Math.min(1, Math.max(0, actual / limit));
}

export function budgetTone(
  actual: number,
  limit?: number,
): "ok" | "warn" | "err" {
  if (!limit || limit <= 0) return "ok";
  const ratio = actual / limit;
  if (ratio >= 1) return "err";
  if (ratio >= 0.8) return "warn";
  return "ok";
}

export function formatEur(value: number, locale: string): string {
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
