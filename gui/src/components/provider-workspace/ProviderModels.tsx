/**
 * ProviderModels — models tab: searchable chips with per-model on/off,
 * fetch/refresh, and 30d usage insight. Chip click still copies the id.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n/shared";
import {
  modelVisible,
  putModelVisibility,
  type ProviderModelMap,
} from "../../model-visibility";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import { filterModels } from "../../provider-workspace/report";
import type { ProviderCatalogRow, ProviderModelUsageRow } from "./types";
import { refreshProviderModels } from "../../provider-workspace/refresh-models";
import ProviderModelBulkActions from "./ProviderModelBulkActions";
import ProviderModelCustomControls from "./ProviderModelCustomControls";
import ProviderModelList from "./ProviderModelList";
import ProviderModelsToolbar from "./ProviderModelsToolbar";
import ProviderModelsNotices from "./ProviderModelsNotices";

export default function ProviderModels({
  item,
  apiBase,
  availableModels,
  hasLiveModels,
  selectedModels,
  modelUsage,
  modelsLoading = false,
  modelsLoadFailed = false,
  needsReauth = false,
  readOnly = false,
  onRetryModels,
  onOpenAccounts,
}: {
  item: WorkspaceItem;
  apiBase: string;
  availableModels: string[];
  selectedModels: string[];
  /** 30d per-model usage rows for this provider (from /api/usage). */
  modelUsage?: ProviderModelUsageRow[];
  /** Server-reported: did the last successful discovery return any rows? */
  hasLiveModels: boolean;
  modelsLoading?: boolean;
  modelsLoadFailed?: boolean;
  /** Active OAuth account needs a fresh login before live discovery works. */
  needsReauth?: boolean;
  /** Hide and inert catalog/custom-model mutation controls for non-owner roles. */
  readOnly?: boolean;
  onRetryModels?: () => void;
  onOpenAccounts?: () => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [customModelId, setCustomModelId] = useState("");
  const [customSaving, setCustomSaving] = useState(false);
  const [customError, setCustomError] = useState("");
  const [customSuccess, setCustomSuccess] = useState("");
  const [customModelIds, setCustomModelIds] = useState<string[]>([]);
  const [customModelsReady, setCustomModelsReady] = useState(false);
  const [customModelsLoadFailed, setCustomModelsLoadFailed] = useState(false);
  const [customModelsLoadEpoch, setCustomModelsLoadEpoch] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [disabledNamespaced, setDisabledNamespaced] = useState<Set<string>>(
    new Set(),
  );
  const [catalogEpoch, setCatalogEpoch] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [actionStatus, setActionStatus] = useState("");
  const [actionOk, setActionOk] = useState(true);
  const copyResetRef = useRef<number | null>(null);

  const selectedMap = useMemo<ProviderModelMap>(
    () => ({ [item.name]: selectedModels }),
    [item.name, selectedModels],
  );
  const configuredModels = useMemo(() => item.models ?? [], [item.models]);
  const usageById = useMemo(() => {
    const map = new Map<string, ProviderModelUsageRow>();
    for (const row of modelUsage ?? []) {
      const key = row.resolvedModel || row.model;
      const bare = key.includes("/") ? key.slice(key.indexOf("/") + 1) : key;
      // Prefer higher-token row if both namespaced and bare collide.
      const prev = map.get(bare);
      if (!prev || row.totalTokens > prev.totalTokens) map.set(bare, row);
      if (key !== bare) map.set(key, row);
    }
    return map;
  }, [modelUsage]);

  const trimmedCustomModelId = customModelId.trim();
  const customModelInvalid =
    !customModelsReady ||
    !trimmedCustomModelId ||
    trimmedCustomModelId.includes("/") ||
    availableModels.includes(trimmedCustomModelId) ||
    customModelIds.includes(trimmedCustomModelId) ||
    configuredModels.includes(trimmedCustomModelId) ||
    item.defaultModel === trimmedCustomModelId;
  const models = useMemo(
    () =>
      filterModels(
        availableModels,
        item.defaultModel,
        query,
        configuredModels,
        customModelIds,
        hasLiveModels,
      ),
    [
      availableModels,
      item.defaultModel,
      query,
      configuredModels,
      customModelIds,
      hasLiveModels,
    ],
  );

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const response = await fetch(`${apiBase}/api/custom-models`);
        if (!response.ok) throw new Error();
        const rows: unknown = await response.json();
        if (!Array.isArray(rows)) throw new Error("Invalid custom model list");
        if (!active) return;
        setCustomModelIds(
          rows.flatMap((row) => {
            if (!row || typeof row !== "object") return [];
            const model = row as { provider?: unknown; modelId?: unknown };
            return model.provider === item.name &&
              typeof model.modelId === "string"
              ? [model.modelId]
              : [];
          }),
        );
        setCustomModelsLoadFailed(false);
        setCustomError("");
        setCustomModelsReady(true);
      } catch {
        if (!active) return;
        setCustomModelIds([]);
        setCustomModelsReady(false);
        setCustomModelsLoadFailed(true);
        setCustomError(t("models.networkError"));
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [apiBase, item.name, t, customModelsLoadEpoch]);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const response = await fetch(`${apiBase}/api/models`);
        if (!response.ok) throw new Error();
        const rows: unknown = await response.json();
        if (!Array.isArray(rows)) throw new Error("invalid models");
        if (!active) return;
        const blocked = new Set<string>();
        for (const row of rows) {
          if (!row || typeof row !== "object") continue;
          const m = row as ProviderCatalogRow;
          if (m.provider !== item.name || typeof m.id !== "string") continue;
          if (m.disabled === true) {
            if (typeof m.namespaced === "string") blocked.add(m.namespaced);
            blocked.add(m.id);
          }
        }
        setDisabledNamespaced(blocked);
      } catch {
        if (!active) return;
        /* keep last known disabled set */
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [apiBase, item.name, catalogEpoch]);

  const retryCustomModels = () => {
    setCustomModelsReady(false);
    setCustomModelsLoadFailed(false);
    setCustomError("");
    setCustomModelsLoadEpoch((epoch) => epoch + 1);
  };

  useEffect(
    () => () => {
      if (copyResetRef.current != null)
        window.clearTimeout(copyResetRef.current);
    },
    [],
  );

  const copyModelId = async (modelId: string) => {
    try {
      await navigator.clipboard.writeText(modelId);
      setCopiedId(modelId);
      if (copyResetRef.current != null)
        window.clearTimeout(copyResetRef.current);
      copyResetRef.current = window.setTimeout(() => {
        setCopiedId((prev) => (prev === modelId ? null : prev));
        copyResetRef.current = null;
      }, 1200);
    } catch {
      /* ignore clipboard failures */
    }
  };

  // Native GPT passthrough rows only exist under the canonical "openai"
  // provider, and /api/model-visibility accepts native=true exactly for that
  // provider. Deriving the flag from the provider name (instead of the async
  // /api/models metadata) keeps toggles valid before the catalog fetch lands.
  const isNativeProvider = item.name === "openai";

  const isModelOn = (modelId: string) =>
    modelVisible(
      selectedMap,
      item.name,
      modelId,
      isNativeProvider,
      disabledNamespaced.has(modelId) ||
        disabledNamespaced.has(`${item.name}/${modelId}`),
    );

  /** Returns whether the server accepted the change, so callers can roll back. */
  const applyVisibility = async (
    targets: string[],
    enabled: boolean,
  ): Promise<boolean> => {
    setActionStatus("");
    try {
      const response = await putModelVisibility(
        apiBase,
        "models",
        item.name,
        targets.map((id) => ({ id, native: isNativeProvider })),
        enabled,
      );
      if (!response.ok) {
        setActionOk(false);
        setActionStatus(t("models.saveFailed"));
        return false;
      }
      setActionOk(true);
      setActionStatus(t("models.applied"));
      setCatalogEpoch((epoch) => epoch + 1);
      onRetryModels?.();
      return true;
    } catch {
      setActionOk(false);
      setActionStatus(t("models.networkError"));
      return false;
    }
  };

  const toggleModel = async (modelId: string) => {
    if (readOnly || busyId || bulkBusy || fetching) return;
    const next = !isModelOn(modelId);
    setBusyId(modelId);
    const previousDisabled = disabledNamespaced;
    // Optimistic disabled-set update for snappy chips.
    setDisabledNamespaced((prev) => {
      const nextSet = new Set(prev);
      const namespaced = isNativeProvider ? modelId : `${item.name}/${modelId}`;
      if (next) {
        nextSet.delete(modelId);
        nextSet.delete(namespaced);
      } else {
        nextSet.add(namespaced);
      }
      return nextSet;
    });
    const saved = await applyVisibility([modelId], next);
    // A rejected update must not leave the chip showing the optimistic state.
    if (!saved) setDisabledNamespaced(previousDisabled);
    setBusyId(null);
  };

  const bulkToggle = async (enable: boolean) => {
    if (readOnly || bulkBusy || busyId || fetching || models.length === 0)
      return;
    setBulkBusy(true);
    // Every model matching the current search, not just the render-capped
    // chips: the capped tail would otherwise keep its old visibility.
    const previousDisabled = disabledNamespaced;
    setDisabledNamespaced((prev) => {
      const nextSet = new Set(prev);
      for (const id of models) {
        const namespaced = isNativeProvider ? id : `${item.name}/${id}`;
        if (enable) {
          nextSet.delete(id);
          nextSet.delete(namespaced);
        } else {
          nextSet.add(namespaced);
        }
      }
      return nextSet;
    });
    const saved = await applyVisibility(models, enable);
    if (!saved) setDisabledNamespaced(previousDisabled);
    setBulkBusy(false);
  };

  const fetchModels = async () => {
    if (readOnly || fetching || busyId || bulkBusy) return;
    setFetching(true);
    setActionStatus("");
    try {
      const result = await refreshProviderModels(apiBase, item.name);
      if (!result.ok) {
        setActionOk(false);
        setActionStatus(t("pws.fetchModelsFailed", { error: result.error }));
        setCatalogEpoch((epoch) => epoch + 1);
        onRetryModels?.();
        return;
      }
      setActionOk(true);
      if (result.source === "static") {
        setActionStatus(t("pws.fetchModelsStatic", { count: result.count }));
      } else if (result.source === "passthrough") {
        setActionStatus(t("pws.fetchModelsPassthrough"));
      } else {
        setActionStatus(
          t("pws.fetchModelsOk", { count: result.count, provider: item.name }),
        );
      }
      setCatalogEpoch((epoch) => epoch + 1);
      onRetryModels?.();
    } catch {
      setActionOk(false);
      setActionStatus(t("models.networkError"));
    } finally {
      setFetching(false);
    }
  };

  const addCustomModel = async () => {
    if (readOnly || customModelInvalid || customSaving) return;
    setCustomSaving(true);
    setCustomError("");
    setCustomSuccess("");
    try {
      const response = await fetch(`${apiBase}/api/custom-models`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: item.name,
          modelId: trimmedCustomModelId,
        }),
      });
      if (response.ok) {
        setCustomModelIds((ids) =>
          ids.includes(trimmedCustomModelId)
            ? ids
            : [...ids, trimmedCustomModelId],
        );
        setCustomModelId("");
        setCustomSuccess(t("models.customAdded"));
        onRetryModels?.();
      } else {
        setCustomError(t("models.customSaveFailed"));
      }
    } catch {
      setCustomError(t("models.networkError"));
    } finally {
      setCustomSaving(false);
    }
  };

  const emptyBase =
    availableModels.length === 0 &&
    configuredModels.length === 0 &&
    customModelIds.length === 0 &&
    !item.defaultModel;
  const showingConfiguredFallback =
    availableModels.length === 0 && configuredModels.length > 0;
  const CHIP_RENDER_CAP = 300;
  const capped = models.length > CHIP_RENDER_CAP;
  const visibleModels = capped ? models.slice(0, CHIP_RENDER_CAP) : models;
  // Computed over every match, matching what the bulk buttons submit.
  const allOn = models.length > 0 && models.every(isModelOn);
  const allOff = models.length > 0 && models.every((id) => !isModelOn(id));
  const controlsBusy = Boolean(busyId) || bulkBusy || fetching;
  const providerDisabled = item.disabled === true;
  const canTurnAllOn =
    !controlsBusy && !allOn && models.length > 0 && !providerDisabled;
  const canTurnAllOff =
    !controlsBusy && !allOff && models.length > 0 && !providerDisabled;

  return (
    <div className="pws-section">
      <div className="pws-section-head">
        <h3 className="pws-section-title">{t("pws.tab.models")}</h3>
        <div className="pws-models-head-actions">
          {models.length > 0 && (
            <span className="muted">
              {t("pws.modelsAvailable", { count: models.length })}
            </span>
          )}
          {!readOnly &&
            item.name !== "openai" &&
            item.authMode !== "forward" && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  void fetchModels();
                }}
                disabled={controlsBusy}
              >
                {fetching ? t("pws.fetchingModels") : t("pws.fetchModels")}
              </button>
            )}
        </div>
      </div>
      <ProviderModelsNotices
        actionStatus={actionStatus}
        isActionOk={actionOk}
        hasReauthRequirement={needsReauth}
        isShowingConfiguredFallback={showingConfiguredFallback}
        onOpenAccounts={onOpenAccounts}
      />
      <ProviderModelCustomControls
        providerName={item.name}
        readOnly={readOnly}
        customModelId={customModelId}
        isCustomSaving={customSaving}
        isCustomModelInvalid={customModelInvalid}
        customSuccess={customSuccess}
        customError={customError}
        didCustomModelsLoadFail={customModelsLoadFailed}
        onCustomModelIdChange={setCustomModelId}
        onSubmit={() => void addCustomModel()}
        onRetry={retryCustomModels}
      />
      {!emptyBase && (
        <ProviderModelsToolbar
          query={query}
          bulkActions={
            !readOnly ? (
              <ProviderModelBulkActions
                canTurnAllOn={canTurnAllOn}
                canTurnAllOff={canTurnAllOff}
                onBulkToggle={(enabled) => void bulkToggle(enabled)}
              />
            ) : undefined
          }
          onQueryChange={setQuery}
        />
      )}
      {modelsLoading && emptyBase ? (
        <p className="muted" role="status">
          {t("pws.modelsLoading")}
        </p>
      ) : modelsLoadFailed && emptyBase ? (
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
      ) : emptyBase ? (
        <p className="muted">{t("pws.noModels")}</p>
      ) : models.length === 0 ? (
        <p className="muted" role="status">
          {t("pws.noModelMatch")}
        </p>
      ) : (
        <ProviderModelList
          visibleModels={visibleModels}
          providerName={item.name}
          defaultModel={item.defaultModel}
          readOnly={readOnly}
          isControlBusy={controlsBusy}
          isProviderDisabled={providerDisabled}
          copiedId={copiedId}
          busyId={busyId}
          usageById={usageById}
          isModelOn={isModelOn}
          onToggleModel={(modelId) => void toggleModel(modelId)}
          onCopyModelId={(modelId) => void copyModelId(modelId)}
        />
      )}
      {capped && (
        <p className="muted text-label" style={{ marginTop: 10 }}>
          {t("pws.modelsTruncated", {
            shown: String(CHIP_RENDER_CAP),
            total: String(models.length),
          })}
        </p>
      )}
    </div>
  );
}
