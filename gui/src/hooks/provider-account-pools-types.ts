import type { AccountQuota } from "../codex-quota-utils";

export interface Config {
  port: number;
  defaultProvider: string;
  providers: Record<
    string,
    {
      adapter: string;
      baseUrl: string;
      hasApiKey?: boolean;
      credentialSource?: "inline" | "env" | "oauth" | "forward" | "vault";
      hasHeaders?: boolean;
      defaultModel?: string;
      models?: string[];
      liveModels?: boolean;
      authMode?: string;
      keyOptional?: boolean;
      disabled?: boolean;
      note?: string;
      codexAccountMode?: "direct" | "pool";
    }
  >;
}

export interface OAuthStatus {
  loggedIn: boolean;
  email?: string;
  error?: string;
  done?: boolean;
  needsReauth?: boolean;
  activeAccountId?: string | null;
}

export interface OAuthAccount {
  id: string;
  alias?: string;
  email?: string;
  active: boolean;
  needsReauth?: boolean;
  expiresAt?: number;
  accountExpiresAt?: number;
  autoDisableOnExpiry?: boolean;
  disabledByExpiry?: boolean;
  health?: {
    status: "healthy" | "cooldown" | "reauth_required" | "warning" | "disabled";
    reason?: string;
    until?: string;
  };
  healthLabel?: string;
  healthSummary?: string;
  healthAction?: string;
  /** Per-account rate limits (providers that report usage per credential, e.g. anthropic). */
  quota?: AccountQuota | null;
  /** Set when the per-account probe could not reach upstream (expired login, 429, network). */
  quotaUnavailable?: boolean;
}

export interface ApiKeyEntry {
  id: string;
  label?: string;
  masked: string;
  active: boolean;
  cooldownUntil?: number;
}
