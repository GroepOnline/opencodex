import type { OcxConfig } from "../../types";
import type { ManagementPrincipal } from "../management-auth";
import type { OidcIdentity } from "../oidc-auth";
import type { StartupInstallAction } from "../startup-action-control";

export interface ManagementApiDeps {
  toggleCodexMultiAgentV2?: (enabled: boolean) => void;
  refreshCodexCatalog?: () => Promise<void>;
  clearThreadAccountMap?: () => void;
  clearProviderQuotaCache?: () => void;
  primeCodexPoolQuotas?: (
    config: OcxConfig,
    reason: string,
  ) => Promise<void> | void;
  runStartupInstallAction?: (
    action: StartupInstallAction,
    options?: { repair?: boolean },
  ) => Promise<{ message: string }>;
}

export interface ManagementContext {
  req: Request;
  url: URL;
  config: OcxConfig;
  deps: ManagementApiDeps;
  oidcIdentity?: OidcIdentity | null;
  principal?: ManagementPrincipal;
  refreshCodexCatalogBestEffort: () => Promise<void>;
  syncClaudeAgentDefsBestEffort: () => Promise<void>;
}
