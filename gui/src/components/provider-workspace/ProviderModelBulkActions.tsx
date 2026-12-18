import { useT } from "../../i18n/shared";

export default function ProviderModelBulkActions({
  canTurnAllOn,
  canTurnAllOff,
  onBulkToggle,
}: {
  canTurnAllOn: boolean;
  canTurnAllOff: boolean;
  onBulkToggle: (enabled: boolean) => void;
}) {
  const t = useT();
  return (
    <div className="pws-models-bulk">
      <button
        type="button"
        className="btn btn-ghost btn-sm text-caption"
        disabled={!canTurnAllOn}
        onClick={() => onBulkToggle(true)}
      >
        {t("models.allOn")}
      </button>
      <button
        type="button"
        className="btn btn-ghost btn-sm text-caption"
        disabled={!canTurnAllOff}
        onClick={() => onBulkToggle(false)}
      >
        {t("models.allOff")}
      </button>
    </div>
  );
}
