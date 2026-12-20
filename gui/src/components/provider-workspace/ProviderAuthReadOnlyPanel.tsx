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
import type {
  CodexAccountEntry,
  CodexAccountPoolController,
} from "../../hooks/useCodexAccountPool";
import { Spinner } from "../primitives/spinner";
import type { AccountLoadState, ApiKeyRow, OAuthAccountRow } from "./types";

function isCodexAccountActive(
  entry: CodexAccountEntry,
  activeId: string | null,
): boolean {
  if (entry.paused) return false;
  if (entry.isMain) {
    return !activeId || activeId === "__main__" || activeId === entry.id;
  }
  return activeId === entry.id;
}

export default function ProviderAuthReadOnlyPanel({
  item,
  oauth,
  accounts,
  keys,
  accountLoadState,
  codexController,
}: {
  item: WorkspaceItem;
  oauth?: { loggedIn: boolean; email?: string; error?: string };
  accounts: OAuthAccountRow[];
  keys: ApiKeyRow[];
  accountLoadState: AccountLoadState;
  codexController?: CodexAccountPoolController;
}) {
  const t = useT();
  const surface = providerAuthSurface({
    ...item,
    hasApiKey: item.hasApiKey || keys.length > 0,
  });
  const isCodex = surface === "codex-accounts" && Boolean(codexController);
  const isOauth = surface !== "api-keys";
  const codexAccounts = isCodex ? (codexController?.accounts ?? []) : [];
  const effectiveLoadState: AccountLoadState = isCodex
    ? (codexController?.loadState ?? accountLoadState)
    : accountLoadState;
  const visibleAccountCount = isCodex ? codexAccounts.length : accounts.length;
  const loggedIn = visibleAccountCount > 0 || oauth?.loggedIn === true;
  const isLoadingOauth = effectiveLoadState === "loading" && !loggedIn;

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
        {effectiveLoadState === "loading" &&
          visibleAccountCount === 0 &&
          keys.length === 0 && (
            <div className="pwi-auth-state" role="status">
              <Spinner />
              {t("pws.accountsLoading")}
            </div>
          )}
        {effectiveLoadState === "error" && (
          <div className="pwi-auth-state pwi-auth-state--error" role="alert">
            <span>{t("pws.accountsLoadFailed")}</span>
          </div>
        )}
        {isOauth && (
          <>
            {!isLoadingOauth && (
              <div className="pwi-auth-status-row">
                <span
                  className={`pwi-auth-dot ${loggedIn ? "pwi-auth-dot--ok" : "pwi-auth-dot--off"}`}
                  aria-hidden="true"
                />
                <span className="pwi-auth-status-text">
                  {loggedIn
                    ? visibleAccountCount > 0
                      ? t("pws.loggedInTitle")
                      : (oauth?.email ?? t("pws.loggedInTitle"))
                    : oauth?.error || t("pws.notLoggedInTitle")}
                </span>
              </div>
            )}
            {isCodex ? (
              codexAccounts.length > 0 ? (
                <ul className="pwi-auth-list">
                  {codexAccounts.map((entry) => {
                    const active = isCodexAccountActive(
                      entry,
                      codexController?.activeId ?? null,
                    );
                    const primaryLabel =
                      entry.alias ||
                      entry.email ||
                      (entry.isMain
                        ? t("codexAuth.mainAccount")
                        : displayAccountId(entry.id));
                    const secondaryParts = [
                      entry.alias && entry.email ? entry.email : null,
                      `${t("prov.accountId")}: ${displayAccountId(entry.id)}`,
                    ].filter(Boolean);
                    return (
                      <li
                        key={entry.id}
                        className={`pwi-auth-acct${active ? " pwi-auth-acct--active" : ""}`}
                      >
                        <div
                          className={`pwi-auth-row${active ? " pwi-auth-row--active" : ""}`}
                        >
                          <div className="pwi-auth-row-main">
                            <span
                              className={`pwi-auth-dot ${active ? "pwi-auth-dot--ok" : "pwi-auth-dot--off"}`}
                              aria-hidden="true"
                            />
                            <span className="pwi-auth-row-copy">
                              <span className="pwi-auth-row-label">
                                {primaryLabel}
                              </span>
                              <span className="pwi-auth-row-secondary">
                                {secondaryParts.join(" · ")}
                              </span>
                            </span>
                            {entry.plan && (
                              <span className="badge badge-green">
                                {entry.plan}
                              </span>
                            )}
                            {entry.paused && (
                              <span className="badge badge-muted">
                                {t("codexAuth.paused")}
                              </span>
                            )}
                            {active && (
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
              ) : effectiveLoadState === "ready" ? (
                <p className="pwi-auth-state">{t("pws.noAccounts")}</p>
              ) : null
            ) : accounts.length > 0 ? (
              <ul className="pwi-auth-list">
                {accounts.map((account, index) => {
                  const label = oauthAccountDisplayLabel(
                    accounts,
                    account,
                    t,
                    index,
                  );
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
            ) : effectiveLoadState === "ready" ? (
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
