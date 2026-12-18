/**
 * Fallback-chain editor for ProviderSettings. Kept separate so the settings
 * form stays below the source-quality line ratchet while the editor remains a
 * single focused unit.
 */
import type { Dispatch, SetStateAction } from "react";
import { useT } from "../../i18n/shared";
import { IconPlus, IconTrash } from "../../icons";
import type { ProviderFallbackTarget } from "./types";
import {
  withRowIds,
  type FallbackRow,
} from "./provider-settings-fallback-utils";
import type { ProviderPeerOption } from "./ProviderSettings";

function modelsForPeer(
  peer: ProviderPeerOption | undefined,
  currentModel: string,
): string[] {
  const set = new Set<string>();
  for (const id of peer?.models ?? []) {
    if (id.trim()) set.add(id.trim());
  }
  if (peer?.defaultModel?.trim()) set.add(peer.defaultModel.trim());
  if (currentModel.trim()) set.add(currentModel.trim());
  return [...set].sort((a, b) => a.localeCompare(b));
}

export default function ProviderSettingsFallback({
  rows,
  peers,
  setRows,
}: {
  rows: FallbackRow[];
  peers: ProviderPeerOption[];
  setRows: Dispatch<SetStateAction<FallbackRow[]>>;
}) {
  const t = useT();
  const updateRow = (id: string, patch: Partial<ProviderFallbackTarget>) => {
    setRows((current) =>
      current.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    );
  };

  return (
    <div className="pwi-settings-field">
      <span className="pwi-settings-label">{t("pws.fallback")}</span>
      <span className="pwi-settings-hint">{t("pws.fallbackDesc")}</span>
      <div className="pwi-fallback-list">
        {rows.map((row) => {
          const peer = peers.find((p) => p.name === row.provider);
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
                      peers.find((p) => p.name === provider),
                      "",
                    )[0] ?? "";
                  updateRow(row.id, { provider, model: first });
                }}
              >
                <option value="">{t("pws.fallback.pickProvider")}</option>
                {peers.map((p) => (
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
                  onChange={(e) => updateRow(row.id, { model: e.target.value })}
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
                  onChange={(e) => updateRow(row.id, { model: e.target.value })}
                />
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label={t("common.remove")}
                onClick={() =>
                  setRows((current) => current.filter((r) => r.id !== row.id))
                }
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
          disabled={peers.length === 0}
          onClick={() =>
            setRows((current) => [
              ...current,
              ...withRowIds([{ provider: "", model: "" }]),
            ])
          }
        >
          <IconPlus width={15} height={15} /> {t("pws.fallback.add")}
        </button>
      </div>
    </div>
  );
}
