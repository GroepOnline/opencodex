/** Minimal OAuth types, ported from jawcode packages/ai/src/utils/oauth/types.ts. */
export type OAuthCredentialSource =
  "oauth" | "local-cli" | "credential-file" | "environment" | "manual";

/** Account-scoped Kiro data required for refresh and request routing. */
export interface KiroOAuthMetadata {
  profileArn?: string;
  ssoRegion?: string;
  apiRegion?: string;
  clientId?: string;
  clientSecret?: string;
}

export type OAuthCredentials = {
  refresh: string;
  access: string;
  expires: number; // epoch ms (already skew-adjusted by the provider flow)
  email?: string;
  accountId?: string;
  source?: OAuthCredentialSource;
  /** Google Antigravity (Cloud Code Assist) discovered project id; injected into the CCA envelope. */
  projectId?: string;
  /**
   * GitHub Copilot allowlisted API origin from token `endpoints.api` (HTTPS `*.githubcopilot.com` only).
   * Never reuse for Antigravity projectId; validated on write and again at request time.
   */
  apiBaseUrl?: string;
  /** Never returned by management APIs; persisted only inside the protected auth-store boundary. */
  kiro?: KiroOAuthMetadata;
};

/** One logged-in account inside a provider's account set (multiauth). */
export interface ProviderAccount {
  /** Stable short id, generated once at append time; never re-derived after rotation. */
  id: string;
  /** User-owned display label; never participates in auth identity or routing. */
  alias?: string;
  credential: OAuthCredentials;
  /** Terminal refresh failure (invalid_grant / reused / revoked) — re-login required. */
  needsReauth?: boolean;
  addedAt?: number;
  /**
   * Operator-owned seat/subscription expiry (epoch ms). Distinct from `credential.expires`,
   * which is the OAuth access-token lifetime.
   */
  accountExpiresAt?: number;
  /** When true, an elapsed `accountExpiresAt` removes the account from routing. */
  autoDisableOnExpiry?: boolean;
  /** Latched after auto-disable fires; cleared when the operator extends or clears the seat, or turns off auto-disable. */
  disabledByExpiry?: boolean;
  /** Internal auth-store write provenance used for transactional login rollback; not a management API field. */
  credentialWriteKind?: "login" | "credential-update";
  /** Unique login-write token for this row; refreshes preserve it so newer login ownership survives credential rotation. */
  loginWriteToken?: string;
  /** Internal active-account predecessor when this row was last activated; used only to compose transactional login rollback. */
  activatedFromAccountId?: string;
  /** Active-owner token of `activatedFromAccountId` at that activation; absent when the predecessor predates token tracking. */
  activatedFromActiveToken?: string;
}

/** Result of lifting a runtime account cooldown. */
export interface OAuthCooldownClearResult {
  /** Whether an in-memory cooldown existed and was removed. */
  cleared: boolean;
  /** Whether the runtime-health snapshot write/removal reached disk. */
  persistenceApplied: boolean;
}

/** auth.json value per provider: N accounts + which one requests use. */
export interface ProviderAccountSet {
  activeAccountId: string;
  /** Active-owner fencing token; forward mutations issue a fresh value, while transactional rollback may restore the exact predecessor token together with the predecessor id. */
  activeAccountToken?: string;
  accounts: ProviderAccount[];
}

export interface OAuthController {
  onAuth?(info: {
    url: string;
    instructions?: string;
    deviceCode?: string;
  }): void;
  onProgress?(message: string): void;
  onManualCodeInput?(expectedState?: string): Promise<string>;
  signal?: AbortSignal;
}

/**
 * How a login flow may use a locally detected CLI token.
 * "off" goes straight to the real OAuth flow, "fallback" imports a local token when present
 * and falls back to OAuth otherwise, "only" imports without any OAuth fallback.
 */
export type LocalTokenImportMode = "off" | "fallback" | "only";
