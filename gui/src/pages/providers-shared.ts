export interface ProvidersConfig {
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
      fallback?: Array<{ provider: string; model: string }>;
      keyPoolCount?: number;
    }
  >;
  /** Active weekly/inference-cap cooldowns from /api/config (until > now). */
  providerCooldowns?: Record<string, ProviderCapCooldown>;
}

/** Live routing row from GET /api/availability (no secrets). */
export interface AvailabilityProviderView {
  name: string;
  keyPoolCount: number;
  hopProvider?: string;
  hopModel?: string;
  coolingKeyCount: number;
  capUntil?: number;
  capDisabled?: boolean;
}

/** Hard-cap cooldown entry exposed by safeConfigDTO. */
export interface ProviderCapCooldown {
  until: number;
  reason: string;
  message: string;
  source?: string;
  disabledProvider?: boolean;
  recordedAt?: number;
}

export interface OAuthStatus {
  loggedIn: boolean;
  email?: string;
  error?: string;
  done?: boolean;
  needsReauth?: boolean;
  activeAccountId?: string | null;
}

export interface ProviderQuotaReport {
  provider: string;
  quota: import("../codex-quota-utils").AccountQuota;
  source: string;
  updatedAt: number;
}

export interface OAuthAccount {
  id: string;
  alias?: string;
  email?: string;
  active: boolean;
  needsReauth?: boolean;
  expiresAt?: number;
  accountExpiresAt?: number;
}

const OAUTH_LABELS: Record<string, string> = {
  xai: "xAI (Grok)",
  anthropic: "Anthropic (Claude)",
  kimi: "Kimi (Moonshot)",
  "google-antigravity": "Google Antigravity",
  "github-copilot": "GitHub Copilot",
  cursor: "Cursor",
};

export const oauthLabel = (id: string) => OAUTH_LABELS[id] ?? id;
