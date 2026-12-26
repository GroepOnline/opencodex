export type BudgetEnforcementMode = "alert" | "block";

export interface BudgetConfig {
  tokenDaily?: number;
  tokenWeekly?: number;
  costDailyEur?: number;
  alertActions?: ("log" | "posthog" | "webhook")[];
  webhookUrl?: string;
  webhookSecret?: string;
  enforcementMode?: BudgetEnforcementMode;
}

export interface SanitizedBudgetConfig {
  tokenDaily?: number;
  tokenWeekly?: number;
  costDailyEur?: number;
  alertActions: ("log" | "posthog" | "webhook")[];
  webhookUrl?: string;
  hasWebhookSecret: boolean;
  enforcementMode: BudgetEnforcementMode;
}

export type BudgetAlertType = "token-daily" | "token-weekly" | "cost-daily";

export type BudgetBlockType = BudgetAlertType | "api-key-budget";

export interface BudgetAlert {
  type: BudgetAlertType;
  threshold: number;
  actual: number;
  message: string;
}

export interface BudgetBlockDecision {
  type: BudgetBlockType;
  threshold: number;
  actual: number;
  retryAfterSec: number;
  message: string;
}

export interface UsageSummary {
  todayTokens: number;
  weekTokens: number;
  todayCostEur: number;
  limits: { tokenDaily?: number; tokenWeekly?: number; costDailyEur?: number };
}

export interface BudgetStatus extends UsageSummary {
  dayStart: number;
  weekStart: number;
  enforcementMode: BudgetEnforcementMode;
  exceeded: BudgetAlertType[];
  config: SanitizedBudgetConfig;
}
