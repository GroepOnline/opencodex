import { useT } from "../../i18n/shared";
import { useRoleGate } from "../../role-context";
import { IconPlus, IconTrash } from "../../icons";
import type { ProviderFallbackTarget } from "./types";
import {
  modelsForPeer,
  type FallbackRow,
  type ProviderPeerOption,
} from "./provider-settings-fallback-helpers";

export function ProviderSettingsFallback({
  allowPrivateNetwork,
  enableLiveModels,
  fallback,
  fallbackPeers,
  isDirty,
  isSaving,
  msg,
  onAllowPrivateNetworkChange,
  onLiveModelsChange,
  onUpdateRow,
  onRemoveRow,
  onAddRow,
  onDiscard,
  onSave,
}: {
  allowPrivateNetwork: boolean;
  enableLiveModels: boolean;
  fallback: FallbackRow[];
  fallbackPeers: ProviderPeerOption[];
  isDirty: boolean;
  isSaving: boolean;
  msg: { ok: boolean; text: string } | null;
  onAllowPrivateNetworkChange: (value: boolean) => void;
  onLiveModelsChange: (value: boolean) => void;
  onUpdateRow: (id: string, patch: Partial<ProviderFallbackTarget>) => void;
  onRemoveRow: (id: string) => void;
  onAddRow: () => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const t = useT();
  const ownerGate = useRoleGate("owner");

  return (
    <>
      <label
        className="pwi-settings-field"
        style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
      >
        <input
          type="checkbox"
          checked={allowPrivateNetwork}
          onChange={(e) => onAllowPrivateNetworkChange(e.target.checked)}
        />
        <span className="pwi-settings-label">
          {t("pws.allowPrivateNetwork")}
        </span>
      </label>
      <label
        className="pwi-settings-field"
        style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}
      >
        <input
          type="checkbox"
          checked={enableLiveModels}
          onChange={(e) => onLiveModelsChange(e.target.checked)}
        />
        <span>
          <span className="pwi-settings-label">{t("pws.liveModels")}</span>
          <span
            className="muted text-label"
            style={{ display: "block", marginTop: 2 }}
          >
            {t("pws.liveModelsDesc")}
          </span>
        </span>
      </label>
      <div className="pwi-settings-field">
        <span className="pwi-settings-label">{t("pws.fallback")}</span>
        <span className="pwi-settings-hint">{t("pws.fallbackDesc")}</span>
        <div className="pwi-fallback-list">
          {fallback.map((row) => {
            const peer = fallbackPeers.find((p) => p.name === row.provider);
            const modelIds = modelsForPeer(peer, row.model);
            return (
              <div key={row.id} className="pwi-fallback-row">
                <select
                  className="input"
                  value={row.provider}
                  aria-label={t("pws.fallback.provider")}
                  onChange={(e) => {
                    const provider = e.target.value;
                    const first =
                      modelsForPeer(
                        fallbackPeers.find((p) => p.name === provider),
                        "",
                      )[0] ?? "";
                    onUpdateRow(row.id, { provider, model: first });
                  }}
                >
                  <option value="">{t("pws.fallback.pickProvider")}</option>
                  {fallbackPeers.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.disabled
                        ? t("pws.fallback.disabled", { name: p.name })
                        : p.name}
                    </option>
                  ))}
                </select>
                {modelIds.length > 0 ? (
                  <select
                    className="input"
                    value={row.model}
                    disabled={!row.provider}
                    aria-label={t("pws.fallback.model")}
                    onChange={(e) =>
                      onUpdateRow(row.id, { model: e.target.value })
                    }
                  >
                    <option value="">{t("pws.fallback.pickModel")}</option>
                    {modelIds.map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="input"
                    value={row.model}
                    disabled={!row.provider}
                    placeholder={t("pws.fallback.modelPlaceholder")}
                    aria-label={t("pws.fallback.model")}
                    onChange={(e) =>
                      onUpdateRow(row.id, { model: e.target.value })
                    }
                  />
                )}
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-label={t("common.remove")}
                  onClick={() => onRemoveRow(row.id)}
                >
                  <IconTrash width={15} height={15} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ alignSelf: "flex-start" }}
            disabled={fallbackPeers.length === 0}
            onClick={onAddRow}
          >
            <IconPlus width={15} height={15} /> {t("pws.fallback.add")}
          </button>
        </div>
      </div>

      {isDirty && (
        <div className="pwi-settings-sticky-bar">
          <span className="muted">{t("pws.settingsUnsavedBar")}</span>
          <div className="pwi-settings-sticky-bar-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onDiscard}
              disabled={isSaving}
            >
              {t("pws.discardSettings")}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={onSave}
              disabled={isSaving || !ownerGate.allowed}
              aria-disabled={!ownerGate.allowed || undefined}
              title={ownerGate.reason ?? undefined}
            >
              {isSaving ? t("pws.saving") : t("pws.saveSettings")}
            </button>
          </div>
        </div>
      )}
      {msg && (
        <div
          className={
            msg.ok
              ? "pwi-settings-msg pwi-settings-msg--ok"
              : "pwi-settings-msg pwi-settings-msg--err"
          }
        >
          {msg.text}
        </div>
      )}
    </>
  );
}
