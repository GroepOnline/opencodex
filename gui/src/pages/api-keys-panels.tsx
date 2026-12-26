import { IconCheck, IconPlus, IconX } from "../icons";
import { useI18n } from "../i18n/shared";
import { useRoleGate } from "../role-context";
import { Timestamp } from "../components/primitives/timestamp";
import {
  externalModelId,
  gatewayInboundProtocols,
  type ExternalModelRow,
} from "../api-access-models";
import {
  type ApiEndpointInfo,
  type ApiKeyEntry,
  type ApiKeyPolicyDraft,
  type ModelTestState,
} from "./api-keys-utils";
import { DataList, DataRow } from "../components/primitives/data-list";
import { LoadErrorState } from "../components/primitives/load-error-state";
import { ApiKeyCreatePolicyFields } from "./api-keys-policy-fields";
import { CopyableExample, EndpointUrl } from "./api-keys-copy-helpers";

export function ApiKeysManagePanel({
  keys,
  status,
  newName,
  newPolicy,
  newKey,
  confirmDelete,
  localeTag,
  showKeyList = true,
  onNewNameChange,
  onNewPolicyChange,
  onCreate,
  onDismissNewKey,
  onCopyKey,
  onConfirmDelete,
  onCancelDelete,
  onDelete,
}: {
  keys: ApiKeyEntry[];
  status: {
    isKeysLoading?: boolean;
    keysLoadFailed: boolean;
    creating: boolean;
    copied: boolean;
  };
  newName: string;
  newPolicy?: ApiKeyPolicyDraft;
  newKey: string | null;
  confirmDelete: string | null;
  localeTag?: string;
  /** When false, only generate / reveal-new-key UI is shown (workspace rail owns the list). */
  showKeyList?: boolean;
  onNewNameChange: (value: string) => void;
  onNewPolicyChange?: (draft: ApiKeyPolicyDraft) => void;
  onCreate: () => void;
  onDismissNewKey: () => void;
  onCopyKey: () => void;
  onConfirmDelete: (id: string) => void;
  onCancelDelete: () => void;
  onDelete: (id: string) => void;
}) {
  const { t } = useI18n();
  const ownerGate = useRoleGate("owner");
  const isKeysLoading = status.isKeysLoading ?? false;
  const hasKeysLoadFailed = status.keysLoadFailed;
  const isCreating = status.creating;
  const isCopied = status.copied;

  return (
    <>
      {newKey && (
        <div className="panel api-panel panel-accent api-newkey-panel">
          <h3 className="panel-title">{t("api.newKeyTitle")}</h3>
          <p className="muted small">{t("api.newKeyNote")}</p>
          <div className="api-form-row">
            <code
              className="api-code"
              style={{ flex: 1, wordBreak: "break-all" }}
            >
              {newKey}
            </code>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={onCopyKey}
            >
              {isCopied ? (
                <>
                  <IconCheck /> {t("api.copied")}
                </>
              ) : (
                t("api.copy")
              )}
            </button>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            style={{ alignSelf: "flex-start" }}
            onClick={onDismissNewKey}
          >
            {t("api.dismiss")}
          </button>
        </div>
      )}

      <div className="panel api-panel api-generate-panel">
        <h3 className="panel-title">{t("api.generateTitle")}</h3>
        <div className="api-form-row">
          <input
            id="api-key-name"
            type="text"
            placeholder={t("api.keyNamePlaceholder")}
            aria-label={t("api.keyNamePlaceholder")}
            value={newName}
            disabled={ownerGate.disabled}
            title={ownerGate.reason}
            onChange={(e) => onNewNameChange(e.target.value)}
            className="input"
          />
          <button
            type="button"
            className="btn btn-primary"
            onClick={onCreate}
            disabled={isCreating || ownerGate.disabled}
            title={ownerGate.reason}
          >
            <IconPlus /> {isCreating ? t("api.generating") : t("api.generate")}
          </button>
        </div>
        {!ownerGate.allowed && ownerGate.reason && (
          <p className="role-gate-hint">{ownerGate.reason}</p>
        )}
        {newPolicy && onNewPolicyChange && (
          <ApiKeyCreatePolicyFields
            policy={newPolicy}
            onChange={onNewPolicyChange}
            disabled={ownerGate.disabled}
          />
        )}
      </div>

      {showKeyList && (
        <div
          className="panel api-panel"
          style={{ marginTop: "1rem" }}
          aria-busy={isKeysLoading}
        >
          <h3 className="panel-title">
            {isKeysLoading
              ? t("api.activeKeysLoading")
              : t("api.activeKeys", { count: keys.length })}
          </h3>
          {isKeysLoading ? (
            <div
              className="api-active-keys-skeleton"
              role="status"
              aria-label={t("common.loading")}
            />
          ) : keys.length > 0 ? (
            <ul className="api-key-cards ocx-reveal-list">
              {keys.map((k) => (
                <li key={k.id} className="api-key-card">
                  <div className="api-key-card__main">
                    <span className="api-key-card__name">{k.name}</span>
                    <code className="api-key-card__prefix">{k.prefix}</code>
                  </div>
                  <span className="api-key-card__meta">
                    <Timestamp
                      value={new Date(k.createdAt)}
                      locale={localeTag ?? "en-US"}
                      options={{ dateStyle: "medium", timeStyle: "short" }}
                    />
                  </span>
                  <span className="api-key-card__actions">
                    {confirmDelete === k.id ? (
                      <span className="api-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={() => onDelete(k.id)}
                        >
                          {t("api.confirm")}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={onCancelDelete}
                        >
                          {t("common.cancel")}
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        aria-label={t("api.deleteAria")}
                        disabled={ownerGate.disabled}
                        title={ownerGate.reason}
                        onClick={() => onConfirmDelete(k.id)}
                      >
                        <IconX />
                      </button>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          ) : hasKeysLoadFailed ? (
            <p className="muted">{t("api.keysLoadFailed")}</p>
          ) : (
            <p className="muted">{t("api.noKeys")}</p>
          )}
        </div>
      )}
    </>
  );
}

export function ApiKeysEndpointsPanel({
  endpoints,
  claudeCodeEnabled,
}: {
  endpoints: ApiEndpointInfo;
  claudeCodeEnabled: boolean;
}) {
  const { t } = useI18n();
  const rows: { label: string; url: string }[] = [
    { label: t("api.baseUrl"), url: endpoints.baseUrl },
    { label: t("api.responsesEndpoint"), url: endpoints.responses },
    { label: t("api.chatCompletionsEndpoint"), url: endpoints.chatCompletions },
    ...(claudeCodeEnabled
      ? [{ label: t("api.messagesEndpoint"), url: endpoints.messages }]
      : []),
    { label: t("api.modelsEndpoint"), url: endpoints.models },
  ];
  return (
    <div className="panel api-panel">
      <h3 className="panel-title">{t("api.endpointsTitle")}</h3>
      <DataList className="api-endpoints api-endpoints-dl">
        {rows.map(({ label, url }) => (
          <DataRow key={label} className="data-row">
            <span className="data-row-label">{label}</span>
            <EndpointUrl url={url} />
          </DataRow>
        ))}
      </DataList>
      <p className="muted small">{t("api.endpointNote")}</p>
      <details className="awi-inline-fold">
        <summary>{t("api.authTitle")}</summary>
        <div className="awi-inline-fold-body">
          <ul className="api-auth-list muted small">
            <li>{t("api.authChatCompletions")}</li>
            <li>{t("api.authResponses")}</li>
            {claudeCodeEnabled && <li>{t("api.authMessages")}</li>}
            <li>{t("api.authLoopback")}</li>
          </ul>
          <p className="muted small">{t("api.authBaseUrlNote")}</p>
        </div>
      </details>
    </div>
  );
}

export function ApiKeysModelsPanel({
  filteredModels,
  modelsLoading,
  modelsLoadFailed,
  modelsLoadError,
  isModelsRetrying = false,
  onRetryModels,
  modelQuery,
  copiedModelId,
  modelTests,
  claudeCodeEnabled,
  onModelQueryChange,
  onCopyModelId,
  onTestModel,
  sourceLabel,
  protocolLabel,
}: {
  filteredModels: ExternalModelRow[];
  modelsLoading: boolean;
  modelsLoadFailed: boolean;
  modelsLoadError?: string | null;
  isModelsRetrying?: boolean;
  onRetryModels?: () => void;
  modelQuery: string;
  copiedModelId: string | null;
  modelTests: Record<string, { state: ModelTestState; detail?: string }>;
  claudeCodeEnabled: boolean;
  onModelQueryChange: (value: string) => void;
  onCopyModelId: (modelId: string) => void;
  onTestModel: (model: ExternalModelRow) => void;
  sourceLabel: (model: ExternalModelRow) => string;
  protocolLabel: (protocol: string) => string;
}) {
  const { t } = useI18n();
  return (
    <div className="panel api-panel api-models-panel">
      <div className="api-panel-head">
        <h3 className="panel-title">{t("api.modelsTitle")}</h3>
        <span className="muted mono text-label">
          {t("api.modelsCount", { count: filteredModels.length })}
        </span>
      </div>
      <p className="muted small">{t("api.modelsSubtitle")}</p>
      <input
        type="search"
        className="input"
        value={modelQuery}
        onChange={(event) => onModelQueryChange(event.target.value)}
        placeholder={t("api.modelsSearch")}
        aria-label={t("api.modelsSearch")}
      />
      {modelsLoadFailed && (
        <LoadErrorState
          variant="inline"
          title={t("api.modelsLoadFailed")}
          detail={modelsLoadError}
          isRetrying={isModelsRetrying}
          onRetry={onRetryModels}
        />
      )}
      {modelsLoading && !modelsLoadFailed ? (
        <p className="muted small" style={{ marginTop: "0.75rem" }}>
          {t("api.modelsLoading")}
        </p>
      ) : filteredModels.length === 0 ? (
        !modelsLoadFailed && (
          <p className="muted small" style={{ marginTop: "0.75rem" }}>
            {t("api.modelsEmpty")}
          </p>
        )
      ) : (
        <div className="api-models-scroll">
          <table className="tbl">
            <thead>
              <tr>
                <th>{t("api.colModel")}</th>
                <th>{t("api.colSource")}</th>
                <th>{t("api.colProtocols")}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {filteredModels.map((model) => {
                const modelId = externalModelId(model);
                const testState = modelTests[modelId]?.state ?? "idle";
                return (
                  <tr key={modelId}>
                    <td>
                      <div className="api-model-cell">
                        <code>{modelId}</code>
                        {model.displayName !== model.id && (
                          <span className="muted small">
                            {model.displayName}
                          </span>
                        )}
                      </div>
                    </td>
                    <td>{sourceLabel(model)}</td>
                    <td>
                      {gatewayInboundProtocols(claudeCodeEnabled)
                        .map(protocolLabel)
                        .join(", ")}
                    </td>
                    <td>
                      <div className="api-model-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => {
                            onCopyModelId(modelId);
                          }}
                        >
                          {copiedModelId === modelId
                            ? t("api.modelCopied")
                            : t("api.copyModelId")}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          disabled={testState === "testing"}
                          onClick={() => {
                            onTestModel(model);
                          }}
                        >
                          {testState === "testing"
                            ? t("api.testingModel")
                            : t("api.testModel")}
                        </button>
                      </div>
                      {testState === "ok" && (
                        <p className="muted small api-test-note api-test-note--ok">
                          {t("api.testSucceeded")}
                        </p>
                      )}
                      {testState === "error" && (
                        <p className="muted small api-test-note api-test-note--error">
                          {modelTests[modelId]?.detail ?? t("api.testFailed")}
                        </p>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function ApiKeysUsagePanel({
  endpoints,
  isClaudeCodeEnabled,
}: {
  endpoints: ApiEndpointInfo;
  isClaudeCodeEnabled: boolean;
}) {
  const { t } = useI18n();
  const claudeCodeEnabled = isClaudeCodeEnabled;
  const sampleInput = JSON.stringify(t("api.usageSampleInput"));

  const chatExample = `curl ${endpoints.chatCompletions} \\
  -H "x-opencodex-api-key: ocx_YOUR_KEY_HERE" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "gpt-5.4",
    "messages": [{"role": "user", "content": ${sampleInput}}]
  }'`;

  const responsesExample = `curl ${endpoints.responses} \\
  -H "x-opencodex-api-key: ocx_YOUR_KEY_HERE" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "gpt-5.4",
    "input": ${sampleInput}
  }'`;

  const messagesExample = `curl ${endpoints.messages} \\
  -H "x-opencodex-api-key: ocx_YOUR_KEY_HERE" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "claude-sonnet-4-6",
    "max_tokens": 64,
    "messages": [{"role": "user", "content": ${sampleInput}}]
  }'`;

  return (
    <details className="awi-usage-fold">
      <summary>{t("api.workspace.usageExamples")}</summary>
      <div className="awi-usage-fold-body">
        <div className="awi-usage-example">
          <h4 className="awi-usage-example-title">{t("api.usageChatTitle")}</h4>
          <CopyableExample text={chatExample} />
        </div>

        <div className="awi-usage-example">
          <h4 className="awi-usage-example-title">
            {t("api.usageResponsesTitle")}
          </h4>
          <CopyableExample text={responsesExample} />
        </div>

        {claudeCodeEnabled && (
          <div className="awi-usage-example">
            <h4 className="awi-usage-example-title">
              {t("api.usageMessagesTitle")}
            </h4>
            <CopyableExample text={messagesExample} />
          </div>
        )}
      </div>
    </details>
  );
}
