import { useT, useI18n } from "../../i18n/shared";
import { useRoleGate } from "../../role-context";
import { IconClock, IconTrash } from "../../icons";
import { formatResetFuture } from "../QuotaBars";
import type { ApiKeyRow, ProviderAuthHandlers } from "./types";

export function ProviderApiKeySection({
  providerName,
  keys,
  nowMs,
  isAddingKey,
  newKey,
  isKeyBusy,
  authHandlers,
  onSetAddingKey,
  onSetNewKey,
  onSubmitKey,
}: {
  providerName: string;
  keys: ApiKeyRow[];
  nowMs: number;
  isAddingKey: boolean;
  newKey: string;
  isKeyBusy: boolean;
  authHandlers: ProviderAuthHandlers;
  onSetAddingKey: (adding: boolean) => void;
  onSetNewKey: (key: string) => void;
  onSubmitKey: () => void;
}) {
  const t = useT();
  const { locale } = useI18n();
  const ownerGate = useRoleGate("owner");

  return (
    <>
      {keys.length > 0 && (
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
                      void authHandlers.onSwitchApiKey(providerName, entry);
                  }}
                  disabled={entry.active || cooling || ownerGate.disabled}
                  title={ownerGate.reason}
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
                  disabled={!ownerGate.allowed}
                  aria-disabled={!ownerGate.allowed || undefined}
                  title={ownerGate.reason ?? undefined}
                  onClick={() =>
                    void authHandlers.onEditAlias(
                      providerName,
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
                  title={
                    ownerGate.reason ??
                    `${t("common.remove")} — ${entry.label ?? entry.masked}`
                  }
                  disabled={!ownerGate.allowed}
                  aria-disabled={!ownerGate.allowed || undefined}
                  onClick={() =>
                    void authHandlers.onRemoveApiKey(providerName, entry)
                  }
                >
                  <IconTrash size={13} aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {isAddingKey ? (
        <div className="pwi-auth-add-key">
          <input
            className="input"
            type="password"
            value={newKey}
            onChange={(e) => onSetNewKey(e.target.value)}
            placeholder={t("modal.apiKeyPlaceholder")}
            autoComplete="off"
            disabled={isKeyBusy}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={onSubmitKey}
            disabled={isKeyBusy || !newKey.trim()}
          >
            {isKeyBusy ? t("pws.saving") : t("pws.addKey")}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              onSetAddingKey(false);
              onSetNewKey("");
            }}
          >
            {t("common.cancel")}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="btn btn-ghost btn-sm pwi-auth-add"
          disabled={ownerGate.disabled}
          title={ownerGate.reason}
          onClick={() => onSetAddingKey(true)}
        >
          {t("pws.addKey")}
        </button>
      )}
      <p className="card-sub pwi-auth-hint">{t("pws.keyPoolHint")}</p>
    </>
  );
}
