import { useI18n, useT } from "../../i18n/shared";
import { Switch } from "../../ui";
import {
  formatRequestCount,
  formatTokenCount,
} from "../../provider-workspace/usage";
import type { ProviderModelUsageRow } from "./types";

export default function ProviderModelList({
  visibleModels,
  providerName,
  defaultModel,
  readOnly,
  isControlBusy,
  isProviderDisabled,
  copiedId,
  busyId,
  usageById,
  isModelOn,
  onToggleModel,
  onCopyModelId,
}: {
  visibleModels: string[];
  providerName: string;
  defaultModel?: string;
  readOnly: boolean;
  isControlBusy: boolean;
  isProviderDisabled: boolean;
  copiedId: string | null;
  busyId: string | null;
  usageById: Map<string, ProviderModelUsageRow>;
  isModelOn: (modelId: string) => boolean;
  onToggleModel: (modelId: string) => void;
  onCopyModelId: (modelId: string) => void;
}) {
  const t = useT();
  const { locale } = useI18n();
  return (
    <ul className="pws-model-list">
      {visibleModels.map((modelId) => {
        const isDefault = modelId === defaultModel;
        const on = isModelOn(modelId);
        const copied = copiedId === modelId;
        const usage =
          usageById.get(modelId) ?? usageById.get(`${providerName}/${modelId}`);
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
              disabled={readOnly || isControlBusy || isProviderDisabled}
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
  );
}
