import { useCallback, useEffect, useRef, useState } from "react";
import type { TFn } from "../../../i18n/shared";
import type {
  BudgetStatusResponse,
  BudgetUpdatePayload,
  WebhookDeliveryRecord,
} from "../model/budgets";

function isBudgetStatusResponse(value: unknown): value is BudgetStatusResponse {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<BudgetStatusResponse>;
  return (
    typeof candidate.todayTokens === "number" &&
    typeof candidate.weekTokens === "number" &&
    typeof candidate.todayCostEur === "number" &&
    Boolean(candidate.config && typeof candidate.config === "object") &&
    Boolean(candidate.limits && typeof candidate.limits === "object")
  );
}

export function useBudgetData({ apiBase, t }: { apiBase: string; t: TFn }) {
  const [status, setStatus] = useState<BudgetStatusResponse | null>(null);
  const [deliveries, setDeliveries] = useState<WebhookDeliveryRecord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isTestingWebhook, setIsTestingWebhook] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deliveriesError, setDeliveriesError] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    isOk: boolean;
    delivery?: WebhookDeliveryRecord;
    error?: string;
  } | null>(null);
  const generationRef = useRef(0);
  const webhookTestGenerationRef = useRef(0);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const gen = ++generationRef.current;
      try {
        const [statusSettled, deliveriesSettled] = await Promise.allSettled([
          fetch(`${apiBase}/api/budgets`, { signal }),
          fetch(`${apiBase}/api/budgets/deliveries`, { signal }),
        ]);
        if (statusSettled.status === "rejected") {
          throw statusSettled.reason;
        }
        const statusRes = statusSettled.value;
        if (!statusRes.ok) {
          throw new Error(`${statusRes.status} ${statusRes.statusText}`.trim());
        }
        const statusJson = (await statusRes.json()) as unknown;
        if (!isBudgetStatusResponse(statusJson)) {
          if (signal?.aborted || gen !== generationRef.current) return;
          setStatus(null);
          setError(t("usage.budgets.loadError"));
          return;
        }
        if (signal?.aborted || gen !== generationRef.current) return;
        setStatus(statusJson);
        setError(null);

        if (deliveriesSettled.status === "rejected") {
          const detail =
            deliveriesSettled.reason instanceof Error
              ? deliveriesSettled.reason.message
              : "";
          setDeliveriesError(
            detail
              ? `${t("usage.budgets.deliveriesLoadError")} ${detail}`
              : t("usage.budgets.deliveriesLoadError"),
          );
          return;
        }
        const deliveriesRes = deliveriesSettled.value;
        if (!deliveriesRes.ok) {
          const detail =
            `${deliveriesRes.status} ${deliveriesRes.statusText}`.trim();
          setDeliveriesError(
            detail
              ? `${t("usage.budgets.deliveriesLoadError")} ${detail}`
              : t("usage.budgets.deliveriesLoadError"),
          );
          return;
        }
        try {
          const deliveriesJson = (await deliveriesRes.json()) as {
            deliveries?: WebhookDeliveryRecord[];
          } | null;
          if (signal?.aborted || gen !== generationRef.current) return;
          if (
            !deliveriesJson ||
            typeof deliveriesJson !== "object" ||
            !Array.isArray(deliveriesJson.deliveries)
          ) {
            setDeliveriesError(t("usage.budgets.deliveriesLoadError"));
            return;
          }
          setDeliveries(deliveriesJson.deliveries);
          setDeliveriesError(null);
        } catch {
          if (signal?.aborted || gen !== generationRef.current) return;
          setDeliveriesError(t("usage.budgets.deliveriesLoadError"));
        }
      } catch (cause) {
        if (signal?.aborted || gen !== generationRef.current) return;
        const detail = cause instanceof Error ? cause.message : "";
        setError(
          detail
            ? `${t("usage.budgets.loadError")} ${detail}`
            : t("usage.budgets.loadError"),
        );
      } finally {
        if (gen === generationRef.current) setIsLoading(false);
      }
    },
    [apiBase, t],
  );

  useEffect(() => {
    const controller = new AbortController();
    const run = () => {
      void load(controller.signal);
    };
    const timeout = window.setTimeout(run, 0);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      run();
    }, 30_000);
    return () => {
      window.clearTimeout(timeout);
      window.clearInterval(interval);
      generationRef.current += 1;
      controller.abort();
    };
  }, [load]);

  const saveBudgets = useCallback(
    async (payload: BudgetUpdatePayload): Promise<boolean> => {
      setIsSaving(true);
      setSaveMessage(null);
      setError(null);
      try {
        const res = await fetch(`${apiBase}/api/budgets`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          let errorMessage = `${res.status} ${res.statusText}`.trim();
          try {
            const errJson = (await res.json()) as { error?: string };
            if (typeof errJson.error === "string" && errJson.error.trim()) {
              errorMessage = errJson.error;
            }
          } catch {
            // Fall back to HTTP status text when error body is not JSON.
          }
          setError(errorMessage);
          return false;
        }
        const json = (await res.json()) as BudgetStatusResponse & {
          ok?: boolean;
          error?: string;
        };
        setStatus(json);
        setSaveMessage(t("usage.budgets.saved"));
        return true;
      } catch (cause) {
        setError(
          cause instanceof Error ? cause.message : t("usage.budgets.saveError"),
        );
        return false;
      } finally {
        setIsSaving(false);
      }
    },
    [apiBase, t],
  );

  const testWebhook = useCallback(
    async (override?: {
      webhookUrl?: string;
      webhookSecret?: string;
      clearWebhookSecret?: boolean;
    }) => {
      const testGeneration = ++webhookTestGenerationRef.current;
      const isCurrentTest = () =>
        testGeneration === webhookTestGenerationRef.current;
      setIsTestingWebhook(true);
      setTestResult(null);
      try {
        const res = await fetch(`${apiBase}/api/budgets/test-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(override ?? {}),
        });
        if (!res.ok) {
          let delivery: WebhookDeliveryRecord | undefined;
          let errorMessage = `${res.status} ${res.statusText}`.trim();
          try {
            const errJson = (await res.json()) as {
              delivery?: WebhookDeliveryRecord;
              error?: string;
            };
            delivery = errJson.delivery;
            const detail = errJson.error ?? errJson.delivery?.error;
            if (typeof detail === "string" && detail.trim()) {
              errorMessage = detail;
            }
          } catch {
            // Fall back to HTTP status text when error body is not JSON.
          }
          if (!isCurrentTest()) return;
          setTestResult({
            isOk: false,
            delivery,
            error: errorMessage,
          });
          await load();
          return;
        }
        const json = (await res.json()) as {
          ok?: boolean;
          delivery?: WebhookDeliveryRecord;
          error?: string;
        };
        if (!isCurrentTest()) return;
        setTestResult({
          isOk: Boolean(json.ok),
          delivery: json.delivery,
          error: json.error ?? json.delivery?.error,
        });
        await load();
      } catch (cause) {
        if (!isCurrentTest()) return;
        setTestResult({
          isOk: false,
          error:
            cause instanceof Error
              ? cause.message
              : t("usage.budgets.webhookFailed"),
        });
      } finally {
        if (isCurrentTest()) setIsTestingWebhook(false);
      }
    },
    [apiBase, load, t],
  );

  const clearTestResult = useCallback(() => {
    webhookTestGenerationRef.current += 1;
    setTestResult(null);
    setIsTestingWebhook(false);
  }, []);

  const reload = useCallback(() => {
    setIsLoading(true);
    void load();
  }, [load]);

  return {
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
  };
}
