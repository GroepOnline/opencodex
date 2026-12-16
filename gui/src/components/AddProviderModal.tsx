import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { IconX } from "../icons";
import { useT } from "../i18n/shared";
import { useKeyedClientResource } from "../client-resource";
import {
  buildProviderPostBody,
  codexPresetDescriptionKey,
  isReservedCodexForwardPreset,
  type ProviderPayload,
} from "../provider-payload";
import { oauthTosRisk } from "../oauth-tos-risk";
import OAuthTosWarningModal from "./OAuthTosWarningModal";
import ProviderCatalog from "./provider-catalog/ProviderCatalog";
import type {
  AccountLoginRow,
  AccountLoginStatus,
} from "./provider-catalog/ProviderCatalog";
import type { CatalogPreset } from "./provider-catalog/provider-presets";
import {
  baseUrlForChoice,
  matchChoiceId,
  resolvedBaseUrlForChoice,
} from "../base-url-choice";
import { AddProviderOAuthPane } from "./add-provider-oauth-pane";
import { AddProviderFormPane } from "./add-provider-form-pane";
import { useOAuthLoginSession } from "../hooks/useOAuthLoginSession";
import {
  addProviderModalReducer,
  createInitialAddProviderState,
} from "./add-provider-modal-reducer";
import { Modal, ModalCard, ModalHead } from "./primitives/modal";
import { useModalFocus } from "./primitives/use-modal-focus";

export type ProviderConfig = ProviderPayload;

type Preset = CatalogPreset;

