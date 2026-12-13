/**
 * Token/cost budget tracker with rolling windows.
 *
 * Keeps in-memory daily + weekly counters that reset at local midnight / week
 * boundary. Persists state to ~/.opencodex/budget-state.json so process restarts
 * don't lose the running total. Alerts fire when configured thresholds are crossed.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../config";
import { resolvePublicAddresses } from "../lib/destination-policy";
import { estimateCostEur } from "./pricing";
import {
  getServerPosthog,
  TELEMETRY_EVENTS,
} from "../telemetry/posthog-server";
import { subscribeUsageAppends, type UsageAppendObservation } from "./log";
import {
  redactWebhookUrl,
  validateBudgetWebhookUrlSync,
  type BudgetAlertAction,
} from "./budget-validation";
import type { OcxUsage } from "../types";

export interface BudgetConfig {
  tokenDaily?: number;
  tokenWeekly?: number;
  costDailyEur?: number;
  alertActions?: Array<BudgetAlertAction>;
  webhookUrl?: string;
}

export type BudgetAlertType = "token-daily" | "token-weekly" | "cost-daily";

export interface BudgetAlert {
  type: BudgetAlertType;
  threshold: number;
  actual: number;
  message: string;
}

export interface UsageSummary {
  todayTokens: number;
  weekTokens: number;
  todayCostEur: number;
  limits: { tokenDaily?: number; tokenWeekly?: number; costDailyEur?: number };
}

export interface WebhookDeliveryStatus {
  ok: boolean;
  timestamp: number;
  statusCode?: number;
  error?: string;
  alertType?: BudgetAlertType | "test";
  /** Redacted webhook URL (credentials, query string, and hash removed). */
  url: string;
  /** True when blocked locally by URL/SSRF policy before any network request. */
  blocked?: boolean;
}

export interface WebhookDispatchDeps {
  resolvePublicAddresses?: typeof resolvePublicAddresses;
  fetchFn?: typeof fetch;
}

interface PersistedState {
  /** Epoch ms for the day the counters apply to. */
  dayStart: number;
  /** Epoch ms for the week the counters apply to (Monday 00:00 local). */
  weekStart: number;
  todayTokens: number;
  todayCostEur: number;
  weekTokens: number;
}

/** Returns local-midnight epoch ms for the given timestamp's day. */
function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Returns local Monday 00:00 epoch ms for the given timestamp's week. */
function startOfWeek(ts: number): number {
  const d = new Date(startOfDay(ts));
  const dow = d.getDay(); // 0=Sun ... 6=Sat
  const diff = dow === 0 ? -6 : 1 - dow; // back to Monday
  d.setDate(d.getDate() + diff);
  return d.getTime();
}

const WEBHOOK_TIMEOUT_MS = 3_000;

