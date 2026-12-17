/**
 * Unified usage-derived token/cost budget engine with optional enforcement.
 *
 * Rehydrates daily + weekly counters directly from `~/.opencodex/usage.jsonl`
 * (bounded to the current week window) instead of maintaining a separate
 * drift-prone `budget-state.json` snapshot file. Live updates arrive via
 * `subscribeUsageAppends` in `src/usage/log.ts`. Alerts deduplicate per window
 * in memory and dispatch via log, PostHog, and signed SSRF-checked webhooks.
 */
import { getConfigDir } from "../config";
import { estimateCostEur } from "./pricing";
import {
  readUsageEntriesSince,
  subscribeUsageAppends,
  type UsageAppendObservation,
} from "./log";
import {
  BudgetWebhookDispatcher,
  type BudgetWebhookDispatcherOptions,
  type WebhookDeliveryRecord,
  type WebhookPayload,
} from "./webhook";
import {
  getServerPosthog,
  TELEMETRY_EVENTS,
} from "../telemetry/posthog-server";
import type { OcxUsage } from "../types";

export type BudgetEnforcementMode = "alert" | "block";

export interface BudgetConfig {
  tokenDaily?: number;
  tokenWeekly?: number;
  costDailyEur?: number;
  alertActions?: Array<"log" | "posthog" | "webhook">;
  webhookUrl?: string;
  webhookSecret?: string;
  enforcementMode?: BudgetEnforcementMode;
}

export interface SanitizedBudgetConfig {
  tokenDaily?: number;
  tokenWeekly?: number;
  costDailyEur?: number;
  alertActions: Array<"log" | "posthog" | "webhook">;
  webhookUrl?: string;
  hasWebhookSecret: boolean;
  enforcementMode: BudgetEnforcementMode;
}

export type BudgetAlertType = "token-daily" | "token-weekly" | "cost-daily";

export interface BudgetAlert {
  type: BudgetAlertType;
  threshold: number;
  actual: number;
  message: string;
}

export interface BudgetBlockDecision {
  type: BudgetAlertType;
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

interface WindowCounters {
  dayStart: number;
  weekStart: number;
  todayTokens: number;
  todayCostEur: number;
  weekTokens: number;
}

/** Returns local-midnight epoch ms for the given timestamp's day. */
export function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Returns local Monday 00:00 epoch ms for the given timestamp's week. */
export function startOfWeek(ts: number): number {
  const d = new Date(startOfDay(ts));
  const dow = d.getDay(); // 0=Sun ... 6=Sat
  const diff = dow === 0 ? -6 : 1 - dow; // back to Monday
  d.setDate(d.getDate() + diff);
  return d.getTime();
}

function nextDayResetSeconds(now: number): number {
  const next = new Date(now);
  next.setHours(24, 0, 0, 0);
  return Math.max(1, Math.ceil((next.getTime() - now) / 1000));
}

function nextWeekResetSeconds(now: number): number {
  const nextMonday = new Date(startOfWeek(now));
  nextMonday.setDate(nextMonday.getDate() + 7);
  return Math.max(1, Math.ceil((nextMonday.getTime() - now) / 1000));
}

export function sanitizeBudgetConfig(
  config?: BudgetConfig,
): SanitizedBudgetConfig {
  return {
    ...(config?.tokenDaily !== undefined
      ? { tokenDaily: config.tokenDaily }
      : {}),
    ...(config?.tokenWeekly !== undefined
      ? { tokenWeekly: config.tokenWeekly }
      : {}),
    ...(config?.costDailyEur !== undefined
      ? { costDailyEur: config.costDailyEur }
      : {}),
    alertActions: config?.alertActions ? [...config.alertActions] : ["log"],
    ...(config?.webhookUrl?.trim()
      ? { webhookUrl: config.webhookUrl.trim() }
      : {}),
    hasWebhookSecret: Boolean(config?.webhookSecret?.trim()),
    enforcementMode: config?.enforcementMode === "block" ? "block" : "alert",
  };
}

export interface BudgetTrackerOptions {
  webhook?: BudgetWebhookDispatcherOptions;
}

export class BudgetTracker {
  private state: WindowCounters;
  private config: BudgetConfig;
  private readonly configDir: string;
  /** Already-fired alerts (dedupe within a window so we don't spam). */
  private readonly fired = new Set<string>();
  private readonly webhookDispatcher: BudgetWebhookDispatcher;

