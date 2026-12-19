import { useT } from "../../i18n/shared";

export default function ProviderModelCustomControls({
  providerName,
  readOnly,
  customModelId,
  isCustomSaving,
  isCustomModelInvalid,
  customSuccess,
  customError,
  didCustomModelsLoadFail,
  onCustomModelIdChange,
  onSubmit,
  onRetry,
}: {
  providerName: string;
  readOnly: boolean;
  customModelId: string;
  isCustomSaving: boolean;
  isCustomModelInvalid: boolean;
  customSuccess: string;
  customError: string;
  didCustomModelsLoadFail: boolean;
  onCustomModelIdChange: (value: string) => void;
  onSubmit: () => void;
  onRetry: () => void;
}) {
  const t = useT();
  return (
    <>
      {!readOnly && (
        <>
          <label
            className="text-label pws-custom-model-label"
            htmlFor={`pws-custom-model-${providerName}`}
          >
            {t("models.customAdd")}
          </label>
          <div className="row pws-custom-model-row">
            <input
              id={`pws-custom-model-${providerName}`}
              className="input"
              value={customModelId}
              onChange={(event) => onCustomModelIdChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") onSubmit();
              }}
              placeholder={t("models.customFieldModelIdPlaceholder")}
              aria-label={t("models.customAdd")}
              disabled={isCustomSaving}
            />
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={onSubmit}
              disabled={isCustomSaving || isCustomModelInvalid}
            >
              {isCustomSaving
                ? t("models.customSaving")
                : t("models.customAddBtn")}
            </button>
          </div>
        </>
      )}
      {customSuccess && (
        <p className="muted text-label" role="status">
          {customSuccess}
        </p>
      )}
      {customError && (
        <p className="pws-inline-error" role="alert">
          {customError}
          {didCustomModelsLoadFail && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onRetry}
              style={{ marginLeft: 8 }}
            >
              {t("common.retry")}
            </button>
          )}
        </p>
      )}
    </>
  );
}