export class BudgetTracker {
  private state: PersistedState;
  private config: BudgetConfig;
  /** Already-fired alerts (dedupe within a window so we don't spam). */
  private readonly fired = new Set<string>();
  private readonly statePath: string;
  private readonly webhookDeps: WebhookDispatchDeps;
  private lastWebhookDelivery: WebhookDeliveryStatus | null = null;
  private pendingWebhooks = new Set<Promise<WebhookDeliveryStatus>>();
  private dirty = false;
  private flushTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    config: BudgetConfig = {},
    webhookDeps: WebhookDispatchDeps = {},
  ) {
    this.config = { ...config };
    this.webhookDeps = webhookDeps;
    this.statePath = join(getConfigDir(), "budget-state.json");
    this.state = this.load();
    this.startFlushTimer();
  }

  private load(): PersistedState {
    const now = Date.now();
    const fresh: PersistedState = {
      dayStart: startOfDay(now),
      weekStart: startOfWeek(now),
      todayTokens: 0,
      todayCostEur: 0,
      weekTokens: 0,
    };
    try {
      if (!existsSync(this.statePath)) return fresh;
      const parsed = JSON.parse(
        readFileSync(this.statePath, "utf-8"),
      ) as PersistedState;
      if (!parsed || typeof parsed !== "object") return fresh;
      // Roll over windows if we've crossed a boundary.
      if (startOfDay(now) !== parsed.dayStart) {
        parsed.todayTokens = 0;
        parsed.todayCostEur = 0;
        parsed.dayStart = startOfDay(now);
      }
      if (startOfWeek(now) !== parsed.weekStart) {
        parsed.weekTokens = 0;
        parsed.weekStart = startOfWeek(now);
      }
      return { ...fresh, ...parsed };
    } catch {
      return fresh;
    }
  }

  private persist(): void {
    try {
      mkdirSync(getConfigDir(), { recursive: true, mode: 0o700 });
      writeFileSync(this.statePath, JSON.stringify(this.state), {
        mode: 0o600,
      });
      try {
        chmodSync(this.statePath, 0o600);
      } catch {
        /* best-effort */
      }
    } catch {
      /* persistence is best-effort */
    }
  }

  private startFlushTimer(): void {
    this.flushTimer = setInterval(() => {
      if (this.dirty) {
        this.persist();
        this.dirty = false;
      }
    }, 5_000);
    this.flushTimer.unref?.();
  }

  shutdown(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.dirty) {
      this.persist();
      this.dirty = false;
    }
  }

  /**
   * Apply updated budget configuration live without restarting the server.
   * Re-arms alert deduplication for any threshold whose configured limit changed.
   */
  updateConfig(config: BudgetConfig): void {
    const prev = this.config;
    this.config = {
      ...(config.tokenDaily !== undefined
        ? { tokenDaily: config.tokenDaily }
        : {}),
      ...(config.tokenWeekly !== undefined
        ? { tokenWeekly: config.tokenWeekly }
        : {}),
      ...(config.costDailyEur !== undefined
        ? { costDailyEur: config.costDailyEur }
        : {}),
      ...(config.alertActions !== undefined
        ? { alertActions: [...config.alertActions] }
        : {}),
      ...(config.webhookUrl !== undefined
        ? { webhookUrl: config.webhookUrl }
        : {}),
    };
    if (prev.tokenDaily !== this.config.tokenDaily) {
      this.fired.delete(`token-daily-${this.state.dayStart}`);
    }
    if (prev.tokenWeekly !== this.config.tokenWeekly) {
      this.fired.delete(`token-weekly-${this.state.weekStart}`);
    }
    if (prev.costDailyEur !== this.config.costDailyEur) {
      this.fired.delete(`cost-daily-${this.state.dayStart}`);
    }
  }

  getConfig(): BudgetConfig {
    return {
      ...this.config,
      ...(this.config.alertActions
        ? { alertActions: [...this.config.alertActions] }
        : {}),
    };
  }

  /** Returns the alert types that have already fired in the active day/week windows. */
  getFiredAlerts(): BudgetAlertType[] {
    this.rollWindows();
    const active: BudgetAlertType[] = [];
    if (this.fired.has(`token-daily-${this.state.dayStart}`))
      active.push("token-daily");
    if (this.fired.has(`token-weekly-${this.state.weekStart}`))
      active.push("token-weekly");
    if (this.fired.has(`cost-daily-${this.state.dayStart}`))
      active.push("cost-daily");
    return active;
  }

  getLastWebhookDelivery(): WebhookDeliveryStatus | null {
    return this.lastWebhookDelivery ? { ...this.lastWebhookDelivery } : null;
  }

  /** Wait for any in-flight async alert webhooks (useful in tests). */
  async flushPendingWebhooks(): Promise<void> {
    if (this.pendingWebhooks.size === 0) return;
    await Promise.allSettled([...this.pendingWebhooks]);
  }

  /**
   * Roll the day/week counters forward when the process has crossed a local
   * midnight or Monday boundary since the last touch. `load()` only runs at
   * construction, and the tracker is a long-lived singleton, so every read and
   * write has to re-check the window or a proxy left running overnight keeps
   * reporting (and alerting on) the previous window's totals.
   */
  private rollWindows(now = Date.now()): void {
    const dayStart = startOfDay(now);
    if (dayStart !== this.state.dayStart) {
      this.state.todayTokens = 0;
      this.state.todayCostEur = 0;
      this.state.dayStart = dayStart;
      this.dirty = true;
    }
    const weekStart = startOfWeek(now);
    if (weekStart !== this.state.weekStart) {
      this.state.weekTokens = 0;
      this.state.weekStart = weekStart;
      this.dirty = true;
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
    const tokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    if (tokens <= 0) return [];
    const cost = estimateCostEur(
      provider,
      model,
      usage.inputTokens ?? 0,
      usage.outputTokens ?? 0,
    );

    this.rollWindows();
    this.state.todayTokens += tokens;
    this.state.weekTokens += tokens;
    this.state.todayCostEur += cost;
    this.dirty = true;

    return this.checkThresholds();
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

  private async deliverWebhook(
    rawUrl: string,
    payload: unknown,
    alertType: BudgetAlertType | "test",
  ): Promise<WebhookDeliveryStatus> {
    const timestamp = Date.now();
    const redactedUrl = redactWebhookUrl(rawUrl);

    const syncError = validateBudgetWebhookUrlSync(rawUrl);
    if (syncError) {
      const status: WebhookDeliveryStatus = {
        ok: false,
        timestamp,
        error: syncError,
        alertType,
        url: redactedUrl,
        blocked: true,
      };
      this.lastWebhookDelivery = status;
      console.warn("[ocx:budget] webhook blocked", {
        alertType,
        url: redactedUrl,
        error: syncError,
      });
      return status;
    }

    const resolver =
      this.webhookDeps.resolvePublicAddresses ?? resolvePublicAddresses;
    try {
      await resolver(rawUrl.trim(), {
        context: "budget webhook URL",
        allowPrivateNetwork: false,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const status: WebhookDeliveryStatus = {
        ok: false,
        timestamp,
        error,
        alertType,
        url: redactedUrl,
        blocked: true,
      };
      this.lastWebhookDelivery = status;
      console.warn("[ocx:budget] webhook blocked", {
        alertType,
        url: redactedUrl,
        error,
      });
      return status;
    }

    const fetchFn = this.webhookDeps.fetchFn ?? fetch;
    try {
      const res = await fetchFn(rawUrl.trim(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
      if (!res.ok) {
        const error =
          `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`.trim();
        const status: WebhookDeliveryStatus = {
          ok: false,
          timestamp,
          statusCode: res.status,
          error,
          alertType,
          url: redactedUrl,
        };
        this.lastWebhookDelivery = status;
        console.warn("[ocx:budget] webhook delivery failed", {
          alertType,
          url: redactedUrl,
          statusCode: res.status,
          error,
        });
        return status;
      }
      const status: WebhookDeliveryStatus = {
        ok: true,
        timestamp,
        statusCode: res.status,
        alertType,
        url: redactedUrl,
      };
      this.lastWebhookDelivery = status;
      return status;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const status: WebhookDeliveryStatus = {
        ok: false,
        timestamp,
        error,
        alertType,
        url: redactedUrl,
      };
      this.lastWebhookDelivery = status;
      console.warn("[ocx:budget] webhook delivery failed", {
        alertType,
        url: redactedUrl,
        error,
      });
      return status;
    }
  }

  /** Send a test webhook notification and record the delivery status. */
  async sendTestWebhook(
    webhookUrlOverride?: string,
  ): Promise<WebhookDeliveryStatus> {
    const targetUrl = (
      webhookUrlOverride ??
      this.config.webhookUrl ??
      ""
    ).trim();
    if (!targetUrl) {
      const status: WebhookDeliveryStatus = {
        ok: false,
        timestamp: Date.now(),
        error: "No webhook URL configured",
        alertType: "test",
        url: "",
        blocked: true,
      };
      this.lastWebhookDelivery = status;
      return status;
    }
    return this.deliverWebhook(
      targetUrl,
      {
        test: true,
        alert: {
          type: "test",
          threshold: 0,
          actual: 0,
          message: "OpenCodex budget webhook test notification",
        },
        summary: this.getUsageSummary(),
      },
      "test",
    );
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
        } else if (action === "webhook" && this.config.webhookUrl) {
          const delivery = this.deliverWebhook(
            this.config.webhookUrl,
            { alert },
            alert.type,
          );
          this.pendingWebhooks.add(delivery);
          void delivery.finally(() => {
            this.pendingWebhooks.delete(delivery);
          });
        }
      } catch {
        /* alert dispatch never throws */
      }
    }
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
}

let cachedTracker: BudgetTracker | undefined;
let unsubscribeBudgetUsageAppends: (() => void) | null = null;

/** Singleton — constructed lazily from config on first use, or updated live when config is supplied. */
export function getBudgetTracker(config?: BudgetConfig): BudgetTracker {
  if (!cachedTracker) {
    cachedTracker = new BudgetTracker(config ?? {});
  } else if (config !== undefined) {
    cachedTracker.updateConfig(config);
  }
  return cachedTracker;
}

/** Flush and stop timers for the active singleton without constructing one if unused. */
export function shutdownBudgetTracker(): void {
  cachedTracker?.shutdown();
}

function recordBudgetUsageAppend(observation: UsageAppendObservation): void {
  if (!observation.usage) return;
  getBudgetTracker().recordUsage(
    observation.provider,
    observation.model,
    observation.usage,
  );
}

/**
 * Idempotent process-wide registration of the budget usage observer.
 * Applies the latest budget config to the singleton tracker and subscribes
 * once to durably appended usage rows.
 */
export function ensureBudgetUsageObserver(config?: BudgetConfig): void {
  getBudgetTracker(config ?? {});
  if (unsubscribeBudgetUsageAppends) return;
  unsubscribeBudgetUsageAppends = subscribeUsageAppends(
    recordBudgetUsageAppend,
  );
}

/** Test-only dispose for observer registration. */
export function resetBudgetUsageObserverForTests(): void {
  unsubscribeBudgetUsageAppends?.();
  unsubscribeBudgetUsageAppends = null;
}

/** Reset singleton (for tests). */
export function resetBudgetTracker(): void {
  resetBudgetUsageObserverForTests();
  cachedTracker?.shutdown();
  cachedTracker = undefined;
}