export default function AddProviderModal({
  apiBase,
  existingNames,
  onClose,
  onAdded,
  initialTier,
  initialCustom = false,
  accountRows,
  accountStatus,
  accountBusy,
  onAccountLogin,
  onAccountCancelLogin,
  onAccountLogout,
  onOpen,
}: {
  apiBase: string;
  existingNames: string[];
  onClose: () => void;
  onAdded: (name: string) => void;
  initialTier?: "accounts" | "free" | "paid";
  initialCustom?: boolean;
  accountRows?: AccountLoginRow[];
  accountStatus?: Record<string, AccountLoginStatus>;
  accountBusy?: string | null;
  onAccountLogin?: (provider: string) => void;
  onAccountCancelLogin?: (provider: string) => void;
  onAccountLogout?: (provider: string) => void;
  onOpen?: () => void;
}) {
  const t = useT();
  const fallbackPresets = useMemo<Preset[]>(
    () => [
      {
        id: "custom",
        label: t("modal.customProvider"),
        adapter: "openai-chat",
        baseUrl: "",
        auth: "key",
      },
    ],
    [t],
  );
  const [state, dispatch] = useReducer(
    addProviderModalReducer,
    initialCustom,
    (custom) =>
      createInitialAddProviderState(custom, t("modal.customProvider")),
  );
  const dialogRef = useRef<HTMLDivElement>(null);

  const oauthSession = useOAuthLoginSession({ apiBase, t });
  const {
    busyProvider,
    session,
    manualCode,
    manualCodeBusy,
    manualCodeFeedback,
    setManualCode,
    startLogin,
    cancelLogin,
    submitManualCode,
  } = oauthSession;

  const oauthPoll = useKeyedClientResource(
    `add-provider-oauth:${apiBase}`,
    [apiBase],
    async (signal) => {
      const res = await fetch(`${apiBase}/api/oauth/providers`, { signal });
      if (!res.ok) return [] as string[];
      const data = (await res.json()) as { providers?: string[] };
      return data.providers ?? [];
    },
  );
  const presetsPoll = useKeyedClientResource(
    `add-provider-presets:${apiBase}`,
    [apiBase],
    async (signal) => {
      const res = await fetch(`${apiBase}/api/provider-presets`, { signal });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { providers?: Preset[] };
      return Array.isArray(data.providers) && data.providers.length > 0
        ? data.providers
        : null;
    },
  );
  const usagePoll = useKeyedClientResource(
    `add-provider-usage:${apiBase}`,
    [apiBase],
    async (signal) => {
      const res = await fetch(`${apiBase}/api/usage?range=30d`, { signal });
      if (!res.ok) return {} as Record<string, number>;
      const data = (await res.json()) as {
        providers?: Array<{ provider: string; requests: number }>;
      };
      const rank: Record<string, number> = {};
      for (const row of data.providers ?? []) rank[row.provider] = row.requests;
      return rank;
    },
  );

  const oauthSupported = oauthPoll.data ?? [];
  const presets = presetsPoll.data ?? fallbackPresets;
  const presetsLoading = presetsPoll.loading;
  const usageRank = usagePoll.data ?? {};
  const {
    preset,
    form,
    saving,
    error,
    oauthMsg,
    oauthMsgTone,
    endpointChoice,
    oauthTosPending,
  } = state;

  const handleClose = useCallback(() => {
    void cancelLogin(undefined, { silent: true });
    onClose();
  }, [cancelLogin, onClose]);

  useModalFocus(dialogRef, {
    onClose: handleClose,
    suspended: Boolean(oauthTosPending),
  });

  useEffect(() => {
    onOpen?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only open hook
  }, []);

  const presetDescription = (candidate: Preset): string | undefined => {
    const key = codexPresetDescriptionKey(candidate);
    return key ? t(key) : candidate.note;
  };

  const choosePreset = (p: Preset) => {
    void cancelLogin(undefined, { silent: true });
    const choiceId = matchChoiceId(p.baseUrlChoices, p.baseUrl);
    dispatch({
      type: "choose-preset",
      preset: p,
      endpointChoice: choiceId,
      form: {
        name: p.id === "custom" ? "" : p.id,
        adapter: p.adapter,
        baseUrl: p.baseUrlChoices?.length
          ? baseUrlForChoice(p.baseUrlChoices, choiceId, p.baseUrl)
          : p.baseUrl,
        authMode: p.auth,
        apiKey: "",
        apiKeyTransport: undefined,
        defaultModel: p.defaultModel ?? "",
        allowPrivateNetwork: false,
      },
    });
  };

  const submit = async () => {
    if (!form) return;
    const reserved = preset ? isReservedCodexForwardPreset(preset) : false;
    const resolvedBaseUrl = preset?.baseUrlChoices?.length
      ? resolvedBaseUrlForChoice(
          preset.baseUrlChoices,
          endpointChoice,
          form.baseUrl,
        )
      : form.baseUrl.trim();
    if (!reserved && !form.name.trim()) {
      dispatch({ type: "set-error", error: t("modal.nameRequired") });
      return;
    }
    if (!reserved && !resolvedBaseUrl) {
      dispatch({ type: "set-error", error: t("modal.baseUrlRequired") });
      return;
    }
    if (!reserved && /\{[^}]*\}/.test(resolvedBaseUrl)) {
      dispatch({
        type: "set-error",
        error: t("modal.baseUrlPlaceholderError"),
      });
      return;
    }
    const submitForm = { ...form, baseUrl: resolvedBaseUrl };
    let postBody: { name: string; provider: ProviderPayload };
    try {
      postBody = buildProviderPostBody(preset ?? { id: "custom" }, submitForm);
    } catch {
      dispatch({ type: "set-error", error: t("modal.invalidPreset") });
      return;
    }

    dispatch({ type: "set-saving", saving: true });
    dispatch({ type: "set-error", error: "" });
    try {
      const res = await fetch(`${apiBase}/api/providers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(postBody),
      });
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string };
        dispatch({
          type: "set-error",
          error: d.error || t("modal.failedStatus", { status: res.status }),
        });
        return;
      }
      onAdded(postBody.name);
    } catch {
      dispatch({ type: "set-error", error: t("modal.networkError") });
    } finally {
      dispatch({ type: "set-saving", saving: false });
    }
  };

  const beginOAuthLogin = (providerId: string) => {
    dispatch({ type: "set-oauth-msg", msg: "", tone: "ok" });
    void startLogin({
      provider: providerId,
      maxPolls: 100,
      isComplete: (status) => Boolean(status.loggedIn),
      onComplete: () => onAdded(providerId),
      onStartError: (err) => {
        dispatch({
          type: "set-oauth-msg",
          tone: "warn",
          msg:
            err === "unknown oauth provider"
              ? t("modal.oauthComingSoonShort")
              : err || t("modal.loginFailStart"),
        });
      },
      onError: (err) => {
        dispatch({
          type: "set-oauth-msg",
          tone: "warn",
          msg: t("modal.loginError", { error: err }),
        });
      },
      onTimeout: () => {
        dispatch({
          type: "set-oauth-msg",
          tone: "warn",
          msg: t("modal.loginTimeout"),
        });
      },
      onNetworkError: () => {
        dispatch({
          type: "set-oauth-msg",
          tone: "warn",
          msg: t("modal.networkError"),
        });
      },
    });
  };

  const oauthBusy =
    Boolean(preset?.oauthProvider) && busyProvider === preset?.oauthProvider;

  const dup = form
    ? existingNames.includes(form.name.trim()) && form.name.trim() !== ""
    : false;
  const requestLoginOAuth = (providerId: string) => {
    if (oauthBusy) return;
    if (oauthTosRisk(providerId)) {
      dispatch({ type: "set-oauth-tos-pending", providerId });
      return;
    }
    beginOAuthLogin(providerId);
  };

  const isCustom = preset?.id === "custom";
  const isLocal = form?.authMode === "local";
  const isReservedForward = preset
    ? isReservedCodexForwardPreset(preset)
    : false;

  return (
    <>
      <Modal aria-label={t("modal.add")} onClick={handleClose}>
        <ModalCard ref={dialogRef} onClick={(e) => e.stopPropagation()}>
          <ModalHead
            title={
              preset
                ? t("modal.addNamed", { label: preset.label })
                : t("modal.add")
            }
            actions={
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                aria-label={t("common.close")}
                onClick={handleClose}
              >
                <IconX size={15} aria-hidden="true" />
              </button>
            }
          />

          {!preset ? (
            <ProviderCatalog
              presets={presets}
              usageRank={usageRank}
              presetsLoading={presetsLoading}
              initialTier={initialTier}
              onSelectPreset={(p) => choosePreset(p)}
              onSelectCustom={() => choosePreset(fallbackPresets[0]!)}
              accountRows={accountRows}
              accountStatus={accountStatus}
              busyProvider={accountBusy}
              onLogin={onAccountLogin}
              onCancelLogin={onAccountCancelLogin}
              onLogout={onAccountLogout}
            />
          ) : (
            form &&
            (preset.auth === "oauth" && form.authMode === "oauth" ? (
              <AddProviderOAuthPane
                preset={preset}
                oauthSupported={oauthSupported}
                oauthBusy={oauthBusy}
                oauthMsg={oauthMsg}
                oauthMsgTone={oauthMsgTone}
                session={session}
                manualCode={manualCode}
                manualCodeBusy={manualCodeBusy}
                manualCodeFeedback={manualCodeFeedback}
                onRequestLogin={requestLoginOAuth}
                onCancelLogin={(providerId) => {
                  void cancelLogin(providerId, { silent: true });
                }}
                onUseApiKeyInstead={() => {
                  void cancelLogin(undefined, { silent: true });
                  dispatch({
                    type: "use-api-key-instead",
                    form: { ...form, authMode: "key" },
                  });
                }}
                onManualCodeChange={setManualCode}
                onSubmitManualCode={(providerId) => {
                  void submitManualCode(providerId);
                }}
                onBack={() => {
                  void cancelLogin(undefined, { silent: true });
                  dispatch({ type: "back" });
                }}
              />
            ) : (
              <AddProviderFormPane
                preset={preset}
                form={form}
                endpointChoice={endpointChoice}
                error={error}
                saving={saving}
                dup={dup}
                isCustom={isCustom}
                isLocal={isLocal}
                isReservedForward={isReservedForward}
                presetDescription={presetDescription}
                onFormChange={(next) =>
                  dispatch({ type: "set-form", form: next })
                }
                onEndpointChoiceChange={(choice) =>
                  dispatch({ type: "set-endpoint-choice", choice })
                }
                onSubmit={() => {
                  void submit();
                }}
                onUseOauthLogin={() =>
                  dispatch({
                    type: "use-oauth-login",
                    form: { ...form, authMode: "oauth" },
                  })
                }
                onBack={() => dispatch({ type: "back" })}
              />
            ))
          )}
        </ModalCard>
      </Modal>
      {oauthTosPending && (
        <OAuthTosWarningModal
          key={oauthTosPending}
          providerId={oauthTosPending}
          providerLabel={preset?.label ?? oauthTosPending}
          onCancel={() =>
            dispatch({ type: "set-oauth-tos-pending", providerId: null })
          }
          onContinue={() => {
            const id = oauthTosPending;
            if (!id) return;
            dispatch({ type: "set-oauth-tos-pending", providerId: null });
            beginOAuthLogin(id);
          }}
        />
      )}
    </>
  );
}
