/**
 * Signed, SSRF-checked, retrying webhook dispatcher for budget alerts.
 *
 * Enforces HTTPS + public DNS resolution (`resolvePublicAddresses`), attaches
 * HMAC-SHA256 signatures when `webhookSecret` is configured, retries 5xx and
 * network errors up to 3 times with bounded exponential backoff, caps pending
 * retries, aborts cleanly on shutdown, and keeps recent outcomes in a ring buffer.
 */
import { createHmac, randomUUID } from "node:crypto";
import { resolvePublicAddresses } from "../lib/destination-policy";

export type WebhookEventType =
  "token-daily" | "token-weekly" | "cost-daily" | "test";

export type WebhookDeliveryStatus = "delivered" | "failed" | "rejected";

export interface WebhookDeliveryRecord {
  id: string;
  timestamp: number;
  eventType: WebhookEventType;
  url: string;
  status: WebhookDeliveryStatus;
  httpStatus?: number;
  attempts: number;
  durationMs: number;
  isSigned: boolean;
  error?: string;
}

export interface WebhookDispatchTarget {
  webhookUrl: string;
  webhookSecret?: string;
}

export interface WebhookPayload {
  event: "budget.exceeded" | "budget.test";
  timestamp: string;
  alert: {
    type: WebhookEventType;
    threshold: number;
    actual: number;
    message: string;
  };
}

export interface BudgetWebhookDispatcherOptions {
  maxRetries?: number;
  backoffBaseMs?: number;
  maxBackoffMs?: number;
  requestTimeoutMs?: number;
  maxPending?: number;
  maxHistory?: number;
  fetchFn?: typeof fetch;
  resolveAddresses?: typeof resolvePublicAddresses;
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BACKOFF_BASE_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_PENDING = 32;
const DEFAULT_MAX_HISTORY = 50;

export function signWebhookPayload(body: string, secret: string): string {
  const digest = createHmac("sha256", secret)
    .update(body, "utf8")
    .digest("hex");
  return `sha256=${digest}`;
}

export function validateWebhookUrlScheme(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Budget webhook URL is not a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Budget webhook URL must use https://");
  }
  if (!parsed.hostname) {
    throw new Error("Budget webhook URL has no hostname");
  }
  return parsed;
}

export class BudgetWebhookDispatcher {
  private readonly maxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly maxBackoffMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxPending: number;
  private readonly maxHistory: number;
  private readonly fetchFn: typeof fetch;
  private readonly resolveAddresses: typeof resolvePublicAddresses;

  private readonly history: WebhookDeliveryRecord[] = [];
  private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly activeSleepCancels = new Set<() => void>();
  private readonly activeControllers = new Set<AbortController>();
  private pendingCount = 0;
  private closed = false;

  constructor(options: BudgetWebhookDispatcherOptions = {}) {
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    this.maxHistory = options.maxHistory ?? DEFAULT_MAX_HISTORY;
    this.fetchFn = options.fetchFn ?? fetch;
    this.resolveAddresses = options.resolveAddresses ?? resolvePublicAddresses;
  }

  /** Return recent deliveries, newest first. */
  getDeliveries(): WebhookDeliveryRecord[] {
    return this.history.slice().reverse();
  }

  /** Current count of queued/in-flight webhook deliveries (for tests/observability). */
  getPendingCount(): number {
    return this.pendingCount;
  }

  /** Re-open a shut-down dispatcher if needed (e.g. after test reset). */
  reset(): void {
    this.shutdown();
    this.history.length = 0;
    this.closed = false;
  }

  /** Stop all pending retry timers and abort in-flight deliveries cleanly. */
  shutdown(): void {
    this.closed = true;
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    for (const cancel of this.activeSleepCancels) {
      cancel();
    }
    this.activeSleepCancels.clear();
    for (const controller of this.activeControllers) {
      try {
        controller.abort(new Error("budget webhook dispatcher shutdown"));
      } catch {
        /* ignore */
      }
    }
    this.activeControllers.clear();
    this.pendingCount = 0;
  }

  /** Fire-and-forget enqueue for runtime budget alerts (bounded pending cap). */
  enqueue(
    payload: WebhookPayload,
    target: WebhookDispatchTarget,
  ): Promise<WebhookDeliveryRecord> | null {
    if (this.closed) return null;
    if (this.pendingCount >= this.maxPending) {
      this.recordHistory({
        id: randomUUID(),
        timestamp: Date.now(),
        eventType: payload.alert.type,
        url: target.webhookUrl,
        status: "rejected",
        attempts: 0,
        durationMs: 0,
        isSigned: Boolean(target.webhookSecret?.trim()),
        error: `Webhook retry queue full (limit ${this.maxPending})`,
      });
      return null;
    }
    return this.dispatch(payload, target);
  }

