/**
 * ProviderApiKeyList — interactive API-key pool rows for owner-role provider
 * management. Rendering stays non-interactive by omission: read-only surfaces
 * never mount this component.
 */
import { useI18n, useT } from "../../i18n/shared";
import { IconClock, IconTrash } from "../../icons";
import { formatResetFuture } from "../QuotaBars";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import type { ApiKeyRow, ProviderAuthHandlers } from "./types";

export default function ProviderApiKeyList({
  item,
  keys,
  nowMs,
  authHandlers,
}: {
  item: WorkspaceItem;
  keys: ApiKeyRow[];
  nowMs: number;
  authHandlers: ProviderAuthHandlers;
}) {
  const t = useT();
  const { locale } = useI18n();
  if (keys.length === 0) return null;

  return (
    <ul className="pwi-auth-list">
      {keys.map((entry) => {
        const cooling =
          typeof entry.cooldownUntil === "number" &&
          entry.cooldownUntil > nowMs;
        const coolingReset = cooling
          ? formatResetFuture(entry.cooldownUntil!, t, locale)
          : "";
        return (
          <li
            key={entry.id}
            className={`pwi-auth-row${entry.active ? " pwi-auth-row--active" : ""}`}
          >
            <button
              type="button"
              className="pwi-auth-row-main"
              onClick={() => {
                if (!cooling)
                  void authHandlers.onSwitchApiKey(item.name, entry);
              }}
              disabled={entry.active || cooling}
            >
              <span
                className={`pwi-auth-dot ${entry.active ? "pwi-auth-dot--ok" : cooling ? "pwi-auth-dot--warn" : "pwi-auth-dot--off"}`}
                aria-hidden="true"
              />
              <span className="pwi-auth-row-copy">
                <span className="pwi-auth-row-label">
                  {entry.label ?? entry.masked}
                </span>
                {entry.label && (
                  <code className="pwi-auth-row-secondary">
                    {entry.masked} · {t("prov.accountId")}: {entry.id}
                  </code>
                )}
                {cooling && (
                  <span className="pwi-auth-row-secondary faint">
                    {t("pws.keyCoolingUntil", {
                      reset: coolingReset,
                    })}
                  </span>
                )}
              </span>
              {entry.active && (
                <span className="badge badge-primary">
                  {t("prov.accountActive")}
                </span>
              )}
              {cooling && (
                <span className="badge badge-amber">
                  <IconClock size={13} aria-hidden="true" />
                  {t("pws.keyCooling")}
                </span>
              )}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() =>
                void authHandlers.onEditAlias(
                  item.name,
                  "api-key",
                  entry.id,
                  entry.label,
                )
              }
            >
              {t("prov.editAlias")}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm pwi-auth-row-remove"
              aria-label={`${t("common.remove")} — ${entry.label ?? entry.masked}`}
              title={`${t("common.remove")} — ${entry.label ?? entry.masked}`}
              onClick={() => void authHandlers.onRemoveApiKey(item.name, entry)}
            >
              <IconTrash size={13} aria-hidden="true" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
