/**
 * ProviderAuthPanel — OAuth accounts, API-key pool, and forward-auth
 * embedding for the workspace Settings tab (WP091). Consumes WP040+WP060
 * handlers via props-down; no internal auth machinery.
 */
import { useEffect, useRef, useState } from "react";
import { useT, useI18n } from "../../i18n/shared";
import { IconClock, IconLock, IconTrash } from "../../icons";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import {
  oauthAccountDisplayLabel,
  providerAuthSurface,
} from "../../provider-workspace/auth";
import { displayAccountId } from "../../lib/privacy";
import {
  doctorCopyButtonLabel,
  formatOAuthHealthLabel,
  formatOAuthHealthSummary,
  oauthHealthBadgeClass,
  oauthHealthIsCooldown,
  oauthHealthIsDisabled,
  oauthHealthShowsDoctor,
  oauthHealthShowsReauth,
} from "../../oauth-health-display";
import CodexAccountPool from "../CodexAccountPool";
import OAuthAccountPoolSettings, {
  type OAuthPoolProvider,
} from "./OAuthAccountPoolSettings";
import { Spinner } from "../primitives/spinner";
import { OAuthLoginSessionPanel } from "../OAuthLoginSessionPanel";
import QuotaBars, { formatResetFuture } from "../QuotaBars";
import { useCopyFeedback } from "../use-copy-feedback";
import type { ManualCodeFeedback } from "../../hooks/useOAuthLoginSession";
import type { CodexAccountPoolController } from "../../hooks/useCodexAccountPool";
import type {
  AccountLoadState,
  OAuthAccountRow,
  ApiKeyRow,
  LoginHint,
  ProviderAuthHandlers,
} from "./types";

const DOCTOR_CMD = "ocx doctor";
const QUOTA_ENRICH_RESERVE_MS = 4_000;
const EMPTY_OAUTH_ACCOUNTS: OAuthAccountRow[] = [];
const EMPTY_API_KEYS: ApiKeyRow[] = [];
const OAUTH_POOL_PROVIDERS = new Set<string>([
  "anthropic",
  "cursor",
  "google-antigravity",
]);

function isOAuthPoolProvider(name: string): name is OAuthPoolProvider {
  return OAUTH_POOL_PROVIDERS.has(name);
}