  constructor(config: BudgetConfig = {}, options: BudgetTrackerOptions = {}) {
    this.config = { ...config };
    this.configDir = getConfigDir();
    this.webhookDispatcher = new BudgetWebhookDispatcher(options.webhook);
    this.state = this.rehydrateFromUsageLog();
  }

  getConfigDirPath(): string {
    return this.configDir;
  }

  updateConfig(config: BudgetConfig): void {
    this.config = { ...config };
  }

  getConfig(): BudgetConfig {
    return { ...this.config };
  }

  /**
   * Reconstruct exact daily and weekly token/cost totals from `usage.jsonl`,
   * scanning only entries within the current local week boundary.
   */
  rehydrateFromUsageLog(now = Date.now()): WindowCounters {
    const dayStart = startOfDay(now);
    const weekStart = startOfWeek(now);
    const counters: WindowCounters = {
      dayStart,
      weekStart,
      todayTokens: 0,
      todayCostEur: 0,
      weekTokens: 0,
    };

    const entries = readUsageEntriesSince(weekStart);
    for (const entry of entries) {
      if (entry.timestamp < weekStart || !entry.usage) continue;
      const inputTokens = Math.max(0, entry.usage.inputTokens ?? 0);
      const outputTokens = Math.max(0, entry.usage.outputTokens ?? 0);
      const tokens = inputTokens + outputTokens;
      if (tokens <= 0) continue;

      counters.weekTokens += tokens;
      if (entry.timestamp >= dayStart) {
        counters.todayTokens += tokens;
        counters.todayCostEur += estimateCostEur(
          entry.provider,
          entry.model,
          inputTokens,
          outputTokens,
        );
      }
    }

    this.state = counters;
    this.markAlreadyExceededAsFired();
    return counters;
  }

  private markAlreadyExceededAsFired(): void {
    const cfg = this.config;
    if (cfg.tokenDaily && this.state.todayTokens >= cfg.tokenDaily) {
      this.fired.add(`token-daily-${this.state.dayStart}`);
    }
    if (cfg.tokenWeekly && this.state.weekTokens >= cfg.tokenWeekly) {
      this.fired.add(`token-weekly-${this.state.weekStart}`);
    }
    if (cfg.costDailyEur && this.state.todayCostEur >= cfg.costDailyEur) {
      this.fired.add(`cost-daily-${this.state.dayStart}`);
    }
  }

  shutdown(): void {
    this.webhookDispatcher.shutdown();
  }

  /**
   * Roll the day/week counters forward when the process has crossed a local
   * midnight or Monday boundary since the last touch.
   */
  private rollWindows(now = Date.now()): void {
    const dayStart = startOfDay(now);
    if (dayStart !== this.state.dayStart) {
      this.state.todayTokens = 0;
      this.state.todayCostEur = 0;
      this.state.dayStart = dayStart;
      this.pruneStaleAlertMarkers();
    }
    const weekStart = startOfWeek(now);
    if (weekStart !== this.state.weekStart) {
      this.state.weekTokens = 0;
      this.state.weekStart = weekStart;
      this.pruneStaleAlertMarkers();
    }
  }

  private pruneStaleAlertMarkers(): void {
    const activeKeys = new Set([
      `token-daily-${this.state.dayStart}`,
      `cost-daily-${this.state.dayStart}`,
      `token-weekly-${this.state.weekStart}`,
    ]);
    for (const key of this.fired) {
      if (!activeKeys.has(key)) this.fired.delete(key);
    }
  }

  /**
   * Record a completed request's usage. Returns any alerts that crossed a
   * threshold on this call (empty array if under budget / unconfigured).
   */
  recordUsage(
    provider: string,
    model: string | undefined,
    usage: OcxUsage | undefined,
  ): BudgetAlert[] {
    if (!usage) return [];
    const inputTokens = Math.max(0, usage.inputTokens ?? 0);
    const outputTokens = Math.max(0, usage.outputTokens ?? 0);
    const tokens = inputTokens + outputTokens;
    if (tokens <= 0) return [];
    const cost = estimateCostEur(provider, model, inputTokens, outputTokens);

    this.rollWindows();
    this.state.todayTokens += tokens;
    this.state.weekTokens += tokens;
    this.state.todayCostEur += cost;

    return this.checkThresholds();
  }

