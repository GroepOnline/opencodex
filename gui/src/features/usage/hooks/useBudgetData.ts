import { useCallback, useEffect, useRef, useState } from "react";
import {
  formatInsufficientRoleMessage,
  parseInsufficientRoleBody,
} from "../../../fetch-json";
import type { TFn } from "../../../i18n/shared";
import type {
  BudgetStatusResponse,
  BudgetUpdatePayload,
  WebhookDeliveryRecord,
} from "../model/budgets";

const BUDGET_ALERT_TYPES = new Set([
  "token-daily",
  "token-weekly",
  "cost-daily",
]);
const BUDGET_ALERT_ACTIONS = new Set(["log", "posthog", "webhook"]);
const BUDGET_ENFORCEMENT_MODES = new Set(["alert", "block"]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function hasValidBudgetShape(value: unknown): value is BudgetStatusResponse {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<BudgetStatusResponse>;
  if (
    !isFiniteNumber(candidate.todayTokens) ||
    !isFiniteNumber(candidate.weekTokens) ||
    !isFiniteNumber(candidate.todayCostEur) ||
    !isFiniteNumber(candidate.dayStart) ||
    !isFiniteNumber(candidate.weekStart) ||
    !BUDGET_ENFORCEMENT_MODES.has(candidate.enforcementMode ?? "") ||
    !Array.isArray(candidate.exceeded) ||
    !candidate.exceeded.every((item) => BUDGET_ALERT_TYPES.has(item))
  ) {
    return false;
  }
  if (!candidate.limits || typeof candidate.limits !== "object") return false;
  if (
    !isOptionalFiniteNumber(candidate.limits.tokenDaily) ||
    !isOptionalFiniteNumber(candidate.limits.tokenWeekly) ||
    !isOptionalFiniteNumber(candidate.limits.costDailyEur)
  ) {
    return false;
  }
  if (!candidate.config || typeof candidate.config !== "object") return false;
  const config = candidate.config;
  return (
    isOptionalFiniteNumber(config.tokenDaily) &&
    isOptionalFiniteNumber(config.tokenWeekly) &&
    isOptionalFiniteNumber(config.costDailyEur) &&
    Array.isArray(config.alertActions) &&
    config.alertActions.every((item) => BUDGET_ALERT_ACTIONS.has(item)) &&
    (config.webhookUrl === undefined ||
      typeof config.webhookUrl === "string") &&
    typeof config.hasWebhookSecret === "boolean" &&
    BUDGET_ENFORCEMENT_MODES.has(config.enforcementMode ?? "")
  );
}

function isBudgetStatusResponse(value: unknown): value is BudgetStatusResponse {
  return hasValidBudgetShape(value);
}

export function useBudgetData({ apiBase, t }: { apiBase: string; t: TFn }) {
  const [status, setStatus] = useState<BudgetStatusResponse | null>(null);
  const [deliveries, setDeliveries] = useState<WebhookDeliveryRecord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isTestingWebhook, setIsTestingWebhook] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deliveriesError, setDeliveriesError] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    isOk: boolean;
    delivery?: WebhookDeliveryRecord;
    error?: string;
  } | null>(null);
  const generationRef = useRef(0);
  const saveCompletionGenerationRef = useRef(0);
  const webhookTestGenerationRef = useRef(0);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const gen = ++generationRef.current;
      const saveCompletionGeneration = saveCompletionGenerationRef.current;
      try {
        const [statusSettled, deliveriesSettled] = await Promise.allSettled([
          fetch(`${apiBase}/api/budgets`, { signal }),
          fetch(`${apiBase}/api/budgets/deliveries`, { signal }),
        ]);
        const isCurrent = () =>
          !signal?.aborted &&
          gen === generationRef.current &&
          saveCompletionGeneration === saveCompletionGenerationRef.current;

        let statusJson: BudgetStatusResponse | null = null;
        let statusFailure: Error | null = null;
        let malformedStatus = false;
        if (statusSettled.status === "rejected") {
          statusFailure =
            statusSettled.reason instanceof Error
              ? statusSettled.reason
              : new Error(String(statusSettled.reason));
        } else {
          const statusRes = statusSettled.value;
          if (!statusRes.ok) {
            statusFailure = new Error(
              `${statusRes.status} ${statusRes.statusText}`.trim(),
            );
          } else {
            try {
              const parsed = (await statusRes.json()) as unknown;
              if (isBudgetStatusResponse(parsed)) statusJson = parsed;
              else malformedStatus = true;
            } catch (cause) {
              statusFailure =
                cause instanceof Error ? cause : new Error(String(cause));
            }
          }
        }

        if (deliveriesSettled.status === "rejected") {
          if (isCurrent()) {
            const detail =
              deliveriesSettled.reason instanceof Error
                ? deliveriesSettled.reason.message
                : "";
            setDeliveriesError(
              detail
                ? `${t("usage.budgets.deliveriesLoadError")} ${detail}`
                : t("usage.budgets.deliveriesLoadError"),
            );
          }
        } else {
          const deliveriesRes = deliveriesSettled.value;
          if (!deliveriesRes.ok) {
            if (isCurrent()) {
              const detail =
                `${deliveriesRes.status} ${deliveriesRes.statusText}`.trim();
              setDeliveriesError(
                detail
                  ? `${t("usage.budgets.deliveriesLoadError")} ${detail}`
                  : t("usage.budgets.deliveriesLoadError"),
              );
            }
          } else {
            try {
              const deliveriesJson = (await deliveriesRes.json()) as {
                deliveries?: WebhookDeliveryRecord[];
              } | null;
              if (!isCurrent()) return;
              if (
                !deliveriesJson ||
                typeof deliveriesJson !== "object" ||
                !Array.isArray(deliveriesJson.deliveries)
              ) {
                setDeliveriesError(t("usage.budgets.deliveriesLoadError"));
              } else {
                setDeliveries(deliveriesJson.deliveries);
                setDeliveriesError(null);
              }
            } catch {
              if (!isCurrent()) return;
              setDeliveriesError(t("usage.budgets.deliveriesLoadError"));
            }
          }
        }

        if (!isCurrent()) return;
        if (statusJson) {
          setStatus(statusJson);
          setLoadError(null);
          return;
        }
        if (malformedStatus) {
          setStatus(null);
          setLoadError(t("usage.budgets.loadError"));
          return;
        }
        throw statusFailure ?? new Error("Unknown budget status failure");
      } catch (cause) {
        if (
          signal?.aborted ||
          gen !== generationRef.current ||
          saveCompletionGeneration !== saveCompletionGenerationRef.current
        ) {
          return;
        }
        const detail = cause instanceof Error ? cause.message : "";
        setLoadError(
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
      setSaveError(null);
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
            const roleErr = parseInsufficientRoleBody(res.status, errJson);
            if (roleErr) {
              errorMessage = formatInsufficientRoleMessage(
                roleErr.requiredRole,
                roleErr.role,
                t,
              );
            } else if (
              typeof errJson.error === "string" &&
              errJson.error.trim()
            ) {
              errorMessage = errJson.error;
            }
          } catch {
            // Fall back to HTTP status text when error body is not JSON.
          }
          setSaveError(errorMessage);
          return false;
        }
        const json = (await res.json()) as unknown;
        if (!isBudgetStatusResponse(json)) {
          setSaveError(t("usage.budgets.saveError"));
          return false;
        }
        setStatus(json);
        setLoadError(null);
        setSaveMessage(t("usage.budgets.saved"));
        return true;
      } catch (cause) {
        setSaveError(
          cause instanceof Error ? cause.message : t("usage.budgets.saveError"),
        );
        return false;
      } finally {
        saveCompletionGenerationRef.current += 1;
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
            const roleErr = parseInsufficientRoleBody(res.status, errJson);
            if (roleErr) {
              errorMessage = formatInsufficientRoleMessage(
                roleErr.requiredRole,
                roleErr.role,
                t,
              );
            } else {
              const detail = errJson.error ?? errJson.delivery?.error;
              if (typeof detail === "string" && detail.trim()) {
                errorMessage = detail;
              }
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

  const error = saveError ?? loadError;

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