export default function ProviderAuthPanel({
  item,
  apiBase,
  oauth,
  accounts = EMPTY_OAUTH_ACCOUNTS,
  keys = EMPTY_API_KEYS,
  accountLoadState = "ready",
  switchingAccountId = null,
  busy = false,
  loginHint,
  authHandlers,
  onCodexActiveNeedsReauthChange,
  codexController,
}: {
  item: WorkspaceItem;
  apiBase: string;
  oauth?: { loggedIn: boolean; email?: string; error?: string };
  accounts?: OAuthAccountRow[];
  keys?: ApiKeyRow[];
  accountLoadState?: AccountLoadState;
  switchingAccountId?: string | null;
  busy?: boolean;
  loginHint?: LoginHint | null;
  authHandlers?: ProviderAuthHandlers;
  onCodexActiveNeedsReauthChange?: (needs: boolean) => void;
  /** Shared Codex account state owned by Providers (WP3). */
  codexController?: CodexAccountPoolController;
}) {
  const t = useT();
  const { locale } = useI18n();
  const [addingKey, setAddingKey] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [importingCursorKey, setImportingCursorKey] = useState(false);
  const [cursorApiKey, setCursorApiKey] = useState("");
  const [cursorKeyBusy, setCursorKeyBusy] = useState(false);
  const [cursorKeyError, setCursorKeyError] = useState<string | null>(null);
  const [clearingCooldownId, setClearingCooldownId] = useState<string | null>(
    null,
  );
  const [cooldownError, setCooldownError] = useState<string | null>(null);
  const [reserveQuotaSlots, setReserveQuotaSlots] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  type LocalManualState = {
    provider: string;
    code: string;
    busy: boolean;
    feedback: ManualCodeFeedback | null;
  };
  const [localManual, setLocalManual] = useState<LocalManualState | null>(null);
  const mountedRef = useRef(true);
  const doctorCopy = useCopyFeedback<string>();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const manualBoundary = `${item.name}\0${busy ? "busy" : "idle"}`;
  const [previousManualBoundary, setPreviousManualBoundary] =
    useState(manualBoundary);
  if (previousManualBoundary !== manualBoundary) {
    setPreviousManualBoundary(manualBoundary);
    setLocalManual(null);
  }

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  // Soft &quota=1 enrichment lands after the local account list. Reserve stacked
  // bar height briefly so bars don't shove rows when WHAM returns.
  //
  // Deliberately a timed state machine, not a derived value: the reservation must EXPIRE
  // after QUOTA_ENRICH_RESERVE_MS so a stalled enrichment cannot leave skeleton rows up
  // forever. A plain `accounts.some(...)` boolean would drop that bound, so the rule is
  // suppressed here rather than refactored away.
  useEffect(() => {
    if (accounts.length === 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setReserveQuotaSlots(false);
      return;
    }
    const needsFill = accounts.some(
      (a) => a.quota == null && !a.quotaUnavailable,
    );
    if (!needsFill) {
      setReserveQuotaSlots(false);
      return;
    }
    setReserveQuotaSlots(true);
    const timer = window.setTimeout(
      () => setReserveQuotaSlots(false),
      QUOTA_ENRICH_RESERVE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [accounts]);

  const surface = providerAuthSurface({
    ...item,
    hasApiKey: item.hasApiKey || keys.length > 0,
  });
  const isOauth = surface === "oauth-accounts";
  const isKeyAuth = surface === "api-keys";

  if (surface === "codex-accounts") {
    return (
      <section
        className="pwi-section pwi-auth-section"
        aria-label={t("pws.availableAccounts")}
      >
        <h3 className="pwi-section-title">{t("pws.availableAccounts")}</h3>
        <div className="pwi-auth-body">
          <CodexAccountPool
            apiBase={apiBase}
            embedded
            controller={codexController}
            onActiveNeedsReauthChange={onCodexActiveNeedsReauthChange}
          />
        </div>
      </section>
    );
  }

  if (!surface || !authHandlers) return null;

  const hintForThis = loginHint?.provider === item.name ? loginHint : null;
  const loggedIn = accounts.length > 0 || oauth?.loggedIn === true;
  const activeReauthAccount = accounts.find((a) => a.active && a.needsReauth);
  const activeNeedsReauth = Boolean(activeReauthAccount);

  const localForItem =
    busy && localManual?.provider === item.name ? localManual : null;
  const localManualCode = localForItem?.code ?? "";
  const localManualCodeBusy = localForItem?.busy ?? false;
  const localManualCodeFeedback = localForItem?.feedback ?? null;

  const hasControlledManualCode = Boolean(
    authHandlers.onManualCodeChange && authHandlers.onSubmitManualCode,
  );
  const effectiveManualCode = hasControlledManualCode
    ? (authHandlers.manualCode ?? "")
    : localManualCode;
  const effectiveManualCodeBusy = hasControlledManualCode
    ? Boolean(authHandlers.manualCodeBusy)
    : localManualCodeBusy;
  const effectiveManualCodeFeedback = hasControlledManualCode
    ? (authHandlers.manualCodeFeedback ?? null)
    : localManualCodeFeedback;

  const handleLocalManualCodeSubmit = async () => {
    const provider = item.name;
    const input = localManualCode.trim();
    if (!input || localManualCodeBusy) return;
    const submission: LocalManualState = {
      provider,
      code: localManualCode,
      busy: true,
      feedback: null,
    };
    const isStale = () => !mountedRef.current;
    const replaceSubmission = (next: LocalManualState) => {
      setLocalManual((current) => (current === submission ? next : current));
    };
    setLocalManual(submission);
    try {
      const res = await fetch(`${apiBase}/api/oauth/login/code`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider,
          input,
          ...(hintForThis?.flowId ? { flowId: hintForThis.flowId } : {}),
        }),
      });
      if (isStale()) return;
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        if (isStale()) return;
        replaceSubmission({
          provider,
          code: localManualCode,
          busy: false,
          feedback: {
            ok: false,
            msg: t("prov.pasteFail", { error: data.error || res.statusText }),
          },
        });
        return;
      }
      replaceSubmission({
        provider,
        code: "",
        busy: false,
        feedback: { ok: true, msg: t("prov.pasteOk") },
      });
    } catch {
      if (isStale()) return;
      replaceSubmission({
        provider,
        code: localManualCode,
        busy: false,
        feedback: { ok: false, msg: t("modal.networkError") },
      });
    }
  };

  const submitKey = async () => {
    const key = newKey.trim();
    if (!key) return;
    setKeyBusy(true);
    try {
      const ok = await authHandlers.onAddApiKey(item.name, key);
      if (ok) {
        setNewKey("");
        setAddingKey(false);
      }
    } finally {
      setKeyBusy(false);
    }
  };

  const submitCursorApiKey = async () => {
    const key = cursorApiKey.trim();
    if (!key) return;
    setCursorKeyBusy(true);
    setCursorKeyError(null);
    try {
      const res = await fetch(`${apiBase}/api/oauth/accounts/import-key`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "cursor", apiKey: key }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: unknown;
        } | null;
        const invalid =
          typeof body?.error === "string" && body.error.includes("JWT");
        setCursorKeyError(
          t(
            invalid
              ? "oauthPool.importKeyInvalid"
              : "oauthPool.importKeyFailed",
          ),
        );
        return;
      }
      setCursorApiKey("");
      setImportingCursorKey(false);
      await authHandlers.onRetryAccounts?.(item.name);
    } catch {
      setCursorKeyError(t("oauthPool.importKeyFailed"));
    } finally {
      setCursorKeyBusy(false);
    }
  };

  const clearAccountCooldown = async (accountId: string) => {
    setClearingCooldownId(accountId);
    setCooldownError(null);
    try {
      const res = await fetch(`${apiBase}/api/oauth/accounts/clear-cooldown`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: item.name, accountId }),
      });
      if (!res.ok) {
        setCooldownError(t("oauthPool.clearCooldownFailed"));
        return;
      }
      await authHandlers.onRetryAccounts?.(item.name);
    } catch {
      setCooldownError(t("oauthPool.clearCooldownFailed"));
    } finally {
      setClearingCooldownId(null);
    }
  };

  return (
    <section
      className="pwi-section pwi-auth-section"
      aria-label={isOauth ? t("pws.availableAccounts") : t("pws.apiKeys")}
    >
      <h3 className="pwi-section-title">
        {isOauth ? t("pws.availableAccounts") : t("pws.apiKeys")}
      </h3>
      <div className="pwi-auth-body">
        {isOauth && (
          <>
            {isOAuthPoolProvider(item.name) && (
              <OAuthAccountPoolSettings
                provider={item.name}
                apiBase={apiBase}
                accountCount={accounts.length}
              />
            )}
            <div className="pwi-auth-status-row">
              <span
                className={`pwi-auth-dot ${activeNeedsReauth ? "pwi-auth-dot--warn" : loggedIn ? "pwi-auth-dot--ok" : "pwi-auth-dot--off"}`}
                aria-hidden="true"
              />
              <span className="pwi-auth-status-text">
                {loggedIn
                  ? accounts.length > 0
                    ? t("pws.loggedInTitle")
                    : (oauth?.email ?? t("pws.loggedInTitle"))
                  : oauth?.error || t("pws.notLoggedInTitle")}
              </span>
              <span className="pwi-auth-actions">
                {activeReauthAccount && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy}
                    onClick={() =>
                      void authHandlers.onReauth(
                        item.name,
                        activeReauthAccount.id,
                      )
                    }
                  >
                    {t("pws.reauthenticate")}
                  </button>
                )}
                {loggedIn ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void authHandlers.onLogout(item.name)}
                  >
                    {t("prov.logout")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy}
                    onClick={() => void authHandlers.onLogin(item.name, false)}
                  >
                    {busy ? (
                      <Spinner />
                    ) : (
                      <IconLock size={13} aria-hidden="true" />
                    )}
                    {busy ? t("prov.waitingBrowser") : t("prov.login")}
                  </button>
                )}
              </span>
            </div>
            {busy && hintForThis && (
              <OAuthLoginSessionPanel
                url={hintForThis.url}
                instructions={hintForThis.instructions}
                deviceCode={hintForThis.deviceCode}
                manualCode={effectiveManualCode}
                manualCodeBusy={effectiveManualCodeBusy}
                manualCodeFeedback={effectiveManualCodeFeedback}
                onManualCodeChange={(value) => {
                  if (hasControlledManualCode) {
                    authHandlers.onManualCodeChange?.(value);
                  } else {
                    setLocalManual((prev) => ({
                      provider: item.name,
                      code: value,
                      busy: prev?.provider === item.name ? prev.busy : false,
                      feedback:
                        prev?.provider === item.name ? prev.feedback : null,
                    }));
                  }
                }}
                onSubmitManualCode={() => {
                  if (hasControlledManualCode) {
                    void authHandlers.onSubmitManualCode?.(item.name);
                  } else {
                    void handleLocalManualCodeSubmit();
                  }
                }}
                onCancel={
                  authHandlers.onCancelLogin
                    ? () => void authHandlers.onCancelLogin?.(item.name)
                    : undefined
                }
              />
            )}
            {accountLoadState === "loading" && accounts.length === 0 && (
              <div className="pwi-auth-state" role="status">
                <Spinner />
                {t("pws.accountsLoading")}
              </div>
            )}
            {accountLoadState === "error" && (
              <div
                className="pwi-auth-state pwi-auth-state--error"
                role="alert"
              >
                <span>{t("pws.accountsLoadFailed")}</span>
                {authHandlers.onRetryAccounts && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() =>
                      void authHandlers.onRetryAccounts?.(item.name)
                    }
                  >
                    {t("pws.retryAccounts")}
                  </button>
                )}
              </div>
            )}
            {cooldownError && (
              <div
                role="alert"
                className="card-sub"
                style={{ marginTop: 8, color: "var(--red)" }}
              >
                {cooldownError}
              </div>
            )}
            {accounts.length > 0 && (
              <ul className="pwi-auth-list">
                {accounts.map((account) => {
                  const label = oauthAccountDisplayLabel(accounts, account, t);
                  const switching = switchingAccountId === account.id;
                  const healthStatus = account.health?.status;
                  const showReauth =
                    Boolean(account.needsReauth) ||
                    oauthHealthShowsReauth(healthStatus);
                  const showDoctor = oauthHealthShowsDoctor(healthStatus);
                  const inCooldown = oauthHealthIsCooldown(healthStatus);
                  const expired =
                    oauthHealthIsDisabled(healthStatus) ||
                    Boolean(account.disabledByExpiry);
                  const blocked = Boolean(
                    showReauth ||
                    inCooldown ||
                    expired ||
                    (switchingAccountId && !switching),
                  );
                  const maskedId = displayAccountId(account.id);
                  const healthLabel = formatOAuthHealthLabel(t, account.health);
                  const healthSummary = formatOAuthHealthSummary(
                    t,
                    item.name,
                    account.id,
                    account.health,
                  );
                  const copyDoctor = () => {
                    doctorCopy.copy(DOCTOR_CMD, account.id);
                  };
                  return (
                    <li
                      key={account.id}
                      className={`pwi-auth-acct${account.active ? " pwi-auth-acct--active" : ""}`}
                    >
                      <div
                        className={`pwi-auth-row${account.active ? " pwi-auth-row--active" : ""}`}
                      >
                        <button
                          type="button"
                          className="pwi-auth-row-main"
                          onClick={() => {
                            if (
                              !account.active &&
                              !showReauth &&
                              !inCooldown &&
                              !expired &&
                              !switchingAccountId
                            )
                              void authHandlers.onSwitchAccount(
                                item.name,
                                account,
                              );
                          }}
                          aria-current={account.active ? "true" : undefined}
                          aria-label={`${label}${account.active ? ` — ${t("pws.accountCurrent")}` : ""}`}
                          disabled={blocked}
                        >
                          <span
                            className={`pwi-auth-dot ${showReauth || expired ? "pwi-auth-dot--warn" : account.active ? "pwi-auth-dot--ok" : "pwi-auth-dot--off"}`}
                            aria-hidden="true"
                          />
                          <span className="pwi-auth-row-copy">
                            <span className="pwi-auth-row-label">{label}</span>
                            <span className="pwi-auth-row-secondary">
                              {[
                                account.email,
                                `${t("prov.accountId")}: ${maskedId}`,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                            {typeof account.accountExpiresAt === "number" && (
                              <span className="pwi-auth-row-secondary faint">
                                {t(
                                  account.accountExpiresAt <= nowMs
                                    ? "pws.accountExpired"
                                    : "pws.accountExpires",
                                  {
                                    date: new Date(
                                      account.accountExpiresAt,
                                    ).toLocaleString(locale),
                                  },
                                )}
                              </span>
                            )}
                            {healthSummary && (
                              <span className="pwi-auth-row-secondary faint">
                                {healthSummary}
                              </span>
                            )}
                            {inCooldown && (
                              <span className="pwi-auth-row-secondary faint">
                                {t("pws.healthCooldownHint")}
                              </span>
                            )}
                          </span>
                          {healthLabel && (
                            <span
                              className={oauthHealthBadgeClass(
                                healthStatus,
                                account.health?.reason,
                              )}
                            >
                              {healthLabel}
                            </span>
                          )}
                          {showReauth && !healthLabel && (
                            <span className="badge badge-amber">
                              {t("pws.reauth")}
                            </span>
                          )}
                          {account.active && (
                            <span className="badge badge-primary">
                              {t("prov.accountActive")}
                            </span>
                          )}
                          {switching && (
                            <span className="badge badge-muted">
                              {t("pws.accountSwitching")}
                            </span>
                          )}
                        </button>
                        {showReauth && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            disabled={busy || Boolean(switchingAccountId)}
                            onClick={() =>
                              void authHandlers.onReauth(item.name, account.id)
                            }
                          >
                            {t("pws.reauthenticate")}
                          </button>
                        )}
                        {showDoctor && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm codex-auth-action-btn"
                            onClick={copyDoctor}
                          >
                            <span aria-live="polite">
                              {doctorCopyButtonLabel(
                                t,
                                doctorCopy.outcomeFor(account.id),
                              )}
                            </span>
                          </button>
                        )}
                        {inCooldown && isOAuthPoolProvider(item.name) && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            disabled={
                              busy ||
                              Boolean(switchingAccountId) ||
                              clearingCooldownId === account.id
                            }
                            onClick={() =>
                              void clearAccountCooldown(account.id)
                            }
                          >
                            {t("oauthPool.clearCooldown")}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() =>
                            void authHandlers.onEditAlias(
                              item.name,
                              "oauth",
                              account.id,
                              account.alias,
                            )
                          }
                        >
                          {t("prov.editAlias")}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm pwi-auth-row-remove"
                          aria-label={`${t("common.remove")} — ${label}`}
                          title={`${t("common.remove")} — ${label}`}
                          disabled={Boolean(switchingAccountId)}
                          onClick={() =>
                            void authHandlers.onRemoveAccount(
                              item.name,
                              account,
                            )
                          }
                        >
                          <IconTrash
                            style={{ width: 13, height: 13 }}
                            aria-hidden="true"
                          />
                        </button>
                      </div>
                      {(account.quota != null ||
                        account.quotaUnavailable ||
                        (reserveQuotaSlots && account.quota == null)) && (
                        <div className="pwi-auth-acct-quota">
                          {account.quotaUnavailable ? (
                            <p className="muted pwi-auth-acct-quota-stale">
                              {t("pws.accountQuotaUnavailable")}
                            </p>
                          ) : (
                            <QuotaBars
                              quota={account.quota ?? null}
                              plan={null}
                              threshold={80}
                              t={t}
                              layout="stacked"
                              pending={account.quota == null}
                            />
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {accountLoadState === "ready" && accounts.length === 0 && (
              <div className="pwi-auth-state pwi-auth-state--empty">
                {t("pws.noAccounts")}
              </div>
            )}
            {loggedIn && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ marginTop: 8 }}
                onClick={() => void authHandlers.onLogin(item.name, true)}
                disabled={busy || Boolean(switchingAccountId)}
              >
                {t("pws.addAccount")}
              </button>
            )}
            {item.name === "cursor" &&
              (importingCursorKey ? (
                <div className="pwi-auth-add-key" style={{ marginTop: 8 }}>
                  <input
                    className="input"
                    type="password"
                    value={cursorApiKey}
                    onChange={(e) => setCursorApiKey(e.target.value)}
                    placeholder={t("oauthPool.importKeyPlaceholder")}
                    autoComplete="off"
                    disabled={cursorKeyBusy}
                  />
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void submitCursorApiKey()}
                    disabled={cursorKeyBusy || !cursorApiKey.trim()}
                  >
                    {cursorKeyBusy
                      ? t("pws.saving")
                      : t("oauthPool.importKeySubmit")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      setImportingCursorKey(false);
                      setCursorApiKey("");
                      setCursorKeyError(null);
                    }}
                  >
                    {t("common.cancel")}
                  </button>
                  <div className="card-sub" style={{ flexBasis: "100%" }}>
                    {t("oauthPool.importKeyHelp")}
                  </div>
                  {cursorKeyError && (
                    <div
                      role="alert"
                      className="card-sub"
                      style={{ flexBasis: "100%", color: "var(--red)" }}
                    >
                      {cursorKeyError}
                    </div>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ marginTop: 8 }}
                  onClick={() => {
                    setImportingCursorKey(true);
                    setCursorKeyError(null);
                  }}
                  disabled={
                    busy || cursorKeyBusy || Boolean(switchingAccountId)
                  }
                >
                  {t("oauthPool.importKey")}
                </button>
              ))}
          </>
        )}

        {isKeyAuth && (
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
                        onClick={() =>
                          void authHandlers.onRemoveApiKey(item.name, entry)
                        }
                      >
                        <IconTrash size={13} aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {addingKey ? (
              <div className="pwi-auth-add-key">
                <input
                  className="input"
                  type="password"
                  value={newKey}
                  onChange={(e) => setNewKey(e.target.value)}
                  placeholder={t("modal.apiKeyPlaceholder")}
                  autoComplete="off"
                  disabled={keyBusy}
                />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void submitKey()}
                  disabled={keyBusy || !newKey.trim()}
                >
                  {keyBusy ? t("pws.saving") : t("pws.addKey")}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setAddingKey(false);
                    setNewKey("");
                  }}
                >
                  {t("common.cancel")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-ghost btn-sm pwi-auth-add"
                onClick={() => setAddingKey(true)}
              >
                {t("pws.addKey")}
              </button>
            )}
            <p className="card-sub pwi-auth-hint">{t("pws.keyPoolHint")}</p>
          </>
        )}
      </div>
    </section>
  );
}