  /**
   * Pre-request budget admission check. Returns a structured block decision
   * only when `enforcementMode === "block"` and an active limit is exceeded.
   */
  checkEnforcement(now = Date.now()): BudgetBlockDecision | null {
    this.rollWindows(now);
    if ((this.config.enforcementMode ?? "alert") !== "block") return null;

    const cfg = this.config;
    if (cfg.costDailyEur && this.state.todayCostEur >= cfg.costDailyEur) {
      return {
        type: "cost-daily",
        threshold: cfg.costDailyEur,
        actual: this.state.todayCostEur,
        retryAfterSec: nextDayResetSeconds(now),
        message: `Daily cost budget exceeded: €${this.state.todayCostEur.toFixed(2)} / €${cfg.costDailyEur.toFixed(2)}`,
      };
    }
    if (cfg.tokenDaily && this.state.todayTokens >= cfg.tokenDaily) {
      return {
        type: "token-daily",
        threshold: cfg.tokenDaily,
        actual: this.state.todayTokens,
        retryAfterSec: nextDayResetSeconds(now),
        message: `Daily token budget exceeded: ${this.state.todayTokens.toLocaleString()} / ${cfg.tokenDaily.toLocaleString()} tokens`,
      };
    }
    if (cfg.tokenWeekly && this.state.weekTokens >= cfg.tokenWeekly) {
      return {
        type: "token-weekly",
        threshold: cfg.tokenWeekly,
        actual: this.state.weekTokens,
        retryAfterSec: nextWeekResetSeconds(now),
        message: `Weekly token budget exceeded: ${this.state.weekTokens.toLocaleString()} / ${cfg.tokenWeekly.toLocaleString()} tokens`,
      };
    }
    return null;
  }

  private listExceededTypes(): BudgetAlertType[] {
    const exceeded: BudgetAlertType[] = [];
    const cfg = this.config;
    if (cfg.tokenDaily && this.state.todayTokens >= cfg.tokenDaily) {
      exceeded.push("token-daily");
    }
    if (cfg.tokenWeekly && this.state.weekTokens >= cfg.tokenWeekly) {
      exceeded.push("token-weekly");
    }
    if (cfg.costDailyEur && this.state.todayCostEur >= cfg.costDailyEur) {
      exceeded.push("cost-daily");
    }
    return exceeded;
  }

  private checkThresholds(): BudgetAlert[] {
    const alerts: BudgetAlert[] = [];
    const cfg = this.config;

    if (cfg.tokenDaily && this.state.todayTokens >= cfg.tokenDaily) {
      const key = `token-daily-${this.state.dayStart}`;
      if (!this.fired.has(key)) {
        this.fired.add(key);
        alerts.push({
          type: "token-daily",
          threshold: cfg.tokenDaily,
          actual: this.state.todayTokens,
          message: `Daily token budget reached: ${this.state.todayTokens.toLocaleString()} / ${cfg.tokenDaily.toLocaleString()} tokens`,
        });
      }
    }
    if (cfg.tokenWeekly && this.state.weekTokens >= cfg.tokenWeekly) {
      const key = `token-weekly-${this.state.weekStart}`;
      if (!this.fired.has(key)) {
        this.fired.add(key);
        alerts.push({
          type: "token-weekly",
          threshold: cfg.tokenWeekly,
          actual: this.state.weekTokens,
          message: `Weekly token budget reached: ${this.state.weekTokens.toLocaleString()} / ${cfg.tokenWeekly.toLocaleString()} tokens`,
        });
      }
    }
    if (cfg.costDailyEur && this.state.todayCostEur >= cfg.costDailyEur) {
      const key = `cost-daily-${this.state.dayStart}`;
      if (!this.fired.has(key)) {
        this.fired.add(key);
        alerts.push({
          type: "cost-daily",
          threshold: cfg.costDailyEur,
          actual: this.state.todayCostEur,
          message: `Daily cost budget reached: €${this.state.todayCostEur.toFixed(2)} / €${cfg.costDailyEur.toFixed(2)}`,
        });
      }
    }

    for (const alert of alerts) this.dispatchAlert(alert);
    return alerts;
  }

  private dispatchAlert(alert: BudgetAlert): void {
    const actions = this.config.alertActions ?? ["log"];
    for (const action of actions) {
      try {
        if (action === "log") {
          console.warn(`[ocx:budget] ${alert.message}`);
        } else if (action === "posthog") {
          getServerPosthog()?.capture(TELEMETRY_EVENTS.BUDGET_EXCEEDED, {
            type: alert.type,
            threshold: alert.threshold,
            actual: alert.actual,
          });
        } else if (action === "webhook" && this.config.webhookUrl?.trim()) {
          const payload: WebhookPayload = {
            event: "budget.exceeded",
            timestamp: new Date().toISOString(),
            alert,
          };
          void this.webhookDispatcher.enqueue(payload, {
            webhookUrl: this.config.webhookUrl,
            webhookSecret: this.config.webhookSecret,
          });
        }
      } catch {
        /* alert dispatch never throws */
      }
    }
  }

