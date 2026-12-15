import AddProviderModal from "../components/AddProviderModal";
import AddCodexAccountModal from "../components/AddCodexAccountModal";
import OAuthTosWarningModal from "../components/OAuthTosWarningModal";
import { RemoveConfirmDialog } from "../components/provider-workspace/ProviderDialogs";
import type { AddProviderIntent } from "../components/provider-workspace/ProviderWorkspaceShell";
import type {
  AccountLoginRow,
  AccountLoginStatus,
} from "../components/provider-catalog/ProviderCatalog";
import type { ProvidersConfig } from "./providers-shared";
import { oauthLabel } from "./providers-shared";

export function ProvidersPageModals({
  apiBase,
  config,
  adding,
  addIntent,
  busy,
  addModalAccountRows,
  accountLoginStatus,
  removeConfirmName,
  codexLoginOpen,
  oauthTosPending,
  onCloseAdd,
  onAdded,
  onAccountLogin,
  onAccountCancelLogin,
  onAccountLogout,
  onOpenAdd,
  onCloseCodexLogin,
  onCodexAdded,
  onCancelRemove,
  onConfirmRemove,
  onCancelOauthTos,
  onContinueOauthTos,
}: {
  apiBase: string;
  config: ProvidersConfig;
  adding: boolean;
  addIntent: AddProviderIntent | null;
  busy: string | null;
  addModalAccountRows: AccountLoginRow[];
  accountLoginStatus: Record<string, AccountLoginStatus>;
  removeConfirmName: string | null;
  codexLoginOpen: boolean;
  oauthTosPending: { provider: string; addAccount: boolean } | null;
  onCloseAdd: () => void;
  onAdded: (name: string) => void;
  onAccountLogin: (provider: string) => void;
  onAccountCancelLogin: (provider: string) => void;
  onAccountLogout: (provider: string) => void;
  onOpenAdd: () => void;
  onCloseCodexLogin: () => void;
  onCodexAdded: () => void;
  onCancelRemove: () => void;
  onConfirmRemove: () => void;
  onCancelOauthTos: () => void;
  onContinueOauthTos: () => void;
}) {
  return (
    <>
      {adding && (
        <AddProviderModal
          apiBase={apiBase}
          existingNames={Object.keys(config.providers)}
          initialTier={addIntent?.tier}
          initialCustom={addIntent?.custom}
          onClose={onCloseAdd}
          onAdded={onAdded}
          accountRows={addModalAccountRows}
          accountStatus={accountLoginStatus}
          accountBusy={busy}
          onAccountLogin={onAccountLogin}
          onAccountCancelLogin={onAccountCancelLogin}
          onAccountLogout={onAccountLogout}
          onOpen={onOpenAdd}
        />
      )}
      {codexLoginOpen && (
        <AddCodexAccountModal
          apiBase={apiBase}
          onClose={onCloseCodexLogin}
          onAdded={onCodexAdded}
        />
      )}
      {removeConfirmName && (
        <RemoveConfirmDialog
          providerName={removeConfirmName}
          onCancel={onCancelRemove}
          onConfirm={onConfirmRemove}
        />
      )}
      {oauthTosPending && (
        <OAuthTosWarningModal
          key={`${oauthTosPending.provider}:${oauthTosPending.addAccount ? "add" : "login"}`}
          providerId={oauthTosPending.provider}
          providerLabel={oauthLabel(oauthTosPending.provider)}
          onCancel={onCancelOauthTos}
          onContinue={onContinueOauthTos}
        />
      )}
    </>
  );
}
