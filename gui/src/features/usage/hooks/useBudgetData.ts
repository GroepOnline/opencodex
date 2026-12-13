import { useCallback, useEffect, useState } from "react";
import type { TFn } from "../../../i18n/shared";

export type BudgetAlertAction = "log" | "posthog" | "webhook";
export type BudgetAlertType = "token-daily" | "token-weekly" | "cost-daily";

export interface BudgetUsageSummary {
  todayTokens: number;
  weekTokens: number;
  todayCostEur: number;
  limits: {
    tokenDaily?: number;
    tokenWeekly?: number;
    costDailyEur?: number;
  };
}

export interface BudgetPublicConfig {
  tokenDaily?: number;
  tokenWeekly?: number;
  costDailyEur?: number;
  alertActions: BudgetAlertAction[];
  webhookUrl?: string;
  hasWebhookUrl: boolean;
  webhookUrlRedacted: boolean;
}

export interface WebhookDeliveryStatus {
  ok: boolean;
  timestamp: number;
  statusCode?: number;
  error?: string;
  alertType?: BudgetAlertType | "test";
  url: string;
  blocked?: boolean;
}

export interface BudgetApiResponse {
  summary: BudgetUsageSummary;
  config: BudgetPublicConfig;
  firedAlerts: BudgetAlertType[];
  lastWebhookDelivery: WebhookDeliveryStatus | null;
}

export interface BudgetUpdatePayload {
  tokenDaily?: number | null;
  tokenWeekly?: number | null;
  costDailyEur?: number | null;
  alertActions?: BudgetAlertAction[];
  webhookUrl?: string | null;
}

export interface TestWebhookResult {
  ok: boolean;
  error?: string;
  delivery?: WebhookDeliveryStatus;
}

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error.trim()) {
      return body.error.trim();
    }
  } catch {
    /* ignore non-JSON error body */
  }
  return `${res.status} ${res.statusText}`.trim();
}

function isBudgetApiResponse(value: unknown): value is BudgetApiResponse {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (!record.summary || typeof record.summary !== "object") return false;
  if (!record.config || typeof record.config !== "object") return false;
  const summary = record.summary as Record<string, unknown>;
  return (
    typeof summary.todayTokens === "number" &&
    typeof summary.weekTokens === "number" &&
    typeof summary.todayCostEur === "number" &&
    typeof summary.limits === "object" &&
    summary.limits !== null
  );
}

export function useBudgetData({ apiBase, t }: { apiBase: string; t: TFn }) {
  const [data, setData] = useState<BudgetApiResponse | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<TestWebhookResult | null>(null);

  const fetchBudgets = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await fetch(`${apiBase}/api/budgets`, { signal });
        if (res.status === 404) {
          if (!signal?.aborted) {
            setUnavailable(true);
            setError(null);
          }
          return;
        }
        if (!res.ok) throw new Error(await readErrorMessage(res));
        const json: unknown = await res.json();
        if (signal?.aborted) return;
        if (!isBudgetApiResponse(json)) {
          setUnavailable(true);
          setError(null);
          return;
        }
        setUnavailable(false);
        setData(json);
        setError(null);
      } catch (cause) {
        if (signal?.aborted) return;
        const detail = cause instanceof Error ? cause.message : "";
        setError(
          detail
            ? `${t("usage.budget.loadError")} ${detail}`
            : t("usage.budget.loadError"),
        );
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [apiBase, t],
  );

  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      void fetchBudgets(controller.signal);
    }, 0);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void fetchBudgets(controller.signal);
    }, 30_000);
    return () => {
      window.clearTimeout(timeout);
      window.clearInterval(interval);
      controller.abort();
    };
  }, [fetchBudgets]);

  const saveBudgets = useCallback(
    async (payload: BudgetUpdatePayload): Promise<boolean> => {
      setSaving(true);
      setError(null);
      setSaveMessage(null);
      try {
        const res = await fetch(`${apiBase}/api/budgets`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          throw new Error(await readErrorMessage(res));
        }
        const json = (await res.json()) as BudgetApiResponse;
        setData(json);
        setSaveMessage(t("usage.budget.saved"));
        return true;
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : "";
        setError(
          detail
            ? `${t("usage.budget.saveError")} ${detail}`
            : t("usage.budget.saveError"),
        );
        return false;
      } finally {
        setSaving(false);
      }
    },
    [apiBase, t],
  );

  const testWebhook = useCallback(
    async (webhookUrlOverride?: string): Promise<TestWebhookResult> => {
      setTesting(true);
      setTestResult(null);
      try {
        const res = await fetch(`${apiBase}/api/budgets/test-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            webhookUrlOverride ? { webhookUrl: webhookUrlOverride } : {},
          ),
        });
        if (!res.ok) {
          let payload: Partial<TestWebhookResult> | null = null;
          try {
            payload = (await res.json()) as Partial<TestWebhookResult>;
          } catch {
            /* ignore non-JSON error body */
          }
          const result: TestWebhookResult = {
            ok: false,
            error:
              typeof payload?.error === "string" && payload.error.trim()
                ? payload.error.trim()
                : `${res.status} ${res.statusText}`.trim() ||
                  t("usage.budget.webhookFailed"),
            delivery: payload?.delivery,
          };
          setTestResult(result);
          if (result.delivery) {
            setData((prev) =>
              prev
                ? { ...prev, lastWebhookDelivery: result.delivery ?? null }
                : prev,
            );
          }
          return result;
        }
        const json = (await res.json()) as TestWebhookResult;
        const result: TestWebhookResult = {
          ok: Boolean(json.ok),
          error: json.error,
          delivery: json.delivery,
        };
        setTestResult(result);
        if (result.delivery) {
          setData((prev) =>
            prev
              ? { ...prev, lastWebhookDelivery: result.delivery ?? null }
              : prev,
          );
        }
        return result;
      } catch (cause) {
        const result: TestWebhookResult = {
          ok: false,
          error:
            cause instanceof Error
              ? cause.message
              : t("usage.budget.webhookFailed"),
        };
        setTestResult(result);
        return result;
      } finally {
        setTesting(false);
      }
    },
    [apiBase, t],
  );

  return {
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
  };
}