  async sendTestWebhook(override?: {
    webhookUrl?: string;
    webhookSecret?: string;
    clearWebhookSecret?: boolean;
  }): Promise<WebhookDeliveryRecord> {
    const webhookUrl = (
      override?.webhookUrl ??
      this.config.webhookUrl ??
      ""
    ).trim();
    const webhookSecret =
      override?.clearWebhookSecret === true
        ? undefined
        : override?.webhookSecret !== undefined
          ? override.webhookSecret
          : this.config.webhookSecret;
    const payload: WebhookPayload = {
      event: "budget.test",
      timestamp: new Date().toISOString(),
      alert: {
        type: "test",
        threshold: 0,
        actual: 0,
        message: "OpenCodex budget webhook test notification",
      },
    };
    return this.webhookDispatcher.dispatch(payload, {
      webhookUrl,
      webhookSecret,
    });
  }

  getDeliveries(): WebhookDeliveryRecord[] {
    return this.webhookDispatcher.getDeliveries();
  }

  getUsageSummary(): UsageSummary {
    this.rollWindows();
    return {
      todayTokens: this.state.todayTokens,
      weekTokens: this.state.weekTokens,
      todayCostEur: this.state.todayCostEur,
      limits: {
        tokenDaily: this.config.tokenDaily,
        tokenWeekly: this.config.tokenWeekly,
        costDailyEur: this.config.costDailyEur,
      },
    };
  }

  getStatus(): BudgetStatus {
    const summary = this.getUsageSummary();
    return {
      ...summary,
      dayStart: this.state.dayStart,
      weekStart: this.state.weekStart,
      enforcementMode:
        this.config.enforcementMode === "block" ? "block" : "alert",
      exceeded: this.listExceededTypes(),
      config: sanitizeBudgetConfig(this.config),
    };
  }
}

let cachedTracker: BudgetTracker | undefined;
let unsubscribeBudgetUsageAppends: (() => void) | null = null;

/**
 * Singleton — constructed lazily from config on first use. Rehydrates if the
 * active config directory changed (e.g., isolated test homes) and applies any
 * newly supplied config.
 */
export function getBudgetTracker(config?: BudgetConfig): BudgetTracker {
  const currentDir = getConfigDir();
  if (cachedTracker && cachedTracker.getConfigDirPath() !== currentDir) {
    cachedTracker.shutdown();
    cachedTracker = undefined;
  }
  if (!cachedTracker) {
    cachedTracker = new BudgetTracker(config ?? {});
  } else if (config !== undefined) {
    cachedTracker.updateConfig(config);
  }
  return cachedTracker;
}

function handleUsageAppendForBudget(observation: UsageAppendObservation): void {
  if (!observation.usage) return;
  if (!cachedTracker || cachedTracker.getConfigDirPath() !== getConfigDir()) {
    return;
  }
  cachedTracker.recordUsage(
    observation.provider ?? "unknown",
    observation.model,
    observation.usage,
  );
}

/**
 * Idempotent process-wide registration subscribing the budget engine to
 * durable usage.jsonl appends. Called during server startup before listen.
 */
export function ensureBudgetUsageObserver(
  config?: BudgetConfig,
): BudgetTracker {
  const tracker = getBudgetTracker(config);
  if (!unsubscribeBudgetUsageAppends) {
    unsubscribeBudgetUsageAppends = subscribeUsageAppends(
      handleUsageAppendForBudget,
    );
  }
  return tracker;
}

/** Stop webhook timers and unsubscribe usage appends during graceful shutdown. */
export function shutdownBudgetTracker(): void {
  unsubscribeBudgetUsageAppends?.();
  unsubscribeBudgetUsageAppends = null;
  cachedTracker?.shutdown();
}

/** Reset singleton and observer (for tests). */
export function resetBudgetTracker(): void {
  unsubscribeBudgetUsageAppends?.();
  unsubscribeBudgetUsageAppends = null;
  cachedTracker?.shutdown();
  cachedTracker = undefined;
}
