import { useCallback } from "react";
import { readResponseErrorMessage } from "../fetch-json";
import type { TFn } from "../i18n/shared";
import { useOAuthLoginSession } from "../hooks/useOAuthLoginSession";
import type { OAuthAccount, OAuthStatus } from "./providers-shared";
import { oauthLabel } from "./providers-shared";

export function useProvidersOAuth({
  apiBase,
  t,
  accountSets,
  setStatus,
  setOauthStatus,
  notify,
  fetchConfig,
  fetchOauth,
  fetchAccountSets,
  fetchProviderQuotas,
  bumpModelsRefresh,
}: {
  apiBase: string;
  t: TFn;
  accountSets: Record<string, { accounts: OAuthAccount[] }>;
  setStatus: React.Dispatch<React.SetStateAction<string>>;
  setOauthStatus: React.Dispatch<
    React.SetStateAction<Record<string, OAuthStatus>>
  >;
  notify: (msg: string, ok: boolean) => void;
  fetchConfig: () => Promise<void>;
  fetchOauth: () => Promise<void>;
  fetchAccountSets: (providers: string[]) => Promise<unknown>;
  fetchProviderQuotas: (refresh?: boolean) => Promise<void>;
  bumpModelsRefresh: () => void;
}) {
  const handleCancelled = useCallback(
    (provider: string) => {
      notify(
        t("prov.loginCancelled", { provider: oauthLabel(provider) }),
        false,
      );
    },
    [notify, t],
  );

  const oauthSession = useOAuthLoginSession({
    apiBase,
    t,
    onCancelled: handleCancelled,
  });

  const cancelLoginOAuth = useCallback(
    async (provider: string) => {
      await oauthSession.cancelLogin(provider);
    },
    [oauthSession],
  );

  const loginOAuth = useCallback(
    async (provider: string, addAccount = false, accountId?: string) => {
      const reauthTargetId = accountId?.trim() || undefined;
      const baselineCount = accountSets[provider]?.accounts.length ?? 0;
      setStatus("");
      await oauthSession.startLogin({
        provider,
        addAccount,
        accountId: reauthTargetId,
        maxPolls: 150,
        isComplete: (s) =>
          addAccount || reauthTargetId
            ? (s.accounts?.length ?? 0) > baselineCount || s.done === true
            : Boolean(s.loggedIn || s.done === true),
        onStartError: (err) => {
          notify(
            err || t("prov.loginFailStart", { provider: oauthLabel(provider) }),
            false,
          );
        },
        onError: (err, s) => {
          if (s) setOauthStatus((prev) => ({ ...prev, [provider]: s }));
          const cancelled = /cancel/i.test(err);
          notify(
            cancelled
              ? t("prov.loginCancelled", { provider: oauthLabel(provider) })
              : t("prov.loginError", {
                  provider: oauthLabel(provider),
                  error: err,
                }),
            false,
          );
        },
        onComplete: (s) => {
          setOauthStatus((prev) => ({ ...prev, [provider]: s }));
          if (reauthTargetId) {
            const target = s.accounts?.find((a) => a.id === reauthTargetId);
            if (!target) {
              notify(
                t("prov.loginError", {
                  provider: oauthLabel(provider),
                  error: t("prov.reauthAccountMissing"),
                }),
                false,
              );
              return;
            }
            if (target.needsReauth) {
              notify(
                t("prov.loginError", {
                  provider: oauthLabel(provider),
                  error: t("prov.reauthIdentityMismatch"),
                }),
                false,
              );
              return;
            }
          } else if (!addAccount) {
            const active = s.accounts?.find(
              (account) =>
                account.id === s.activeAccountId || account.active === true,
            );
            if (active?.needsReauth) {
              notify(
                t("prov.loginError", {
                  provider: oauthLabel(provider),
                  error: t("prov.reauthIdentityMismatch"),
                }),
                false,
              );
              return;
            }
          }
          notify(
            t("prov.loginOk", {
              provider: oauthLabel(provider),
              cmd: "ocx sync",
            }),
            true,
          );
          void fetchConfig();
          const knownProviders = Object.keys(accountSets);
          const knownSet = new Set(knownProviders);
          void fetchAccountSets(
            knownSet.has(provider)
              ? knownProviders
              : [...knownProviders, provider],
          );
          void fetchProviderQuotas(true);
          bumpModelsRefresh();
        },
        onTimeout: () => {
          notify(
            t("prov.loginTimeout", { provider: oauthLabel(provider) }),
            false,
          );
        },
        onNetworkError: () => {
          notify(
            t("prov.loginRequestFail", { provider: oauthLabel(provider) }),
            false,
          );
        },
      });
    },
    [
      accountSets,
      bumpModelsRefresh,
      fetchAccountSets,
      fetchConfig,
      fetchProviderQuotas,
      notify,
      oauthSession,
      setOauthStatus,
      setStatus,
      t,
    ],
  );

  const logoutOAuth = useCallback(
    async (provider: string) => {
      try {
        const res = await fetch(
          `${apiBase}/api/oauth/logout?provider=${encodeURIComponent(provider)}`,
          { method: "POST" },
        );
        if (!res.ok) {
          notify(
            await readResponseErrorMessage(
              res,
              t("prov.logoutFail", { provider: oauthLabel(provider) }),
            ),
            false,
          );
          return;
        }
        await Promise.all([
          fetchAccountSets([provider]),
          fetchOauth(),
          fetchConfig(),
          fetchProviderQuotas(true),
        ]);
        bumpModelsRefresh();
        notify(t("prov.logoutOk", { provider: oauthLabel(provider) }), true);
      } catch {
        notify(t("prov.logoutFail", { provider: oauthLabel(provider) }), false);
      }
    },
    [
      apiBase,
      bumpModelsRefresh,
      fetchAccountSets,
      fetchConfig,
      fetchOauth,
      fetchProviderQuotas,
      notify,
      t,
    ],
  );

  return {
    busyProvider: oauthSession.busyProvider,
    loginInfo: oauthSession.session,
    manualCode: oauthSession.manualCode,
    manualCodeBusy: oauthSession.manualCodeBusy,
    manualCodeFeedback: oauthSession.manualCodeFeedback,
    setManualCode: oauthSession.setManualCode,
    submitManualCode: oauthSession.submitManualCode,
    cancelLoginOAuth,
    loginOAuth,
    logoutOAuth,
  };
}
