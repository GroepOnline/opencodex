/**
 * Shared validation and redaction helpers for budget webhook URLs.
 *
 * Kept separate from `src/usage/budgets.ts` so `src/config.ts` can validate
 * budget configuration without introducing a circular import.
 */
import { assessUrlDestination } from "../lib/destination-policy";

export const BUDGET_ALERT_ACTIONS = ["log", "posthog", "webhook"] as const;
export type BudgetAlertAction = (typeof BUDGET_ALERT_ACTIONS)[number];

/**
 * Synchronous literal validation for a budget alert webhook URL.
 * Requires `https:` and blocks loopback, private, link-local, unspecified,
 * and cloud metadata destinations. Returns an error message or `null` if valid.
 */
export function validateBudgetWebhookUrlSync(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return "webhookUrl must not be empty";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "webhookUrl must be a valid HTTPS URL";
  }
  if (parsed.protocol !== "https:") {
    return "webhookUrl must use https:";
  }
  if (!parsed.hostname) {
    return "webhookUrl must include a hostname";
  }
  const assessment = assessUrlDestination(trimmed);
  if (
    !assessment ||
    (assessment.kind !== "public" && assessment.kind !== "hostname")
  ) {
    return `webhookUrl targets ${assessment?.detail ?? "an unsafe destination"}`;
  }
  return null;
}

/**
 * Redacts credentials, query parameters, and fragments from a webhook URL
 * before returning it in management API responses or logs.
 */
export function redactWebhookUrl(url: string): string {
  try {
    const trimmed = url.trim();
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "(invalid URL)";
    }
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, trimmed.endsWith("/") ? "/" : "");
  } catch {
    return "(invalid URL)";
  }
}

/** Returns true when the raw webhook URL contains credentials, query params, or a fragment. */
export function hasRedactedWebhookParts(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    return Boolean(
      parsed.username || parsed.password || parsed.search || parsed.hash,
    );
  } catch {
    return false;
  }
}
