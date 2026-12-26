import { useI18n } from "../i18n/shared";
import type { ApiKeyPolicyDraft } from "./api-keys-utils";

export function ApiKeyCreatePolicyFields({
  policy,
  onChange,
  disabled = false,
}: {
  policy: ApiKeyPolicyDraft;
  onChange: (next: ApiKeyPolicyDraft) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  return (
    <details className="awi-inline-fold api-policy-fold">
      <summary>{t("api.policy.configureOptional")}</summary>
      <div className="awi-inline-fold-body api-policy-grid">
        <label className="api-policy-field">
          <span className="api-policy-label">
            {t("api.policy.allowedModels")}
          </span>
          <input
            id="api-key-allowed-models"
            type="text"
            className="input"
            placeholder={t("api.policy.allowedModelsPlaceholder")}
            value={policy.allowedModels}
            disabled={disabled}
            onChange={(e) =>
              onChange({ ...policy, allowedModels: e.target.value })
            }
          />
        </label>
        <label className="api-policy-field">
          <span className="api-policy-label">{t("api.policy.budgetUsd")}</span>
          <input
            id="api-key-budget-usd"
            type="number"
            min="0.01"
            step="0.01"
            className="input"
            placeholder={t("api.policy.budgetPlaceholder")}
            value={policy.budgetUsd}
            disabled={disabled}
            onChange={(e) => onChange({ ...policy, budgetUsd: e.target.value })}
          />
        </label>
        <label className="api-policy-field">
          <span className="api-policy-label">{t("api.policy.rpmLimit")}</span>
          <input
            id="api-key-rpm-limit"
            type="number"
            min="1"
            step="1"
            className="input"
            placeholder={t("api.policy.rpmPlaceholder")}
            value={policy.rpmLimit}
            disabled={disabled}
            onChange={(e) => onChange({ ...policy, rpmLimit: e.target.value })}
          />
        </label>
        <label className="api-policy-field">
          <span className="api-policy-label">{t("api.policy.expiresAt")}</span>
          <input
            id="api-key-expires-at"
            type="text"
            className="input"
            placeholder={t("api.policy.expiresPlaceholder")}
            value={policy.expiresAt}
            disabled={disabled}
            onChange={(e) => onChange({ ...policy, expiresAt: e.target.value })}
          />
        </label>
      </div>
    </details>
  );
}
