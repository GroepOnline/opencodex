import type { TFn } from "../../i18n/shared";
import { RoleGate } from "../../role-context";

export function AutoCleanupActionsBar({
  t,
  isSaving,
  isRunning,
  error,
  status,
  onSave,
  onRunNow,
}: {
  t: TFn;
  isSaving: boolean;
  isRunning: boolean;
  error: string | null;
  status: string | null;
  onSave: () => void;
  onRunNow: () => void;
}) {
  return (
    <div className="storage-policy-actions">
      <RoleGate requiredRole="owner" showHint>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={isSaving || isRunning}
          onClick={onSave}
        >
          {t("storage.policy.save")}
        </button>
        <button
          type="button"
          className="btn btn-sm"
          disabled={isSaving || isRunning}
          onClick={onRunNow}
        >
          {isRunning ? t("storage.policy.running") : t("storage.policy.runNow")}
        </button>
      </RoleGate>
      <span
        className={`storage-policy-actions__status${error ? " is-error" : ""}`}
        role={error ? "alert" : "status"}
        aria-live="polite"
      >
        {error ?? status ?? ""}
      </span>
    </div>
  );
}