  /** Dispatch a payload and resolve with its final delivery record. */
  async dispatch(
    payload: WebhookPayload,
    target: WebhookDispatchTarget,
  ): Promise<WebhookDeliveryRecord> {
    const id = randomUUID();
    const startedAt = Date.now();
    const url = target.webhookUrl.trim();
    const secret = target.webhookSecret?.trim();
    const isSigned = Boolean(secret);

    if (this.closed) {
      const record: WebhookDeliveryRecord = {
        id,
        timestamp: startedAt,
        eventType: payload.alert.type,
        url,
        status: "rejected",
        attempts: 0,
        durationMs: 0,
        isSigned,
        error: "Webhook dispatcher is shut down",
      };
      this.recordHistory(record);
      return record;
    }

    // 1. Validate HTTPS scheme + public DNS destination (SSRF protection).
    try {
      validateWebhookUrlScheme(url);
      await this.resolveAddresses(url, { context: "budget webhook URL" });
    } catch (err) {
      const record: WebhookDeliveryRecord = {
        id,
        timestamp: startedAt,
        eventType: payload.alert.type,
        url,
        status: "rejected",
        attempts: 0,
        durationMs: Date.now() - startedAt,
        isSigned,
        error: err instanceof Error ? err.message : String(err),
      };
      this.recordHistory(record);
      return record;
    }

    this.pendingCount += 1;
    try {
      return await this.deliverWithRetries({
        id,
        startedAt,
        payload,
        url,
        secret,
        isSigned,
      });
    } finally {
      this.pendingCount = Math.max(0, this.pendingCount - 1);
    }
  }

  private async deliverWithRetries(params: {
    id: string;
    startedAt: number;
    payload: WebhookPayload;
    url: string;
    secret: string | undefined;
    isSigned: boolean;
  }): Promise<WebhookDeliveryRecord> {
    const { id, startedAt, payload, url, secret, isSigned } = params;
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": "opencodex-budget-webhook",
      "X-OpenCodex-Event": payload.event,
      "X-OpenCodex-Timestamp": String(Math.floor(startedAt / 1000)),
    };
    if (secret) {
      headers["X-OpenCodex-Signature-256"] = signWebhookPayload(body, secret);
    }

    const totalAttempts = 1 + Math.max(0, this.maxRetries);
    let attempts = 0;
    let lastHttpStatus: number | undefined;
    let lastError: string | undefined;

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      if (this.closed) {
        lastError = "Aborted during shutdown";
        break;
      }
      attempts = attempt;
      const outcome = await this.attemptOnce(url, headers, body);
      lastHttpStatus = outcome.httpStatus;
      lastError = outcome.error;

      if (outcome.ok) {
        const record: WebhookDeliveryRecord = {
          id,
          timestamp: startedAt,
          eventType: payload.alert.type,
          url,
          status: "delivered",
          httpStatus: outcome.httpStatus,
          attempts,
          durationMs: Date.now() - startedAt,
          isSigned,
        };
        this.recordHistory(record);
        return record;
      }

      if (!outcome.retryable || attempt >= totalAttempts || this.closed) {
        break;
      }

      const delayMs = Math.min(
        this.maxBackoffMs,
        this.backoffBaseMs * Math.pow(2, attempt - 1),
      );
      const slept = await this.sleepCancellable(delayMs);
      if (!slept) {
        lastError = "Aborted during shutdown";
        break;
      }
    }

    const record: WebhookDeliveryRecord = {
      id,
      timestamp: startedAt,
      eventType: payload.alert.type,
      url,
      status: "failed",
      ...(lastHttpStatus !== undefined ? { httpStatus: lastHttpStatus } : {}),
      attempts,
      durationMs: Date.now() - startedAt,
      isSigned,
      ...(lastError ? { error: lastError } : {}),
    };
    this.recordHistory(record);
    return record;
  }

  private async attemptOnce(
    url: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<{
    ok: boolean;
    retryable: boolean;
    httpStatus?: number;
    error?: string;
  }> {
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timeout = setTimeout(() => {
      controller.abort(
        new Error(`Webhook request timed out after ${this.requestTimeoutMs}ms`),
      );
    }, this.requestTimeoutMs);
    timeout.unref?.();
    this.activeTimers.add(timeout);

    try {
      const response = await this.fetchFn(url, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 200 && response.status < 300) {
        return { ok: true, retryable: false, httpStatus: response.status };
      }
      if (response.status >= 300 && response.status < 400) {
        return {
          ok: false,
          retryable: false,
          httpStatus: response.status,
          error: `Webhook redirect (${response.status}) is not allowed`,
        };
      }
      if (response.status >= 500) {
        return {
          ok: false,
          retryable: true,
          httpStatus: response.status,
          error: `HTTP ${response.status}`,
        };
      }
      return {
        ok: false,
        retryable: false,
        httpStatus: response.status,
        error: `HTTP ${response.status}`,
      };
    } catch (err) {
      if (this.closed) {
        return {
          ok: false,
          retryable: false,
          error: "Aborted during shutdown",
        };
      }
      return {
        ok: false,
        retryable: true,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timeout);
      this.activeTimers.delete(timeout);
      this.activeControllers.delete(controller);
    }
  }

  private sleepCancellable(ms: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (ms <= 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeTimers.delete(timer);
        this.activeSleepCancels.delete(cancel);
        resolve(ok);
      };
      const cancel = () => finish(false);
      const timer = setTimeout(() => finish(!this.closed), ms);
      timer.unref?.();
      this.activeTimers.add(timer);
      this.activeSleepCancels.add(cancel);
    });
  }

  private recordHistory(record: WebhookDeliveryRecord): void {
    this.history.push(record);
    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory);
    }
  }
}
