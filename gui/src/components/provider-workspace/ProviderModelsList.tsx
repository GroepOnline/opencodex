import { useI18n, useT } from "../../i18n/shared";
import { RoleGate, useRoleGate } from "../../role-context";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import {
  formatRequestCount,
  formatTokenCount,
} from "../../provider-workspace/usage";
import { Switch } from "../../ui";
import type { ProviderModelUsageRow } from "./types";

export function ProviderModelsList({
  item,
  customModel,
  catalog,
  query,
  models,
  visibleModels,
  copiedId,
  busyId,
  chipRenderCap,
  usageById,
  isModelOn,
  onCustomModelIdChange,
  onAddCustomModel,
  onRetryCustomModels,
  onQueryChange,
  onBulkToggle,
  onRetryModels,
  onToggleModel,
  onCopyModelId,
}: {
  item: WorkspaceItem;
  customModel: {
    id: string;
    saving: boolean;
    invalid: boolean;
    success: string | null;
    error: string | null;
    loadFailed: boolean;
  };
  catalog: {
    emptyBase: boolean;
    controlsBusy: boolean;
    allOn: boolean;
    allOff: boolean;
    providerDisabled: boolean;
    loading: boolean;
    loadFailed: boolean;
    capped: boolean;
  };
  query: string;
  models: string[];
  visibleModels: string[];
  copiedId: string | null;
  busyId: string | null;
  chipRenderCap: number;
  usageById: Map<string, ProviderModelUsageRow>;
  isModelOn: (modelId: string) => boolean;
  onCustomModelIdChange: (value: string) => void;
  onAddCustomModel: () => void;
  onRetryCustomModels: () => void;
  onQueryChange: (value: string) => void;
  onBulkToggle: (next: boolean) => void;
  onRetryModels?: () => void;
  onToggleModel: (modelId: string) => void;
  onCopyModelId: (modelId: string) => void;
}) {
  const t = useT();
  const { locale } = useI18n();
  const operatorGate = useRoleGate("operator");
  const {
    id: customModelId,
    saving: isCustomSaving,
    invalid: isCustomModelInvalid,
    success: customSuccess,
    error: customError,
    loadFailed: hasCustomModelsLoadFailed,
  } = customModel;
  const {
    emptyBase: isEmptyBase,
    controlsBusy: isControlsBusy,
    allOn: isAllOn,
    allOff: isAllOff,
    providerDisabled: isProviderDisabled,
    loading: isModelsLoading,
    loadFailed: hasModelsLoadFailed,
    capped: isCapped,
  } = catalog;

  return (
    <>
      <label
        className="text-label pws-custom-model-label"
        htmlFor={`pws-custom-model-${item.name}`}
      >
        {t("models.customAdd")}
      </label>
      <RoleGate requiredRole="owner">
        <div className="row pws-custom-model-row">
          <input
            id={`pws-custom-model-${item.name}`}
            className="input"
            value={customModelId}
            onChange={(event) => onCustomModelIdChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") onAddCustomModel();
            }}
            placeholder={t("models.customFieldModelIdPlaceholder")}
            aria-label={t("models.customAdd")}
            disabled={isCustomSaving}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={onAddCustomModel}
            disabled={isCustomSaving || isCustomModelInvalid}
          >
            {isCustomSaving
              ? t("models.customSaving")
              : t("models.customAddBtn")}
          </button>
        </div>
      </RoleGate>
      {customSuccess && (
        <p className="muted text-label" role="status">
          {customSuccess}
        </p>
      )}
      {customError && (
        <p className="pws-inline-error" role="alert">
          {customError}
          {hasCustomModelsLoadFailed && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onRetryCustomModels}
              style={{ marginLeft: 8 }}
            >
              {t("common.retry")}
            </button>
          )}
        </p>
      )}
      {!isEmptyBase && (
        <div className="pws-models-toolbar">
          <input
            type="search"
            className="input pws-model-search"
            placeholder={t("pws.modelSearchPlaceholder")}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            aria-label={t("pws.modelSearchPlaceholder")}
          />
          <div className="pws-models-bulk">
            <button
              type="button"
              className="btn btn-ghost btn-sm text-caption"
              disabled={
                isControlsBusy ||
                isAllOn ||
                models.length === 0 ||
                isProviderDisabled ||
                operatorGate.disabled
              }
              title={operatorGate.reason}
              onClick={() => onBulkToggle(true)}
            >
              {t("models.allOn")}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm text-caption"
              disabled={
                isControlsBusy ||
                isAllOff ||
                models.length === 0 ||
                isProviderDisabled ||
                operatorGate.disabled
              }
              title={operatorGate.reason}
              onClick={() => onBulkToggle(false)}
            >
              {t("models.allOff")}
            </button>
          </div>
        </div>
      )}
      {isModelsLoading && isEmptyBase ? (
        <p className="muted" role="status">
          {t("pws.modelsLoading")}
        </p>
      ) : hasModelsLoadFailed && isEmptyBase ? (
        <div role="alert" className="pws-inline-error">
          <span>{t("pws.modelsLoadFailed")}</span>
          {onRetryModels && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onRetryModels}
            >
              {t("pws.retry")}
            </button>
          )}
        </div>
      ) : isEmptyBase ? (
        <p className="muted">{t("pws.noModels")}</p>
      ) : models.length === 0 ? (
        <p className="muted" role="status">
          {t("pws.noModelMatch")}
        </p>
      ) : (
        <ul className="pws-model-list">
          {visibleModels.map((modelId) => {
            const isDefault = modelId === item.defaultModel;
            const on = isModelOn(modelId);
            const copied = copiedId === modelId;
            const usage =
              usageById.get(modelId) ??
              usageById.get(`${item.name}/${modelId}`);
            const usageLabel = usage
              ? `${formatTokenCount(usage.totalTokens, locale)} · ${formatRequestCount(usage.requests, locale)}`
              : null;
            return (
              <li
                key={modelId}
                className={`pws-model-chip${on ? "" : " pws-model-chip-off"}`}
              >
                <Switch
                  on={on}
                  onClick={() => onToggleModel(modelId)}
                  disabled={
                    isControlsBusy ||
                    isProviderDisabled ||
                    !operatorGate.allowed
                  }
                  label={modelId}
                />
                <button
                  type="button"
                  className="pws-model-chip-main"
                  onClick={() => onCopyModelId(modelId)}
                  title={usageLabel ? `${modelId} — ${usageLabel}` : modelId}
                  aria-label={
                    copied
                      ? t("pws.modelCopiedFor", { model: modelId })
                      : t("pws.copyModelIdFor", { model: modelId })
                  }
                >
                  <span className="pws-model-id">{modelId}</span>
                  {usageLabel ? (
                    <span className="pws-model-usage muted text-caption">
                      {usageLabel}
                    </span>
                  ) : null}
                </button>
                {isDefault ? (
                  <span className="badge badge-muted pws-model-flag">
                    {t("prov.defaultBadge")}
                  </span>
                ) : null}
                {busyId === modelId ? (
                  <span className="muted text-caption">…</span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {isCapped && (
        <p className="muted text-label" style={{ marginTop: 10 }}>
          {t("pws.modelsTruncated", {
            shown: String(chipRenderCap),
            total: String(models.length),
          })}
        </p>
      )}
    </>
  );
}
