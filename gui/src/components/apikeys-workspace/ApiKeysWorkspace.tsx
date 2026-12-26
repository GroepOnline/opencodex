/**
 * ApiKeysWorkspace — rail + main for the API tab. Overview hosts the existing
 * endpoint/auth/generate/models/usage panels; selecting a key opens detail.
 */
import { useEffect, useState } from "react";
import { IconChevron, IconTrash } from "../../icons";
import { useT } from "../../i18n/shared";
import { useRoleGate } from "../../role-context";
import type { ExternalModelRow } from "../../api-access-models";
import {
  formatCreatedDate,
  formatUsd,
  isKeyExpired,
  type ApiEndpointInfo,
  type ApiKeyEntry,
  type ApiKeyPolicyDraft,
  type ApiKeyPolicyPayload,
  type ModelTestState,
} from "../../pages/api-keys-utils";
import { KeyPolicyEditor } from "./KeyPolicyEditor";
import {
  ApiKeysEndpointsPanel,
  ApiKeysManagePanel,
  ApiKeysModelsPanel,
  ApiKeysUsagePanel,
} from "../../pages/api-keys-panels";

export interface ApiKeysWorkspaceProps {
  keys: ApiKeyEntry[];
  isKeysLoading: boolean;
  keysLoadFailed: boolean;
  keysLoadError?: string | null;
  isKeysRetrying?: boolean;
  onRetryKeys?: () => void;
  endpoints: ApiEndpointInfo;
  claudeCodeEnabled: boolean;
  localeTag?: string;
  newName: string;
  newPolicy?: ApiKeyPolicyDraft;
  creating: boolean;
  newKey: string | null;
  copied: boolean;
  filteredModels: ExternalModelRow[];
  modelsLoading: boolean;
  modelsLoadFailed: boolean;
  modelsLoadError?: string | null;
  isModelsRetrying?: boolean;
  onRetryModels?: () => void;
  modelQuery: string;
  copiedModelId: string | null;
  modelTests: Record<string, { state: ModelTestState; detail?: string }>;
  onNewNameChange: (value: string) => void;
  onNewPolicyChange?: (draft: ApiKeyPolicyDraft) => void;
  onCreate: () => void;
  onUpdate?: (
    id: string,
    payload: ApiKeyPolicyPayload,
  ) => Promise<{ ok: boolean; error?: string }>;
  onDismissNewKey: () => void;
  onCopyKey: () => void;
  onDelete: (id: string) => void;
  onModelQueryChange: (value: string) => void;
  onCopyModelId: (modelId: string) => void;
  onTestModel: (model: ExternalModelRow) => void;
  sourceLabel: (model: ExternalModelRow) => string;
  protocolLabel: (protocol: string) => string;
}

