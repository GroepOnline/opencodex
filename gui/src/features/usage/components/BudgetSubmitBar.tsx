import type { TFn } from "../../../i18n/shared";
import { RoleGate } from "../../../role-context";

export function BudgetSubmitBar({
  t,
  confirmation,
  webhook,
  isSaving,
  canSave,
}: {
  t: TFn;
  confirmation: {
    required: boolean;
    confirmed: boolean;
    onChange: (checked: boolean) => void;
  };
  webhook: {
    testing: boolean;
    url: string;
    secretCleared: boolean;
    secret: string;
    onTest: (payload: {
      webhookUrl: string;
      clearWebhookSecret?: boolean;
      webhookSecret?: string;
    }) => void;
  };
  isSaving: boolean;
  canSave: boolean;
}) {
  return (
    <div className="budget-submit-bar">
      {confirmation.required ? (
        <label className="budget-checkbox budget-confirm-checkbox">
          <input
            type="checkbox"
            checked={confirmation.confirmed}
            onChange={(e) => confirmation.onChange(e.target.checked)}
          />
          <span>{t("usage.budgets.blockConfirmLabel")}</span>
        </label>
      ) : null}
      <RoleGate requiredRole="owner" showHint>
        <div className="budget-submit-row">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={webhook.testing || !webhook.url.trim()}
            onClick={() =>
              webhook.onTest({
                webhookUrl: webhook.url.trim(),
                ...(webhook.secretCleared
                  ? { clearWebhookSecret: true }
                  : webhook.secret.trim()
                    ? { webhookSecret: webhook.secret.trim() }
                    : {}),
              })
            }
          >
            {webhook.testing
              ? t("usage.budgets.testingWebhook")
              : t("usage.budgets.testWebhook")}
          </button>
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={!canSave}
          >
            {isSaving ? t("usage.budgets.saving") : t("usage.budgets.save")}
          </button>
        </div>
      </RoleGate>
    </div>
  );
}
