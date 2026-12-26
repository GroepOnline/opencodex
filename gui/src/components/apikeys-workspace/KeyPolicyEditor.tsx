import { useState } from "react";
import { useT } from "../../i18n/shared";
import { useRoleGate } from "../../role-context";
import {
  buildPolicyPayload,
  policyDraftFromKey,
  type ApiKeyEntry,
  type ApiKeyPolicyDraft,
  type ApiKeyPolicyPayload,
} from "../../pages/api-keys-utils";

export function KeyPolicyEditor({
  entry,
  onUpdate,
}: {
  entry: ApiKeyEntry;
  onUpdate: (
    id: string,
    payload: ApiKeyPolicyPayload,
  ) => Promise<{ ok: boolean; error?: string }>;
}) {
  const t = useT();
  const ownerGate = useRoleGate("owner");
  const [prevEntryId, setPrevEntryId] = useState(entry.id);
  const [draft, setDraft] = useState<ApiKeyPolicyDraft>(() =>
    policyDraftFromKey(entry),
  );
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{
    tone: "ok" | "err";
    text: string;
  } | null>(null);

  if (prevEntryId !== entry.id) {
    setPrevEntryId(entry.id);
    setDraft(policyDraftFromKey(entry));
    setFeedback(null);
  }

  const handleSave = async () => {
    const built = buildPolicyPayload(draft, true);
    if (!built.ok) {
      setFeedback({ tone: "err", text: built.error });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const result = await onUpdate(entry.id, built.payload);
      if (result.ok) {
        setFeedback({ tone: "ok", text: t("api.policy.saved") });
      } else {
        setFeedback({
          tone: "err",
          text: result.error || t("api.policy.updateFailed"),
        });
      }
    } catch {
      setFeedback({ tone: "err", text: t("api.policy.updateFailed") });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="awi-section">
      <h3 className="awi-section-title">{t("api.policy.title")}</h3>
      <div className="api-policy-grid">
        <label className="api-policy-field">
          <span className="api-policy-label">
            {t("api.policy.allowedModels")}
          </span>
          <input
            type="text"
            className="input"
            aria-label={t("api.policy.allowedModels")}
            placeholder={t("api.policy.allowedModelsPlaceholder")}
            value={draft.allowedModels}
            disabled={ownerGate.disabled}
            title={ownerGate.reason}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, allowedModels: e.target.value }))
            }
          />
        </label>
        <label className="api-policy-field">
          <span className="api-policy-label">{t("api.policy.budgetUsd")}</span>
          <input
            type="number"
            min="0.01"
            step="0.01"
            className="input"
            aria-label={t("api.policy.budgetUsd")}
            placeholder={t("api.policy.budgetPlaceholder")}
            value={draft.budgetUsd}
            disabled={ownerGate.disabled}
            title={ownerGate.reason}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, budgetUsd: e.target.value }))
            }
          />
        </label>
        <label className="api-policy-field">
          <span className="api-policy-label">{t("api.policy.rpmLimit")}</span>
          <input
            type="number"
            min="1"
            step="1"
            className="input"
            aria-label={t("api.policy.rpmLimit")}
            placeholder={t("api.policy.rpmPlaceholder")}
            value={draft.rpmLimit}
            disabled={ownerGate.disabled}
            title={ownerGate.reason}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, rpmLimit: e.target.value }))
            }
          />
        </label>
        <label className="api-policy-field">
          <span className="api-policy-label">{t("api.policy.expiresAt")}</span>
          <input
            type="text"
            className="input"
            aria-label={t("api.policy.expiresAt")}
            placeholder={t("api.policy.expiresPlaceholder")}
            value={draft.expiresAt}
            disabled={ownerGate.disabled}
            title={ownerGate.reason}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, expiresAt: e.target.value }))
            }
          />
        </label>
      </div>
      <p className="muted small awi-policy-hint">{t("api.policy.clearHint")}</p>
      <div className="awi-policy-actions">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={saving || ownerGate.disabled}
          title={ownerGate.reason}
          onClick={() => {
            void handleSave();
          }}
        >
          {saving ? t("api.policy.saving") : t("api.policy.save")}
        </button>
        {!ownerGate.allowed && ownerGate.reason && (
          <p className="role-gate-hint">{ownerGate.reason}</p>
        )}
        {feedback && (
          <span
            className={`small awi-policy-feedback awi-policy-feedback--${feedback.tone}`}
            role="status"
          >
            {feedback.text}
          </span>
        )}
      </div>
    </div>
  );
}