export default function ApiKeysWorkspace({
  keys,
  isKeysLoading,
  keysLoadFailed,
  keysLoadError,
  isKeysRetrying = false,
  onRetryKeys,
  endpoints,
  claudeCodeEnabled,
  localeTag,
  newName,
  newPolicy,
  creating,
  newKey,
  copied,
  filteredModels,
  modelsLoading,
  modelsLoadFailed,
  modelsLoadError,
  isModelsRetrying = false,
  onRetryModels,
  modelQuery,
  copiedModelId,
  modelTests,
  onNewNameChange,
  onNewPolicyChange,
  onCreate,
  onUpdate,
  onDismissNewKey,
  onCopyKey,
  onDelete,
  onModelQueryChange,
  onCopyModelId,
  onTestModel,
  sourceLabel,
  protocolLabel,
}: ApiKeysWorkspaceProps) {
  const t = useT();
  const ownerGate = useRoleGate("owner");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** Armed after a short delay so a double-click / retained focus cannot confirm immediately. */
  const [confirmArmed, setConfirmArmed] = useState(false);

  const selected = selectedId
    ? (keys.find((k) => k.id === selectedId) ?? null)
    : null;
  const activeSelectedId = selected ? selected.id : null;

  const clearDeleteConfirm = () => {
    setConfirmDelete(false);
    setConfirmArmed(false);
  };

  const showOverview = () => {
    setSelectedId(null);
    clearDeleteConfirm();
  };

  useEffect(() => {
    // Every path that closes confirmation goes through clearDeleteConfirm(), which
    // already resets confirmArmed, so resetting again here was a redundant cascade.
    if (!confirmDelete) return;
    const timer = window.setTimeout(() => setConfirmArmed(true), 300);
    return () => window.clearTimeout(timer);
  }, [confirmDelete]);

  const handleRequestDelete = () => {
    if (!selected) return;
    setConfirmDelete(true);
  };

  const handleConfirmDelete = () => {
    if (!selected || !confirmArmed) return;
    onDelete(selected.id);
    clearDeleteConfirm();
    setSelectedId(null);
  };

  return (
    <div className="apikeys-workspace-shell">
      <div className="apikeys-workspace-root">
        <aside className="apikeys-workspace-rail" aria-label={t("api.title")}>
          <div className="apikeys-workspace-rail-header">
            <span className="apikeys-workspace-rail-title">
              {isKeysLoading
                ? t("api.activeKeysLoading")
                : t("api.activeKeys", { count: keys.length })}
            </span>
          </div>
          <div className="apikeys-workspace-rail-list ocx-reveal-list">
            <button
              type="button"
              className={`apikeys-workspace-rail-row${activeSelectedId === null ? " apikeys-workspace-rail-row--selected" : ""}`}
              onClick={showOverview}
              aria-current={activeSelectedId === null ? "page" : undefined}
            >
              <span className="apikeys-workspace-rail-name">
                {t("api.workspace.overview")}
              </span>
            </button>
            {isKeysLoading ? (
              <span className="apikeys-workspace-rail-empty">
                {t("common.loading")}
              </span>
            ) : keys.length === 0 ? (
              keysLoadFailed ? (
                <div className="apikeys-workspace-rail-empty" role="alert">
                  <span>{t("api.keysLoadFailed")}</span>
                  {keysLoadError &&
                    keysLoadError !== t("api.keysLoadFailed") && (
                      <span className="apikeys-workspace-rail-meta">
                        {keysLoadError}
                      </span>
                    )}
                  {onRetryKeys && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={isKeysRetrying}
                      onClick={onRetryKeys}
                    >
                      {t("common.retry")}
                    </button>
                  )}
                </div>
              ) : (
                <span className="apikeys-workspace-rail-empty">
                  {t("api.workspace.noKeysHint")}
                </span>
              )
            ) : (
              keys.map((k) => (
                <button
                  key={k.id}
                  type="button"
                  className={`apikeys-workspace-rail-row${selectedId === k.id ? " apikeys-workspace-rail-row--selected" : ""}`}
                  onClick={() => {
                    setSelectedId(k.id);
                    clearDeleteConfirm();
                  }}
                  aria-current={selectedId === k.id ? "page" : undefined}
                >
                  <span className="apikeys-workspace-rail-name">{k.name}</span>
                  <span className="apikeys-workspace-rail-meta">
                    {k.prefix} · {formatCreatedDate(k.createdAt, localeTag)}
                  </span>
                </button>
              ))
            )}
          </div>
        </aside>

        {/* prettier-ignore */}
        <section className="apikeys-workspace-main" aria-label={t("api.workspace.details")}>
          {selected ? (
            <div className="awi-detail">
              <div className="awi-detail-toolbar">
                <button
                  type="button"
                  className="awi-back"
                  onClick={showOverview}
                >
                  <IconChevron
                    className="awi-back-chevron"
                    aria-hidden="true"
                  />
                  {t("modal.back")}
                </button>
              </div>
              <div className="awi-detail-body">
                <div className="awi-detail-head">
                  <h2 className="awi-detail-title">{selected.name}</h2>
                  <span className="awi-detail-actions">
                    {confirmDelete ? (
                      <>
                        <button
                          key="confirm-delete"
                          type="button"
                          className="btn btn-danger btn-sm awi-confirm-delete"
                          onClick={handleConfirmDelete}
                          disabled={!confirmArmed}
                        >
                          <IconTrash /> {t("api.confirm")}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={clearDeleteConfirm}
                        >
                          {t("common.cancel")}
                        </button>
                      </>
                    ) : (
                      <button
                        key="request-delete"
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={ownerGate.disabled}
                        title={ownerGate.reason}
                        onClick={handleRequestDelete}
                        aria-label={t("api.deleteAria")}
                      >
                        <IconTrash /> {t("api.workspace.deleteKey")}
                      </button>
                    )}
                  </span>
                </div>
                {!ownerGate.allowed && ownerGate.reason && (
                  <p className="role-gate-hint">{ownerGate.reason}</p>
                )}
                {confirmDelete && (
                  <p className="muted awi-delete-hint">
                    {t("api.workspace.deleteConfirm")}
                  </p>
                )}
                <div className="awi-section">
                  <h3 className="awi-section-title">
                    {t("api.workspace.keyDetails")}
                  </h3>
                  <dl className="awi-kv">
                    <div className="awi-kv-row">
                      <dt>{t("api.colName")}</dt>
                      <dd>{selected.name}</dd>
                    </div>
                    <div className="awi-kv-row">
                      <dt>{t("api.workspace.keyPrefix")}</dt>
                      <dd>
                        <code>{selected.prefix}</code>
                      </dd>
                    </div>
                    <div className="awi-kv-row">
                      <dt>{t("api.colCreated")}</dt>
                      <dd>
                        {formatCreatedDate(selected.createdAt, localeTag)}
                      </dd>
                    </div>
                    <div className="awi-kv-row">
                      <dt>{t("api.policy.spend")}</dt>
                      <dd>
                        <span>
                          {formatUsd(selected.spentUsd)}
                          {selected.budgetUsd !== undefined
                            ? ` / ${formatUsd(selected.budgetUsd)}`
                            : ` (${t("api.policy.unlimited")})`}
                        </span>
                        {selected.budgetUsd !== undefined &&
                          selected.budgetUsd > 0 && (
                            <div className="awi-spend-bar" aria-hidden="true">
                              <div
                                className="awi-spend-bar-fill"
                                style={{
                                  width: `${Math.min(100, Math.round(((selected.spentUsd ?? 0) / selected.budgetUsd) * 100))}%`,
                                }}
                              />
                            </div>
                          )}
                      </dd>
                    </div>
                    <div className="awi-kv-row">
                      <dt>{t("api.policy.allowedModels")}</dt>
                      <dd>
                        {selected.allowedModels &&
                        selected.allowedModels.length > 0
                          ? selected.allowedModels.join(", ")
                          : t("api.policy.unrestricted")}
                      </dd>
                    </div>
                    <div className="awi-kv-row">
                      <dt>{t("api.policy.rpmLimit")}</dt>
                      <dd>
                        {selected.rpmLimit !== undefined
                          ? t("api.policy.rpmValue", { rpm: selected.rpmLimit })
                          : t("api.policy.defaultRpm")}
                      </dd>
                    </div>
                    <div className="awi-kv-row">
                      <dt>{t("api.policy.expiresAt")}</dt>
                      <dd>
                        {selected.expiresAt ? (
                          <>
                            <code>{selected.expiresAt}</code>
                            {isKeyExpired(selected) && (
                              <span className="awi-badge-expired">
                                {t("api.policy.expired")}
                              </span>
                            )}
                          </>
                        ) : (
                          t("api.policy.neverExpires")
                        )}
                      </dd>
                    </div>
                  </dl>
                </div>
                {onUpdate && (
                  <KeyPolicyEditor
                    key={selected.id}
                    entry={selected}
                    onUpdate={onUpdate}
                  />
                )}
              </div>
            </div>
          ) : (
            <div className="awi-overview">
              <div className="awi-overview-left">
                <ApiKeysManagePanel
                  keys={keys}
                  status={{
                    isKeysLoading,
                    keysLoadFailed,
                    creating,
                    copied,
                  }}
                  newName={newName}
                  newPolicy={newPolicy}
                  newKey={newKey}
                  confirmDelete={null}
                  localeTag={localeTag}
                  showKeyList={false}
                  onNewNameChange={onNewNameChange}
                  onNewPolicyChange={onNewPolicyChange}
                  onCreate={onCreate}
                  onDismissNewKey={onDismissNewKey}
                  onCopyKey={onCopyKey}
                  onConfirmDelete={() => {}}
                  onCancelDelete={() => {}}
                  onDelete={() => {}}
                />
                <ApiKeysEndpointsPanel
                  endpoints={endpoints}
                  claudeCodeEnabled={claudeCodeEnabled}
                />
                <ApiKeysUsagePanel
                  endpoints={endpoints}
                  isClaudeCodeEnabled={claudeCodeEnabled}
                />
              </div>
              <div className="awi-overview-right">
                <ApiKeysModelsPanel
                  filteredModels={filteredModels}
                  modelsLoading={modelsLoading}
                  modelsLoadFailed={modelsLoadFailed}
                  modelsLoadError={modelsLoadError}
                  isModelsRetrying={isModelsRetrying}
                  onRetryModels={onRetryModels}
                  modelQuery={modelQuery}
                  copiedModelId={copiedModelId}
                  modelTests={modelTests}
                  claudeCodeEnabled={claudeCodeEnabled}
                  onModelQueryChange={onModelQueryChange}
                  onCopyModelId={onCopyModelId}
                  onTestModel={onTestModel}
                  sourceLabel={sourceLabel}
                  protocolLabel={protocolLabel}
                />
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
