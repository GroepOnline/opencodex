import type { OcxApiKeyEntry } from "../api-key-types";
import { estimateCostUsd } from "./pricing";
import type { BudgetBlockDecision } from "./budgets";

export class ApiKeySpendLedger {
  private readonly spendUsd = new Map<string, number>();

  clear(): void {
    this.spendUsd.clear();
  }

  record(
    apiKeyId: string | undefined,
    provider: string,
    model: string | undefined,
    inputTokens: number,
    outputTokens: number,
  ): void {
    if (!apiKeyId) return;
    const costUsd = estimateCostUsd(provider, model, inputTokens, outputTokens);
    if (costUsd > 0) {
      this.spendUsd.set(apiKeyId, (this.spendUsd.get(apiKeyId) ?? 0) + costUsd);
    }
  }

  getSpendUsd(apiKeyId: string): number {
    return this.spendUsd.get(apiKeyId) ?? 0;
  }

  checkBudget(
    apiKey: Pick<OcxApiKeyEntry, "id" | "budgetUsd">,
  ): BudgetBlockDecision | null {
    if (apiKey.budgetUsd === undefined || !Number.isFinite(apiKey.budgetUsd)) {
      return null;
    }
    const actual = this.getSpendUsd(apiKey.id);
    if (actual >= apiKey.budgetUsd) {
      return {
        type: "api-key-budget",
        threshold: apiKey.budgetUsd,
        actual,
        retryAfterSec: 3600,
        message: `API key budget exceeded: $${actual.toFixed(4)} / $${apiKey.budgetUsd.toFixed(2)}`,
      };
    }
    return null;
  }
}
