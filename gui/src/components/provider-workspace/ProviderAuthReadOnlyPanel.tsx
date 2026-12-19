/**
 * ProviderAuthReadOnlyPanel — non-interactive account state for roles that may
 * inspect provider configuration but not mutate credentials or accounts.
 */
import { useT } from "../../i18n/shared";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import {
  oauthAccountDisplayLabel,
  providerAuthSurface,
} from "../../provider-workspace/auth";
import { displayAccountId } from "../../lib/privacy";
import { Spinner } from "../primitives/spinner";
import type { AccountLoadState, ApiKeyRow, OAuthAccountRow } from "./types";

export default function ProviderAuthReadOnlyPanel({
  item,
  oauth,
  accounts,
  keys,
  accountLoadState,
}: {
  item: WorkspaceItem;
  oauth?: { loggedIn: boolean; email?: string; error?: string };
  accounts: OAuthAccountRow[];
  keys: ApiKeyRow[];
  accountLoadState: AccountLoadState;
}) {
  const t = useT();
  const surface = providerAuthSurface({
    ...item,
    hasApiKey: item.hasApiKey || keys.length > 0,
  });
  const isOauth = surface !== "api-keys";
  const loggedIn = accounts.length > 0 || oauth?.loggedIn === true;

  if (!surface) return null;

  return (
    <section
      className="pwi-section pwi-auth-section"
      aria-label={isOauth ? t("pws.availableAccounts") : t("pws.apiKeys")}
    >
      <h3 className="pwi-section-title">
        {isOauth ? t("pws.availableAccounts") : t("pws.apiKeys")}
      </h3>
      <div className="pwi-auth-body">
        {accountLoadState === "loading" &&
          accounts.length === 0 &&
          keys.length === 0 && (
            <div className="pwi-auth-state" role="status">
              <Spinner />
              {t("pws.accountsLoading")}
            </div>
          )}
        {accountLoadState === "error" && (
          <div className="pwi-auth-state pwi-auth-state--error" role="alert">
            <span>{t("pws.accountsLoadFailed")}</span>
          </div>
        )}
        {isOauth && (
          <>
            <div className="pwi-auth-status-row">
              <span
                className={`pwi-auth-dot ${loggedIn ? "pwi-auth-dot--ok" : "pwi-auth-dot--off"}`}
                aria-hidden="true"
              />
              <span className="pwi-auth-status-text">
                {loggedIn
                  ? accounts.length > 0
                    ? t("pws.loggedInTitle")
                    : (oauth?.email ?? t("pws.loggedInTitle"))
                  : oauth?.error || t("pws.notLoggedInTitle")}
              </span>
            </div>
            {accounts.length > 0 ? (
              <ul className="pwi-auth-list">
                {accounts.map((account) => {
                  const label = oauthAccountDisplayLabel(accounts, account, t);
                  return (
                    <li
                      key={account.id}
                      className={`pwi-auth-acct${account.active ? " pwi-auth-acct--active" : ""}`}
                    >
                      <div
                        className={`pwi-auth-row${account.active ? " pwi-auth-row--active" : ""}`}
                      >
                        <div className="pwi-auth-row-main">
                          <span
                            className={`pwi-auth-dot ${account.active ? "pwi-auth-dot--ok" : "pwi-auth-dot--off"}`}
                            aria-hidden="true"
                          />
                          <span className="pwi-auth-row-copy">
                            <span className="pwi-auth-row-label">{label}</span>
                            <span className="pwi-auth-row-secondary">
                              {[
                                account.email,
                                `${t("prov.accountId")}: ${displayAccountId(account.id)}`,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                          </span>
                          {account.active && (
                            <span className="badge badge-primary">
                              {t("prov.accountActive")}
                            </span>
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : accountLoadState === "ready" ? (
              <p className="pwi-auth-state">{t("pws.noAccounts")}</p>
            ) : null}
          </>
        )}
        {!isOauth && keys.length > 0 && (
          <ul className="pwi-auth-list">
            {keys.map((entry) => (
              <li
                key={entry.id}
                className={`pwi-auth-row${entry.active ? " pwi-auth-row--active" : ""}`}
              >
                <div className="pwi-auth-row-main">
                  <span
                    className={`pwi-auth-dot ${entry.active ? "pwi-auth-dot--ok" : "pwi-auth-dot--off"}`}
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
                  </span>
                  {entry.active && (
                    <span className="badge badge-primary">
                      {t("prov.accountActive")}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
