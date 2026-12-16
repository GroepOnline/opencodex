import type {
  KiroOAuthMetadata,
  OAuthController,
  OAuthCredentials,
} from "./types";
import { validateManualCallbackInput } from "./callback-server";
import type { OcxConfig, OcxProviderConfig, RefreshPolicy } from "../types";
import { loadConfig, resolveEnvValue, saveConfig } from "../config";
import { maskEmail } from "../lib/privacy";
import {
  KiroTokenRefreshError,
  environmentKiroRoutingMetadata,
  loginKiro,
  refreshKiroToken,
  settleKiroLoginTransaction,
} from "./kiro";
import { createKiroCliSessionTransactionLock } from "./kiro-login-lock";
import {
  applyExpiredAccountDisables,
  getAccountCredential,
  getAccountSet,
  rollbackNewAccountWrite,
  saveAccountCredential,
  saveCredential,
  getCredential,
  credentialGeneration,
  createOAuthLoginTransactionLock,
  createOAuthRefreshIntentLock,
  mergeAccountCredential,
  markAccountNeedsReauthIfGeneration,
  readOAuthRefreshIntent,
  writeOAuthRefreshIntent,
  clearOAuthRefreshIntent,
} from "./store";
import { isAccountDisabledForRouting } from "./account-expiry";
import {
  loginXai,
  refreshXaiToken,
  XAI_LOCAL_CLI_DETACH_WARNING,
  XaiTokenRequestError,
} from "./xai";
import {
  ANTHROPIC_OAUTH_BETA,
  AnthropicTokenError,
  loginAnthropic,
  refreshAnthropicToken,
} from "./anthropic";
import { loginKimi, refreshKimiToken } from "./kimi";
import { loginChatGPT, refreshChatGPTToken } from "./chatgpt";
import {
  loginAntigravity,
  refreshAntigravityToken,
} from "./google-antigravity";
import { loginCursor, refreshCursorToken } from "./cursor";
import { autoEnableOAuthAccountPoolOnSecondAccount } from "./auto-enable-pool";
import {
  loginGithubCopilot,
  refreshGithubCopilotToken,
  validateCopilotApiBaseUrl,
} from "./github-copilot";
import {
  deriveOAuthDefaultModel,
  deriveOAuthProviderConfig,
} from "../providers/derive";
import { apiKeyPoolEntryId, sanitizeApiKeyValue } from "../providers/api-keys";
import {
  effectiveGoogleMode,
  getProviderRegistryEntry,
  providerMatchesRegistryTransport,
} from "../providers/registry";
import { resolveProviderModelDiscoveryUrl } from "../providers/model-discovery";
import { resolveProviderTransport } from "../providers/xai-transport";
import { globalProviderCredentialResolver } from "../provider-security/resolve";
import {
  detectClaudeCodeToken,
  detectGrokCliToken,
  hasComparableGrokIdentity,
  isSameGrokIdentity,
  shouldAdoptGrokGeneration,
} from "./local-token-detect";
import { logOAuthEvent } from "./log";
export {
  CODEX_HEALTH_UNAVAILABLE_NOTE,
  MASKED_ACCOUNT_FALLBACK,
  collectOAuthHealthEntries,
  collectOAuthHealthEntriesForCli,
  detectOAuthWarning,
  oauthAccountHealthFields,
  oauthHealthLabel,
  oauthHealthSummary,
  projectCodexAccountHealth,
  projectOAuthAccountHealth,
  projectStoredOAuthAccountHealth,
  type CodexHealthSource,
  type OAuthAccountHealth,
  type OAuthAccountHealthFields,
  type OAuthCliHealthReport,
  type OAuthHealthEntry,
  type OAuthHealthLabel,
} from "./health";
export {
  OAUTH_REFRESH_LOCK_WAIT_MS,
  peekAuthStore,
  peekOAuthRefreshIntent,
} from "./store";
import { codexAccountNamespaceProviderCollisionError } from "../codex/account-namespace-match";

const REFRESH_SKEW_MS = 60_000;
export interface OAuthAccessSnapshot {
  provider: string;
  accountId: string;
  generation: string;
  accessToken: string;
  /** Safe request-routing subset; refresh-only Kiro client secrets never leave the credential store. */
  kiro?: Pick<KiroOAuthMetadata, "profileArn" | "apiRegion" | "ssoRegion">;
}

const tokenRefreshes = new Map<string, Promise<OAuthAccessSnapshot>>();
const XAI_PERMANENT_FAILURE_TTL_MS = 30_000;
const permanentRefreshFailures = new Map<string, number>();
interface XaiRefreshDeps {
  intentLock?: ReturnType<typeof createOAuthRefreshIntentLock>;
  now?: () => number;
  afterPrePersistRead?: () => void | Promise<void>;
}
interface AnthropicRefreshDeps {
  intentLock?: ReturnType<typeof createOAuthRefreshIntentLock>;
  now?: () => number;
  afterPrePersistRead?: () => void | Promise<void>;
}
interface GenericRefreshDeps {
  intentLock?: ReturnType<typeof createOAuthRefreshIntentLock>;
  afterPrePersistRead?: () => void | Promise<void>;
}
function verdictKey(p: string, a: string, c: OAuthCredentials) {
  return `${p}\0${a}\0${credentialGeneration(c)}`;
}
function cached(p: string, a: string, c: OAuthCredentials, now: () => number) {
  const k = verdictKey(p, a, c),
    u = permanentRefreshFailures.get(k);
  if (u === undefined) return false;
  if (u <= now()) {
    permanentRefreshFailures.delete(k);
    return false;
  }
  return true;
}

export interface LoginOpts {
  forceLogin?: boolean;
  /** When set, persist into this account slot and require matching identity. */
  reauthAccountId?: string;
  /** Client-generated correlation id used to fence cancel/manual-code requests to this flow. */
  flowId?: string;
}

export interface LoginFlowLifecycle {
  /** Runs after background credential/config persistence settles, before status becomes done. */
  onSettled?: () => void | Promise<void>;
  /**
   * Serializes the short post-credential config commit with the owner's live
   * management writers. The browser/network part of login stays outside this
   * critical section; only the final load/upsert/save runs inside it.
   */
  withConfigWrite?: <T>(run: () => Promise<T> | T) => Promise<T>;
}

interface OAuthProviderDef {
  login(ctrl: OAuthController, opts?: LoginOpts): Promise<OAuthCredentials>;
  refresh(
    refreshToken: string,
    signal?: AbortSignal,
    credential?: OAuthCredentials,
  ): Promise<OAuthCredentials>;
  /** provider entry written into config.json on first login. */
  providerConfig: OcxProviderConfig;
  defaultModel: string;
  /**
   * Built-in proactive-refresh policy, risk-tiered by the provider's ToS exposure (devlog
   * 260703_oauth-multi-account-refresh-and-tos). A user's per-provider `config.providers[x].refreshPolicy`
   * overrides this. Default when unset here: "lazy-only".
   */
  defaultRefreshPolicy?: RefreshPolicy;
}

function oauthConfig(id: string): OcxProviderConfig {
  const config = deriveOAuthProviderConfig(id);
  if (!config) throw new Error(`OAuth provider missing from registry: ${id}`);
  return config;
}

function oauthDefaultModel(id: string): string {
  const model = deriveOAuthDefaultModel(id);
  if (!model)
    throw new Error(`OAuth provider missing default model in registry: ${id}`);
  return model;
}

export const OAUTH_PROVIDERS: Record<string, OAuthProviderDef> = {
  xai: {
    // forceLogin skips the local grok-cli import so a SECOND account can be chosen in the browser.
    login: (ctrl, opts) =>
      loginXai(ctrl, { importLocal: opts?.forceLogin ? "off" : "fallback" }),
    refresh: refreshXaiToken,
    providerConfig: oauthConfig("xai"),
    defaultModel: oauthDefaultModel("xai"),
  },
  anthropic: {
    login: (ctrl, opts) =>
      loginAnthropic(ctrl, {
        importLocal: opts?.forceLogin ? "off" : "fallback",
      }),
    refresh: refreshAnthropicToken,
    providerConfig: oauthConfig("anthropic"),
    defaultModel: oauthDefaultModel("anthropic"),
    // Anthropic actively server-side-blocks subscription OAuth outside its own clients (Feb 2026).
    // Never generate background refresh traffic for it — grade 20, highest ToS risk.
    defaultRefreshPolicy: "disabled",
  },
  kimi: {
    login: (ctrl) => loginKimi(ctrl),
    refresh: refreshKimiToken,
    providerConfig: oauthConfig("kimi"),
    defaultModel: oauthDefaultModel("kimi"),
  },
  kiro: {
    login: (ctrl, opts) => loginKiro(ctrl, { forceLogin: opts?.forceLogin }),
    refresh: (rt, signal, credential) =>
      refreshKiroToken(rt, signal, credential),
    providerConfig: oauthConfig("kiro"),
    defaultModel: oauthDefaultModel("kiro"),
  },
  "google-antigravity": {
    login: (ctrl, opts) =>
      loginAntigravity(ctrl, { forceAccountSelect: opts?.forceLogin === true }),
    refresh: refreshAntigravityToken,
    providerConfig: oauthConfig("google-antigravity"),
    defaultModel: oauthDefaultModel("google-antigravity"),
  },
  cursor: {
    // forceLogin (GUI "Add account" / reauth) opens the browser account picker so a second
    // Cursor identity can be appended under multiauth instead of refreshing the active row.
    login: (ctrl, opts) =>
      loginCursor(ctrl, { forceAccountSelect: opts?.forceLogin === true }),
    refresh: refreshCursorToken,
    providerConfig: oauthConfig("cursor"),
    defaultModel: oauthDefaultModel("cursor"),
  },
  "github-copilot": {
    login: (ctrl) => loginGithubCopilot(ctrl),
    refresh: (rt, signal) => refreshGithubCopilotToken(rt, signal),
    providerConfig: oauthConfig("github-copilot"),
    defaultModel: oauthDefaultModel("github-copilot"),
    // Unofficial Copilot bridge — keep proactive traffic lazy-only (no background guardian spam).
    defaultRefreshPolicy: "lazy-only",
  },
  chatgpt: {
    login: loginChatGPT,
    refresh: (rt) => refreshChatGPTToken(rt),
    providerConfig: {
      adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward" as const,
    },
    defaultModel: "gpt-5.4",
  },
};

export function isOAuthProvider(name: string): boolean {
  return name in OAUTH_PROVIDERS;
}

export function isPublicOAuthProvider(name: string): boolean {
  return name !== "chatgpt" && isOAuthProvider(name);
}

function isRefreshPolicy(value: unknown): value is RefreshPolicy {
  return value === "proactive" || value === "lazy-only" || value === "disabled";
}

/**
 * The effective proactive-refresh policy for a provider: the user's per-provider
 * `config.providers[provider].refreshPolicy` if set, else the provider def's risk-tiered default,
 * else "lazy-only". The guardian acts only when this resolves to "proactive".
 */
export function resolveRefreshPolicy(
  provider: string,
  config: OcxConfig,
): RefreshPolicy {
  const override = config.providers[provider]?.refreshPolicy;
  if (isRefreshPolicy(override)) return override;
  const def = OAUTH_PROVIDERS[provider];
  return def?.defaultRefreshPolicy ?? "lazy-only";
}

/** The discovered project id stored on an OAuth credential (Antigravity CCA), if any. */
export function getOAuthCredentialProjectId(
  provider: string,
): string | undefined {
  return getCredential(provider)?.projectId;
}

/** Allowlisted Copilot API origin from the active credential, if still valid. */
export function getOAuthCredentialApiBaseUrl(
  provider: string,
): string | undefined {
  return validateCopilotApiBaseUrl(getCredential(provider)?.apiBaseUrl);
}

/** Provider ids that support real OAuth login (drives the GUI's "Log in with …" buttons). */
export function listOAuthProviders(): string[] {
  return Object.keys(OAUTH_PROVIDERS).filter(isPublicOAuthProvider);
}

export class UnsupportedOAuthProviderError extends Error {
  constructor(provider: string) {
    super(`Unsupported OAuth provider in config: ${provider}`);
    this.name = "UnsupportedOAuthProviderError";
  }
}

export class OAuthLoginRequiredError extends Error {
  constructor(provider: string) {
    super(`Not logged in to ${provider}. Run: ocx login ${provider}`);
    this.name = "OAuthLoginRequiredError";
  }
}

/** Operator-owned seat expiry with auto-disable; not a re-login signal. */
export class OAuthAccountDisabledError extends Error {
  constructor(
    public readonly provider: string,
    public readonly accountId: string,
  ) {
    super(`${provider} account is expired and disabled`);
    this.name = "OAuthAccountDisabledError";
  }
}

function accessSnapshot(
  provider: string,
  accountId: string,
  cred: OAuthCredentials,
): OAuthAccessSnapshot {
  const storedKiroRouting = {
    ...(cred.kiro?.profileArn ? { profileArn: cred.kiro.profileArn } : {}),
    ...(cred.kiro?.apiRegion ? { apiRegion: cred.kiro.apiRegion } : {}),
    ...(cred.kiro?.ssoRegion ? { ssoRegion: cred.kiro.ssoRegion } : {}),
  };
  return {
    provider,
    accountId,
    generation: credentialGeneration(cred),
    accessToken: cred.access,
    // Stored account metadata remains authoritative. Metadata-less legacy/environment credentials
    // may use explicit environment routing, but never borrow the currently signed-in local CLI account.
    ...(provider === "kiro"
      ? {
          kiro:
            Object.keys(storedKiroRouting).length > 0
              ? storedKiroRouting
              : (environmentKiroRoutingMetadata() ?? {}),
        }
      : {}),
  };
}

async function resolveAccessSnapshotForAccount(
  provider: string,
  accountId: string,
  rejectedGeneration?: string,
): Promise<OAuthAccessSnapshot> {
  const def = OAUTH_PROVIDERS[provider];
  if (!def) throw new UnsupportedOAuthProviderError(provider);
  const account = getAccountSet(provider)?.accounts.find(
    (row) => row.id === accountId,
  );
  if (account && isAccountDisabledForRouting(account)) {
    throw new OAuthAccountDisabledError(provider, accountId);
  }
  const cred = getAccountCredential(provider, accountId);
  if (!cred) throw new OAuthLoginRequiredError(provider);
  const current = accessSnapshot(provider, accountId, cred);
  if (
    rejectedGeneration !== undefined &&
    current.generation !== rejectedGeneration
  )
    return current;
  if (
    rejectedGeneration === undefined &&
    cred.expires > Date.now() + REFRESH_SKEW_MS
  )
    return current;

  const key = `${provider}\u0000${accountId}`;
  const existing = tokenRefreshes.get(key);
  if (existing) {
    logOAuthEvent("OAuth refresh joined existing operation", {
      provider,
      accountId,
    });
    return existing;
  }

  const refresh = (async (): Promise<OAuthAccessSnapshot> => {
    const accessToken = await refreshAndPersistAccessToken(
      provider,
      accountId,
      def,
      cred,
    );
    const persisted = getAccountCredential(provider, accountId);
    if (!persisted) throw new OAuthLoginRequiredError(provider);
    if (persisted.access !== accessToken) {
      throw new Error(
        `OAuth refresh persisted an unexpected access token for ${provider}`,
      );
    }
    return accessSnapshot(provider, accountId, persisted);
  })().finally(() => {
    if (tokenRefreshes.get(key) === refresh) tokenRefreshes.delete(key);
  });
  tokenRefreshes.set(key, refresh);
  return refresh;
}

export async function getValidAccessTokenSnapshot(
  provider: string,
): Promise<OAuthAccessSnapshot> {
  // Latch/demote expired seats on the request path so a healthy same-provider sibling
  // succeeds even when account pools are off (GRO-1497).
  await applyExpiredAccountDisables();
  const set = getAccountSet(provider);
  if (!set) throw new OAuthLoginRequiredError(provider);
  return resolveAccessSnapshotForAccount(provider, set.activeAccountId);
}

/** Providers whose upstream-401 replay path may force a snapshot refresh. */
const FORCE_REFRESH_PROVIDERS = new Set(["xai", "github-copilot", "kiro"]);

export async function forceRefreshOAuthAccessSnapshot(
  rejected: OAuthAccessSnapshot,
): Promise<OAuthAccessSnapshot> {
  if (!FORCE_REFRESH_PROVIDERS.has(rejected.provider))
    throw new UnsupportedOAuthProviderError(rejected.provider);
  return resolveAccessSnapshotForAccount(
    rejected.provider,
    rejected.accountId,
    rejected.generation,
  );
}

/** Return a valid access token for the ACTIVE account, refreshing + persisting if expired. */
export async function getValidAccessToken(provider: string): Promise<string> {
  return (await getValidAccessTokenSnapshot(provider)).accessToken;
}

/**
 * Account-scoped token resolver (multiauth): refresh is single-flighted per
 * (provider, account), and the rotated credential is persisted for THAT account only —
 * a guardian refresh of a background account never switches the active account.
 */
export async function getValidAccessTokenForAccount(
  provider: string,
  accountId: string,
): Promise<string> {
  return (await resolveAccessSnapshotForAccount(provider, accountId))
    .accessToken;
}

/** Terminal refresh failures (revoked/rotated-away grants) — retrying cannot succeed. */
const GENERIC_TERMINAL_REFRESH_ERROR_CODES = [
  "invalid_grant",
  "refresh_token_reused",
  "revoked_token",
  "refresh_token_revoked",
  // GitHub Copilot refresh surfaces allowlisted OAuth codes (github-copilot.ts):
  "access_denied",
  "expired_token",
] as const;

function hasBareRevokedMachineCode(msg: string): boolean {
  // Some providers emit the machine code `revoked` without one of the longer
  // RFC aliases. Treat only structured/code positions as terminal; ordinary
  // prose such as "expired or revoked." must not mark a grant dead.
  return (
    /(?:^|[:=(,]\s*)revoked(?:$|\s*[:),])/.test(msg) ||
    /error\s*=\s*revoked(?:$|[,;&)\]])/.test(msg) ||
    /"error"\s*:\s*"revoked"/.test(msg)
  );
}

function isTerminalRefreshError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    hasBareRevokedMachineCode(msg) ||
    GENERIC_TERMINAL_REFRESH_ERROR_CODES.some((code) =>
      new RegExp(`(?:^|[^a-z0-9_])${code}(?:$|[^a-z0-9_])`).test(msg),
    )
  );
}
function terminal(error: unknown): boolean {
  if (error instanceof XaiTokenRequestError)
    return [
      "invalid_grant",
      "refresh_token_reused",
      "revoked",
      "revoked_token",
    ].includes(error.oauthError ?? "");
  if (error instanceof AnthropicTokenError)
    return (
      (error.httpStatus === 400 || error.httpStatus === 401) &&
      [
        "invalid_grant",
        "refresh_token_reused",
        "revoked",
        "revoked_token",
        "refresh_token_revoked",
      ].includes(error.oauthError ?? "")
    );
  if (error instanceof KiroTokenRefreshError)
    return (
      (error.httpStatus === 400 || error.httpStatus === 401) &&
      error.oauthError !== undefined
    );
  return isTerminalRefreshError(error);
}
function authoritative(
  stored: OAuthCredentials,
  active: boolean,
  now: () => number,
): OAuthCredentials {
  if (stored.source !== "local-cli") return stored;
  const disk = detectGrokCliToken();
  if (!disk) return stored;
  const allowed =
    isSameGrokIdentity(stored, disk) ||
    (active && !hasComparableGrokIdentity(stored, disk));
  return allowed &&
    shouldAdoptGrokGeneration(stored, disk, now(), REFRESH_SKEW_MS)
    ? disk
    : stored;
}
function merged(
  fresh: OAuthCredentials,
  previous: OAuthCredentials,
): OAuthCredentials {
  return {
    ...fresh,
    // RFC 6749 §6: a refresh response may omit refresh_token, in which case the previous one stays valid.
    ...(!fresh.refresh && previous.refresh
      ? { refresh: previous.refresh }
      : {}),
    source:
      previous.source === "local-cli"
        ? "oauth"
        : (fresh.source ?? previous.source ?? "oauth"),
    ...(fresh.projectId === undefined && previous.projectId
      ? { projectId: previous.projectId }
      : {}),
    ...(fresh.apiBaseUrl === undefined && previous.apiBaseUrl
      ? { apiBaseUrl: previous.apiBaseUrl }
      : {}),
    ...(fresh.email === undefined && previous.email
      ? { email: previous.email }
      : {}),
    ...(fresh.accountId === undefined && previous.accountId
      ? { accountId: previous.accountId }
      : {}),
    ...(fresh.kiro === undefined && previous.kiro
      ? { kiro: previous.kiro }
      : {}),
  };
}
export async function refreshXaiAccountWithLock(
  provider: string,
  accountId: string,
  def: OAuthProviderDef,
  callerCredential: OAuthCredentials,
  deps: XaiRefreshDeps = {},
): Promise<string> {
  const now = deps.now ?? Date.now;
  const guard = await (
    deps.intentLock ?? createOAuthRefreshIntentLock(provider, accountId)
  ).acquire();
  try {
    const stored = getAccountCredential(provider, accountId);
    if (!stored) throw new OAuthLoginRequiredError(provider);
    const active = getAccountSet(provider)?.activeAccountId === accountId,
      candidate = authoritative(stored, active, now);
    if (
      credentialGeneration(candidate) !==
        credentialGeneration(callerCredential) &&
      candidate.expires > now() + REFRESH_SKEW_MS
    ) {
      if (credentialGeneration(candidate) !== credentialGeneration(stored)) {
        const o = await mergeAccountCredential(provider, accountId, candidate, {
          expectedGeneration: credentialGeneration(stored),
          afterPrePersistRead: deps.afterPrePersistRead,
        });
        if (o.superseded) {
          if (o.stored.expires > now() + REFRESH_SKEW_MS)
            return o.stored.access;
          throw new OAuthLoginRequiredError(provider);
        }
      }
      return candidate.access;
    }
    if (cached(provider, accountId, candidate, now))
      throw new OAuthLoginRequiredError(provider);
    const generation = credentialGeneration(candidate);
    try {
      const fresh = merged(await def.refresh(candidate.refresh), candidate);
      const o = await mergeAccountCredential(provider, accountId, fresh, {
        expectedGeneration: generation,
        afterPrePersistRead: deps.afterPrePersistRead,
      });
      if (o.superseded) {
        if (o.stored.expires > now() + REFRESH_SKEW_MS) return o.stored.access;
        throw new OAuthLoginRequiredError(provider);
      }
      permanentRefreshFailures.delete(
        verdictKey(provider, accountId, candidate),
      );
      if (candidate.source === "local-cli")
        console.warn(XAI_LOCAL_CLI_DETACH_WARNING);
      return fresh.access;
    } catch (error) {
      if (!terminal(error)) throw error;
      permanentRefreshFailures.set(
        verdictKey(provider, accountId, candidate),
        now() + XAI_PERMANENT_FAILURE_TTL_MS,
      );
      await markAccountNeedsReauthIfGeneration(provider, accountId, generation);
      throw new OAuthLoginRequiredError(provider);
    }
  } finally {
    guard.release();
  }
}

function newerClaudeCredential(
  stored: OAuthCredentials,
  now: number,
): OAuthCredentials | undefined {
  if (stored.source !== "local-cli") return undefined;
  const disk = detectClaudeCodeToken();
  if (!disk || disk.expires <= now + REFRESH_SKEW_MS) return undefined;
  return credentialGeneration(disk) !== credentialGeneration(stored)
    ? disk
    : undefined;
}

export async function refreshAnthropicAccountWithLock(
  provider: string,
  accountId: string,
  def: OAuthProviderDef,
  callerCredential: OAuthCredentials,
  deps: AnthropicRefreshDeps = {},
): Promise<string> {
  const now = deps.now ?? Date.now;
  const guard = await (
    deps.intentLock ?? createOAuthRefreshIntentLock(provider, accountId)
  ).acquire();
  try {
    const stored = getAccountCredential(provider, accountId);
    if (!stored) throw new OAuthLoginRequiredError(provider);
    const account = getAccountSet(provider)?.accounts.find(
      (candidate) => candidate.id === accountId,
    );
    const generation = credentialGeneration(stored);
    const pendingIntent = readOAuthRefreshIntent(provider, accountId);
    const disk = newerClaudeCredential(stored, now());
    if (disk) {
      const outcome = await mergeAccountCredential(provider, accountId, disk, {
        expectedGeneration: credentialGeneration(stored),
        afterPrePersistRead: deps.afterPrePersistRead,
      });
      if (outcome.superseded) {
        if (pendingIntent)
          clearOAuthRefreshIntent(
            provider,
            accountId,
            pendingIntent.generation,
          );
        if (outcome.stored.expires > now() + REFRESH_SKEW_MS)
          return outcome.stored.access;
        throw new OAuthLoginRequiredError(provider);
      }
      if (pendingIntent)
        clearOAuthRefreshIntent(provider, accountId, pendingIntent.generation);
      return disk.access;
    }
    if (pendingIntent?.uncertain || pendingIntent?.generation === generation) {
      await markAccountNeedsReauthIfGeneration(provider, accountId, generation);
      throw new OAuthLoginRequiredError(provider);
    }
    if (pendingIntent)
      clearOAuthRefreshIntent(provider, accountId, pendingIntent.generation);
    if (account?.needsReauth) {
      throw new OAuthLoginRequiredError(provider);
    }
    if (
      credentialGeneration(stored) !== credentialGeneration(callerCredential) &&
      stored.expires > now() + REFRESH_SKEW_MS
    ) {
      return stored.access;
    }

    try {
      writeOAuthRefreshIntent(provider, accountId, generation, now());
      const fresh = merged(await def.refresh(stored.refresh), stored);
      const outcome = await mergeAccountCredential(provider, accountId, fresh, {
        expectedGeneration: generation,
        afterPrePersistRead: deps.afterPrePersistRead,
      });
      if (outcome.superseded) {
        clearOAuthRefreshIntent(provider, accountId, generation);
        if (outcome.stored.expires > now() + REFRESH_SKEW_MS)
          return outcome.stored.access;
        throw new OAuthLoginRequiredError(provider);
      }
      clearOAuthRefreshIntent(provider, accountId, generation);
      return fresh.access;
    } catch (error) {
      if (!terminal(error)) throw error;
      await markAccountNeedsReauthIfGeneration(provider, accountId, generation);
      clearOAuthRefreshIntent(provider, accountId, generation);
      throw new OAuthLoginRequiredError(provider);
    }
  } finally {
    guard.release();
  }
}

export async function refreshGenericAccountWithLock(
  provider: string,
  accountId: string,
  def: OAuthProviderDef,
  callerCredential: OAuthCredentials,
  deps: GenericRefreshDeps = {},
): Promise<string> {
  logOAuthEvent("OAuth refresh started", { provider, accountId });
  const guard = await (
    deps.intentLock ?? createOAuthRefreshIntentLock(provider, accountId)
  ).acquire();
  try {
    const stored = getAccountCredential(provider, accountId);
    if (!stored) throw new OAuthLoginRequiredError(provider);
    const account = getAccountSet(provider)?.accounts.find(
      (candidate) => candidate.id === accountId,
    );
    if (account?.needsReauth) {
      throw new OAuthLoginRequiredError(provider);
    }
    if (
      credentialGeneration(stored) !== credentialGeneration(callerCredential) &&
      stored.expires > Date.now() + REFRESH_SKEW_MS
    ) {
      logOAuthEvent("OAuth refresh joined existing operation", {
        provider,
        accountId,
      });
      return stored.access;
    }
    const generation = credentialGeneration(stored);
    try {
      const fresh = merged(
        await def.refresh(stored.refresh, undefined, stored),
        stored,
      );
      const outcome = await mergeAccountCredential(provider, accountId, fresh, {
        expectedGeneration: generation,
        afterPrePersistRead: deps.afterPrePersistRead,
      });
      if (outcome.superseded) {
        if (outcome.stored.expires > Date.now() + REFRESH_SKEW_MS)
          return outcome.stored.access;
        throw new OAuthLoginRequiredError(provider);
      }
      logOAuthEvent("OAuth credentials rotated and persisted", {
        provider,
        accountId,
      });
      return fresh.access;
    } catch (error) {
      if (!terminal(error)) throw error;
      await markAccountNeedsReauthIfGeneration(provider, accountId, generation);
      throw new OAuthLoginRequiredError(provider);
    }
  } finally {
    guard.release();
  }
}

async function refreshAndPersistAccessToken(
  provider: string,
  accountId: string,
  def: OAuthProviderDef,
  cred: OAuthCredentials,
): Promise<string> {
  if (provider === "xai")
    return refreshXaiAccountWithLock(provider, accountId, def, cred);
  if (provider === "anthropic")
    return refreshAnthropicAccountWithLock(provider, accountId, def, cred);
  return refreshGenericAccountWithLock(provider, accountId, def, cred);
}

/**
 * Shared bearer-token resolver for /models listing — used by BOTH server.ts:fetchAllModels and
 * codex-catalog.ts:fetchProviderModels so OAuth providers' models are listed once logged in.
 * Returns undefined for forward-mode or oauth-not-logged-in (caller skips).
 */
export async function resolveModelsAuthToken(
  name: string,
  prov: OcxProviderConfig,
): Promise<string | undefined> {
  if (prov.authMode === "forward") return undefined;
  if (prov.authMode === "oauth") {
    try {
      return await getValidAccessToken(name);
    } catch {
      return undefined;
    }
  }
  const credentialRef = prov.credentialRef?.trim();
  if (credentialRef) {
    try {
      const resolved =
        await globalProviderCredentialResolver.resolveCredentialRef(
          credentialRef,
        );
      return resolved.apiKey;
    } catch {
      return undefined;
    }
  }
  return resolveEnvValue(prov.apiKey);
}

function modelDiscoveryTransportSeed(
  providerName: string,
  prov: OcxProviderConfig,
): OcxProviderConfig {
  const entry = getProviderRegistryEntry(providerName);
  if (
    prov.authMode !== "oauth" ||
    entry?.authKind !== "oauth" ||
    entry.allowBaseUrlOverride === true ||
    /\{[^}]*\}/.test(entry.baseUrl) ||
    !providerMatchesRegistryTransport(providerName, prov)
  ) {
    return prov;
  }
  // Normal routing pins fixed OAuth presets before adapter-specific transport resolution.
  // Discovery must do the same so a stale or modified config baseUrl never receives a token.
  return { ...prov, adapter: entry.adapter, baseUrl: entry.baseUrl };
}

/**
 * Provider-correct `GET /models` request (URL + headers), so both model-listing paths fetch the
 * LIVE catalog correctly per adapter. Anthropic is the special case: its endpoint is `/v1/models`
 * (not `/models`), it needs `anthropic-version`, and it authenticates with `x-api-key` by default
 * (or `Authorization: Bearer` when `apiKeyTransport = "bearer"`), plus the OAuth beta for oauth
 * mode — not a bare Bearer. Google (ai-studio mode)
 * is the other special case: `x-goog-api-key` + `/v1beta/models`, returning `{ models: [{ name }] }`.
 * Registry `modelDiscovery` (envelopeKeys/idField/idStripPrefix) maps that shape into catalog ids.
 * Everyone else uses the OpenAI-style `/models` + Bearer with a `{ data: [{ id, owned_by? }] }`
 * response.
 */
export function buildModelsRequest(
  prov: OcxProviderConfig,
  apiKey: string | undefined,
  providerName = "",
): { url: string; headers: Record<string, string> } {
  const transportSeed = modelDiscoveryTransportSeed(providerName, prov);
  const effectiveProvider = resolveProviderTransport(
    providerName,
    transportSeed,
    undefined,
    providerName === "github-copilot"
      ? getOAuthCredentialApiBaseUrl(providerName)
      : undefined,
  );
  const headers: Record<string, string> = {
    ...(effectiveProvider.headers ?? {}),
  };
  const discoveryUrl = (defaultUrl: string): string =>
    resolveProviderModelDiscoveryUrl(
      providerName,
      prov,
      effectiveProvider.baseUrl,
      defaultUrl,
    );
  if (effectiveGoogleMode(providerName, effectiveProvider) === "ai-studio") {
    // Generative Language API: API key goes in x-goog-api-key (never Authorization: Bearer),
    // models live under /v1beta (v1 misses preview models), and pageSize maxes at 1000 —
    // enough to list everything without a pageToken loop. Vertex/antigravity keep the
    // generic branch (they fall back to their static model lists).
    if (apiKey) headers["x-goog-api-key"] = apiKey;
    return {
      url: discoveryUrl(
        `${effectiveProvider.baseUrl}/v1beta/models?pageSize=1000`,
      ),
      headers,
    };
  }
  if (effectiveProvider.adapter === "anthropic") {
    const base = effectiveProvider.baseUrl.replace(/\/v1\/?$/, "");
    headers["anthropic-version"] = "2023-06-01";
    if (effectiveProvider.authMode === "oauth") {
      headers["anthropic-beta"] = ANTHROPIC_OAUTH_BETA;
      if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
    } else if (apiKey) {
      if (effectiveProvider.apiKeyTransport === "bearer")
        headers["Authorization"] = `Bearer ${apiKey}`;
      else headers["x-api-key"] = apiKey;
    }
    return { url: discoveryUrl(`${base}/v1/models?limit=1000`), headers };
  }
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
  return { url: discoveryUrl(`${effectiveProvider.baseUrl}/models`), headers };
}

/**
 * Refresh OAuth-managed provider presets (`models`, `noReasoningModels`, and a stale `defaultModel`)
 * from the registry so a proxy update that revises a provider's models — e.g. dropping deprecated
 * Claude snapshots or adding a new grok endpoint not in the live `/models` — reaches EXISTING
 * configs on the next `ocx start`, instead of only fresh installs. The live `/models` fetch stays
 * the primary source; this keeps the static fallback (and models-not-in-/models) current.
 *
 * Only touches providers that are registry-managed AND still `authMode: "oauth"`, and only the
 * preset fields (never apiKey/baseUrl/user toggles). Persists + returns true when anything changed.
 */
function cloneProviderField(value: unknown): unknown {
  if (Array.isArray(value)) return [...value];
  if (value && typeof value === "object")
    return JSON.parse(JSON.stringify(value));
  return value;
}

const OAUTH_RECONCILE_FIELDS: (keyof OcxProviderConfig)[] = [
  "models",
  "contextWindow",
  "modelContextWindows",
  "defaultMaxOutputTokens",
  "modelMaxOutputTokens",
  "modelInputModalities",
  "noReasoningModels",
  "noVisionModels",
  "reasoningEfforts",
  "modelReasoningEfforts",
  "reasoningEffortMap",
  "modelReasoningEffortMap",
  "noTemperatureModels",
  "noTopPModels",
  "noPenaltyModels",
  "autoToolChoiceOnlyModels",
  "preserveReasoningContentModels",
];

export function reconcileOAuthProviders(config: OcxConfig): boolean {
  let changed = false;
  for (const [name, prov] of Object.entries(config.providers)) {
    const def = OAUTH_PROVIDERS[name];
    if (!def || prov.authMode !== "oauth") continue;
    const preset = def.providerConfig;
    for (const field of OAUTH_RECONCILE_FIELDS) {
      if (JSON.stringify(prov[field]) === JSON.stringify(preset[field]))
        continue;
      if (preset[field] !== undefined) {
        prov[field] = cloneProviderField(preset[field]) as never;
      } else {
        delete prov[field];
      }
      changed = true;
    }
    // Heal a defaultModel that no longer exists in the refreshed list (e.g. a deprecated snapshot).
    if (
      prov.defaultModel &&
      preset.defaultModel &&
      !(prov.models ?? []).includes(prov.defaultModel)
    ) {
      prov.defaultModel = preset.defaultModel;
      changed = true;
    }
  }
  if (changed) saveConfig(config);
  return changed;
}

/** Runtime guards: provider config is intentionally passthrough, so persisted fields may be malformed. */
function preservableApiKeyPool(
  value: unknown,
): NonNullable<OcxProviderConfig["apiKeyPool"]> | undefined {
  if (!Array.isArray(value)) return undefined;
  const pool: NonNullable<OcxProviderConfig["apiKeyPool"]> = [];
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const entry of value as unknown[]) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const candidate = entry as Record<string, unknown>;
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    const key = sanitizeApiKeyValue(candidate.key);
    if (!id || !key || ids.has(id) || keys.has(key)) continue;
    const label =
      typeof candidate.label === "string" ? candidate.label : undefined;
    const addedAt =
      typeof candidate.addedAt === "number" &&
      Number.isFinite(candidate.addedAt)
        ? candidate.addedAt
        : undefined;
    ids.add(id);
    keys.add(key);
    pool.push({
      id,
      key,
      ...(label !== undefined ? { label } : {}),
      ...(addedAt !== undefined ? { addedAt } : {}),
    });
  }
  // `apiKey` remains the routing source of truth. Keep valid alternate slots even when a
  // hand-edited config left the pool out of sync, rather than deleting usable credentials.
  return pool.length > 0 ? pool : undefined;
}

/**
 * Add/refresh an OAuth provider's config entry on a config object (does not persist).
 *
 * Providers whose registry entry sets `allowKeyAuthOverride` (xai, github-copilot) can be
 * billed through a stored API key instead of the OAuth login (router.ts honors
 * `authMode: "key"` for them). A blind preset overwrite here deletes `apiKey`/`apiKeyPool`
 * on every OAuth login, silently destroying the stored key and forcing a re-paste — and it
 * flips billing back to the subscription without the user asking. Carry the key fields over
 * and keep key billing while usable key material remains and the user was not explicitly on
 * oauth. If the final key was removed and only the old key mode remains, let the OAuth
 * preset restore `authMode: "oauth"` so the newly saved OAuth credential can be used.
 *
 * After preservation, `apiKey` always has exactly one matching pool entry (inserting via the
 * same content-derived id as the API-key manager when the active key was missing from the
 * pool). Key mode reflects stored user intent (explicit `"key"` or omitted mode with safe
 * key material) — never whether the login CLI process can resolve an env reference. Env-backed
 * availability is decided at proxy routing time in `router.ts`.
 */
export function upsertOAuthProvider(config: OcxConfig, provider: string): void {
  if (provider === "chatgpt") return;
  const def = OAUTH_PROVIDERS[provider];
  if (!def) return;
  const namespaceCollision = codexAccountNamespaceProviderCollisionError(
    config.codexAccountNamespaces,
    provider,
  );
  if (namespaceCollision) throw new Error(namespaceCollision);
  const existing = config.providers[provider];
  const next: OcxProviderConfig = { ...def.providerConfig };
  if (
    existing &&
    getProviderRegistryEntry(provider)?.allowKeyAuthOverride === true
  ) {
    // Shared sanitizeApiKeyValue trim / no-CRLF checks from api-key pool writes.
    let storedApiKey = sanitizeApiKeyValue(existing.apiKey);
    const storedApiKeyPool = preservableApiKeyPool(existing.apiKeyPool);
    // Unsafe/blank active key with a usable pool: promote the first safe pool entry so
    // key billing keeps working instead of falling back to oauth while pool keys remain.
    if (
      storedApiKey === undefined &&
      storedApiKeyPool &&
      storedApiKeyPool.length > 0
    ) {
      storedApiKey = storedApiKeyPool[0]!.key;
    }
    if (storedApiKey !== undefined) {
      const pool = storedApiKeyPool ? [...storedApiKeyPool] : [];
      // Keep routing and listProviderApiKeys in sync: never leave a hidden active key that
      // is absent from the pool (listing would fall back to pool[0] as "active").
      if (!pool.some((entry) => entry.key === storedApiKey)) {
        pool.push({ id: apiKeyPoolEntryId(storedApiKey), key: storedApiKey });
      }
      next.apiKey = storedApiKey;
      next.apiKeyPool = pool;
      const previousModeAllowsKey =
        existing.authMode === "key" || existing.authMode === undefined;
      if (previousModeAllowsKey) next.authMode = "key";
    }
  }
  config.providers[provider] = next;
}

interface RunLoginDeps {
  saveCredential?: typeof saveCredential;
  saveAccountCredential?: typeof saveAccountCredential;
  loadConfig?: typeof loadConfig;
  saveConfig?: typeof saveConfig;
  settleKiroLoginTransaction?: typeof settleKiroLoginTransaction;
  rollbackNewAccountWrite?: typeof rollbackNewAccountWrite;
  withConfigWrite?: <T>(run: () => Promise<T> | T) => Promise<T>;
}

/** Roll back only accounts created by this forced login, preserving concurrent refreshes of others. */
async function rollbackForcedKiroAccountWrite(
  provider: string,
  previousActiveId: string | undefined,
  previousAccountIds: ReadonlySet<string>,
  writtenAccountId: Parameters<typeof rollbackNewAccountWrite>[1],
  deps: Pick<RunLoginDeps, "rollbackNewAccountWrite">,
): Promise<void> {
  await (deps.rollbackNewAccountWrite ?? rollbackNewAccountWrite)(
    provider,
    writtenAccountId,
    previousAccountIds,
    previousActiveId,
  );
}

/** Run the login flow, persist the credential + upsert the provider entry to disk, return cred. */
export async function runLogin(
  provider: string,
  ctrl: OAuthController,
  opts?: LoginOpts,
  deps: RunLoginDeps = {},
): Promise<OAuthCredentials> {
  const def = OAUTH_PROVIDERS[provider];
  if (!def) throw new UnsupportedOAuthProviderError(provider);
  const loadLatestConfig = deps.loadConfig ?? loadConfig;
  const saveLatestConfig = deps.saveConfig ?? saveConfig;
  if (provider !== "chatgpt") {
    const preflightConfig = loadLatestConfig();
    const namespaceCollision = codexAccountNamespaceProviderCollisionError(
      preflightConfig.codexAccountNamespaces,
      provider,
    );
    if (namespaceCollision) throw new Error(namespaceCollision);
  }
  // loginKiro keys its pending CLI-session transaction by object identity. Keep this exact object
  // for settlement even when source normalization below creates a derived credential object.
  const shouldRollbackKiroAccounts =
    provider === "kiro" && opts?.forceLogin === true;
  let previousKiroActiveId: string | undefined;
  let previousKiroAccountIds = new Set<string>();
  let forcedKiroWrittenAccountId: Parameters<typeof rollbackNewAccountWrite>[1];
  const settleKiroTransaction =
    deps.settleKiroLoginTransaction ?? settleKiroLoginTransaction;
  let loginTransactionGuard: { release(): void } | null = null;
  let externalKiroTransactionGuard: { release(): void } | null = null;
  let successSettlementStarted = false;
  let rawCred: OAuthCredentials | undefined;
  let cred: OAuthCredentials | undefined;
  try {
    if (ctrl.signal?.aborted) throw new Error("Login cancelled");
    if (provider === "kiro") {
      // Kiro imports/mutates the shared user-level CLI session before OCX
      // persistence starts. Serialize that external resource independently of
      // OPENCODEX_HOME, then nest the config/auth-store transaction lock.
      externalKiroTransactionGuard =
        await createKiroCliSessionTransactionLock().acquire();
      loginTransactionGuard =
        await createOAuthLoginTransactionLock(provider).acquire();
    }
    rawCred = await def.login(ctrl, opts);
    cred = rawCred.source ? rawCred : { ...rawCred, source: "oauth" };
    if (ctrl.signal?.aborted) throw new Error("Login cancelled");
    if (provider !== "chatgpt" && loginTransactionGuard === null) {
      loginTransactionGuard =
        await createOAuthLoginTransactionLock(provider).acquire();
    }
    if (shouldRollbackKiroAccounts) {
      // Rollback state is valid only after serialization; a pre-lock snapshot can already be stale.
      const previousKiroAccounts = getAccountSet(provider);
      previousKiroActiveId = previousKiroAccounts?.activeAccountId;
      previousKiroAccountIds = new Set(
        previousKiroAccounts?.accounts.map((account) => account.id) ?? [],
      );
    }
    // Validate the provider row before credential persistence. A namespace claimed during the
    // credential write is handled again below before the latest row is re-upserted.
    if (provider !== "chatgpt") {
      const preCommitConfig = loadLatestConfig();
      upsertOAuthProvider(preCommitConfig, provider);
    }
    let accountCountBeforeWrite: number | null = null;
    if (opts?.reauthAccountId) {
      const existing = getAccountCredential(provider, opts.reauthAccountId);
      if (!existing)
        throw new Error(`Unknown account for reauth: ${opts.reauthAccountId}`);
      if (!existing.accountId && !existing.email) {
        throw new Error(
          "Could not verify signed-in account identity for reauth.",
        );
      }
      const identityMatches =
        existing.accountId && cred.accountId
          ? existing.accountId === cred.accountId
          : existing.email && cred.email
            ? existing.email.toLowerCase() === cred.email.toLowerCase()
            : false;
      if (!identityMatches) {
        throw new Error(
          "Signed-in account does not match the selected account. Sign in with the same account.",
        );
      }
      await (deps.saveAccountCredential ?? saveAccountCredential)(
        provider,
        opts.reauthAccountId,
        cred,
        { signal: ctrl.signal, writeKind: "login" },
      );
    } else {
      accountCountBeforeWrite = getAccountSet(provider)?.accounts.length ?? 0;
      const writtenAccount = await (deps.saveCredential ?? saveCredential)(
        provider,
        cred,
        {
          preserveIdentityless:
            provider === "kiro" && opts?.forceLogin === true,
          signal: ctrl.signal,
        },
      );
      if (shouldRollbackKiroAccounts) {
        forcedKiroWrittenAccountId = writtenAccount || undefined;
      }
    }
    if (provider !== "chatgpt") {
      const withConfigWrite =
        deps.withConfigWrite ?? (<T>(run: () => Promise<T> | T) => run());
      await withConfigWrite(async () => {
        // Re-run against post-credential state so same-provider API-key additions, removals,
        // and active-key switches survive. A late namespace claim wins over provider creation.
        const latestConfig = loadLatestConfig();
        if (accountCountBeforeWrite !== null) {
          autoEnableOAuthAccountPoolOnSecondAccount(
            latestConfig,
            provider,
            accountCountBeforeWrite,
          );
        }
        const lateCollision = codexAccountNamespaceProviderCollisionError(
          latestConfig.codexAccountNamespaces,
          provider,
        );
        if (lateCollision) {
          const persistenceOutcome = shouldRollbackKiroAccounts
            ? `Any login-owned account write for "${provider}" will be rolled back`
            : `The credential for "${provider}" was saved`;
          throw new Error(
            `${lateCollision}. ${persistenceOutcome}, but the provider entry was not written. ` +
              "Rename the account selector, then re-run the login.",
          );
        }
        upsertOAuthProvider(latestConfig, provider);
        saveLatestConfig(latestConfig);
      });
    }
    successSettlementStarted = true;
    try {
      settleKiroTransaction(rawCred, true);
    } catch (settlementError) {
      throw new Error(
        "Kiro login persistence succeeded, but cleanup of the CLI recovery transaction failed. Remove the stale Kiro recovery data before another forced login.",
        { cause: settlementError },
      );
    }
  } catch (error) {
    const errors: unknown[] = [error];
    let rollbackFailed = false;
    let restoreFailed = false;
    if (shouldRollbackKiroAccounts && !successSettlementStarted) {
      try {
        await rollbackForcedKiroAccountWrite(
          provider,
          previousKiroActiveId,
          previousKiroAccountIds,
          forcedKiroWrittenAccountId,
          deps,
        );
      } catch (rollbackError) {
        rollbackFailed = true;
        errors.push(rollbackError);
      }
    }
    if (rawCred && !successSettlementStarted) {
      try {
        settleKiroTransaction(rawCred, false);
      } catch (restoreError) {
        restoreFailed = true;
        errors.push(restoreError);
      }
    }
    if (errors.length > 1) {
      const compensationFailures = [
        rollbackFailed
          ? "the forced Kiro account write could not be rolled back"
          : undefined,
        restoreFailed
          ? "the previous Kiro CLI session could not be restored"
          : undefined,
      ].filter((part): part is string => part !== undefined);
      throw new AggregateError(
        errors,
        `Kiro login persistence failed; additionally, ${compensationFailures.join(" and ")}.`,
      );
    }
    throw error;
  } finally {
    loginTransactionGuard?.release();
    externalKiroTransactionGuard?.release();
  }
  if (!rawCred || !cred) {
    throw new Error("OAuth login finished without a credential");
  }
  if (provider !== "chatgpt") {
    try {
      const { clearAccountQuotaCache, clearProviderQuotaCache } =
        await import("../providers/quota");
      clearProviderQuotaCache();
      clearAccountQuotaCache(provider);
    } catch {
      // Quota module may be unavailable in tightly scoped unit tests.
    }
  }
  return cred;
}

/**
 * GUI async login: start the flow, return the auth URL EARLY (the flow keeps running in the
 * background until the callback server captures the redirect), with a concurrency guard and an
 * error surfaced via getLoginStatus().
 *
 * Manual fallback: when the browser cannot reach the loopback callback (remote GUI, SSH, blocked
 * localhost), the GUI can POST the final redirect URL or authorization code via
 * submitManualLoginCode(), which feeds OAuthController.onManualCodeInput.
 */
interface LoginState {
  error?: string;
  done: boolean;
  flowId?: string;
}

const loginState = new Map<string, LoginState>();
const loginAbort = new Map<string, AbortController>();
const cancelledLoginFlows = new Map<string, Set<string>>();
const CANCELLED_LOGIN_FLOW_TOMBSTONE_LIMIT = 16;

/** Pending paste for a login in progress: either a waiter or a stashed early submission. */
interface ManualCodeSlot {
  pendingInput?: string;
  resolve?: (value: string) => void;
  /** Registered by the callback flow so submits can validate state synchronously. */
  expectedState?: string;
}
const loginManual = new Map<string, ManualCodeSlot>();

function clearManualCodeSlot(provider: string): void {
  loginManual.delete(provider);
}

function ensureManualCodeSlot(provider: string): ManualCodeSlot {
  let slot = loginManual.get(provider);
  if (!slot) {
    slot = {};
    loginManual.set(provider, slot);
  }
  return slot;
}

/** Wait for a GUI/CLI paste of the OAuth redirect URL or code (or return a stashed early submit). */
function waitForManualLoginCode(
  provider: string,
  signal: AbortSignal,
  expectedState?: string,
): Promise<string> {
  if (signal.aborted) {
    return Promise.reject(
      new Error(`OAuth callback cancelled: ${signal.reason}`),
    );
  }
  const slot = ensureManualCodeSlot(provider);
  if (expectedState !== undefined) slot.expectedState = expectedState;
  if (slot.pendingInput !== undefined) {
    const value = slot.pendingInput;
    slot.pendingInput = undefined;
    return Promise.resolve(value);
  }
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => {
      if (slot.resolve === resolve) slot.resolve = undefined;
      reject(new Error(`OAuth callback cancelled: ${signal.reason}`));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    slot.resolve = (value: string) => {
      signal.removeEventListener("abort", onAbort);
      if (slot.resolve === resolve) slot.resolve = undefined;
      resolve(value);
    };
  });
}

/**
 * Feed a pasted redirect URL or authorization code into an in-progress GUI login.
 * Returns ok:false when no login is waiting (or input is empty). Invalid pastes are accepted
 * here and re-prompted by the OAuth callback loop if they cannot be parsed / fail state checks.
 */
export function submitManualLoginCode(
  provider: string,
  input: string,
  flowId?: string,
): { ok: true } | { ok: false; error: string } {
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, error: "empty code" };
  const st = loginState.get(provider);
  if (!st || st.done) return { ok: false, error: "no login in progress" };
  if (flowId && st.flowId !== flowId) {
    return { ok: false, error: "stale login flow" };
  }
  const slot = ensureManualCodeSlot(provider);
  // Synchronous validation (validated request/ack): reject un-parseable input and
  // authorization responses (url/query kind) whose state is missing or mismatched
  // once the flow has registered its expected state. Raw codes stay in-session-PKCE
  // protected. Early posts (flow not yet waiting, no expectedState) are stashed and
  // re-validated by the callback loop.
  const validated = validateManualCallbackInput(trimmed, slot.expectedState);
  if (!validated.ok) return { ok: false, error: validated.error };
  if (slot.resolve) {
    const resolve = slot.resolve;
    slot.resolve = undefined;
    resolve(trimmed);
  } else {
    // Race: GUI may POST before the flow reaches onManualCodeInput — stash for the waiter.
    slot.pendingInput = trimmed;
  }
  return { ok: true };
}

export interface OAuthAccountSummary {
  id: string;
  alias?: string;
  email?: string;
  active: boolean;
  needsReauth?: boolean;
  expiresAt?: number;
  accountExpiresAt?: number;
  autoDisableOnExpiry?: boolean;
  disabledByExpiry?: boolean;
}

export function getLoginStatus(provider: string): {
  loggedIn: boolean;
  email?: string;
  source?: OAuthCredentials["source"];
  error?: string;
  done: boolean;
  activeAccountId?: string;
  accounts?: OAuthAccountSummary[];
} {
  const cred = getCredential(provider);
  const st = loginState.get(provider);
  const set = getAccountSet(provider);
  const accounts: OAuthAccountSummary[] | undefined = set?.accounts.map(
    (a) => ({
      id: a.id,
      ...(a.alias ? { alias: a.alias } : {}),
      email: maskEmail(a.credential.email) ?? undefined,
      active: a.id === set.activeAccountId,
      ...(a.needsReauth ? { needsReauth: true } : {}),
      expiresAt: a.credential.expires,
      ...(typeof a.accountExpiresAt === "number"
        ? { accountExpiresAt: a.accountExpiresAt }
        : {}),
      ...(a.autoDisableOnExpiry ? { autoDisableOnExpiry: true } : {}),
      ...(a.disabledByExpiry ? { disabledByExpiry: true } : {}),
    }),
  );
  return {
    loggedIn: !!cred,
    email: maskEmail(cred?.email) ?? undefined,
    source: cred?.source,
    error: st?.error,
    done: st?.done ?? false,
    ...(set ? { activeAccountId: set.activeAccountId, accounts } : {}),
  };
}

/** Token-safe per-provider login state for the CLI `ocx status` logins section (no tokens, masked email). */
export function oauthLoginSummary(): Array<{
  provider: string;
  loggedIn: boolean;
  email?: string;
}> {
  return listOAuthProviders().map((provider) => {
    const status = getLoginStatus(provider);
    return {
      provider,
      loggedIn: status.loggedIn,
      ...(status.email ? { email: status.email } : {}),
    };
  });
}

export function clearLoginState(provider: string): void {
  loginAbort.get(provider)?.abort("cleared");
  loginAbort.delete(provider);
  clearManualCodeSlot(provider);
  loginState.delete(provider);
}

export function cancelLoginFlow(provider: string, flowId?: string): boolean {
  const ctrl = loginAbort.get(provider);
  const existing = loginState.get(provider);
  if (flowId && existing?.flowId !== flowId) {
    // A start request carrying this id can still be in flight behind its cancel.
    // Remember only the not-yet/terminal-flow case; never tombstone a different active login.
    if (!existing || existing.done) {
      let tombstones = cancelledLoginFlows.get(provider);
      if (!tombstones) {
        tombstones = new Set();
        cancelledLoginFlows.set(provider, tombstones);
      }
      tombstones.add(flowId);
      if (tombstones.size > CANCELLED_LOGIN_FLOW_TOMBSTONE_LIMIT) {
        const oldest = tombstones.values().next().value;
        if (oldest !== undefined) tombstones.delete(oldest);
      }
    }
    return false;
  }
  if (!ctrl && (!existing || existing.done)) return false;
  ctrl?.abort("cancelled");
  loginAbort.delete(provider);
  clearManualCodeSlot(provider);
  loginState.set(provider, {
    done: true,
    error: "Login cancelled",
    ...(existing?.flowId ? { flowId: existing.flowId } : {}),
  });
  return true;
}

export async function startLoginFlow(
  provider: string,
  opts?: LoginOpts,
  lifecycle?: LoginFlowLifecycle,
): Promise<{
  url: string;
  instructions?: string;
  deviceCode?: string;
  flowId: string;
}> {
  const def = OAUTH_PROVIDERS[provider];
  if (!def) throw new UnsupportedOAuthProviderError(provider);
  const flowId =
    typeof opts?.flowId === "string" && opts.flowId.trim()
      ? opts.flowId.trim()
      : crypto.randomUUID();
  const existing = loginState.get(provider);
  if (existing && !existing.done) {
    throw new Error(`A login for ${provider} is already in progress`);
  }
  if (cancelledLoginFlows.get(provider)?.has(flowId)) {
    loginState.set(provider, { done: true, error: "Login cancelled", flowId });
    throw new Error("Login cancelled");
  }
  // A tombstone is flow-specific and intentionally survives unrelated replacement
  // attempts; otherwise a failed replacement could reopen the door for the cancelled start.
  clearManualCodeSlot(provider);
  loginState.set(provider, { done: false, flowId });
  const abort = new AbortController();
  loginAbort.set(provider, abort);
  return new Promise((resolve, reject) => {
    let urlResolved = false;
    const ctrl: OAuthController = {
      onAuth: ({ url, instructions, deviceCode }) => {
        urlResolved = true;
        resolve({ url, instructions, deviceCode, flowId });
      },
      onProgress: () => {},
      // GUI fallback when the browser cannot hit the loopback callback server.
      onManualCodeInput: (expectedState?: string) =>
        waitForManualLoginCode(provider, abort.signal, expectedState),
      signal: abort.signal,
    };
    const settle = async (error?: unknown): Promise<void> => {
      let finalError = error;
      try {
        await lifecycle?.onSettled?.();
      } catch (settleError) {
        // A successful credential/config commit is not fully live until its owner reconciles the
        // runtime config. For an already-failed login, keep the original recovery error.
        if (finalError === undefined) finalError = settleError;
      }
      const currentLoginState = loginState.get(provider);
      if (currentLoginState?.flowId !== flowId || currentLoginState.done) {
        // A cancelled/cleared flow may finish after its replacement has already
        // started, or after cancellation already made this same flow terminal.
        // Its lifecycle hook may still settle above, but provider-wide abort,
        // manual-code and login state must remain terminal or belong to the replacement.
        if (!urlResolved) {
          reject(finalError ?? new Error("Login superseded"));
        }
        return;
      }
      if (finalError === undefined) {
        loginAbort.delete(provider);
        clearManualCodeSlot(provider);
        loginState.set(provider, { done: true, flowId });
        // Local-token import (grok-cli / Claude Code keychain) completes WITHOUT firing onAuth —
        // resolve so the GUI call returns instead of hanging.
        if (!urlResolved)
          resolve({
            url: "",
            instructions:
              "Logged in via an existing local CLI/keychain token — no browser needed.",
            flowId,
          });
        return;
      }

      const e = finalError;
      loginAbort.delete(provider);
      clearManualCodeSlot(provider);
      const msg = e instanceof Error ? e.message : String(e);
      loginState.set(provider, { done: true, error: msg, flowId });
      if (!urlResolved) reject(e);
    };
    // Background: runLogin persists the credential + provider entry to disk. The lifecycle hook
    // lets a long-lived server config adopt that settled state before clients observe done=true.
    void runLogin(provider, ctrl, opts, {
      ...(lifecycle?.withConfigWrite
        ? { withConfigWrite: lifecycle.withConfigWrite }
        : {}),
    })
      .then(
        () => settle(),
        (e: unknown) => settle(e),
      )
      .catch((e: unknown) => {
        // settle catches lifecycle failures, so this is only a defensive promise-boundary guard.
        if (loginState.get(provider)?.flowId !== flowId) {
          if (!urlResolved) reject(e);
          return;
        }
        loginAbort.delete(provider);
        clearManualCodeSlot(provider);
        const msg = e instanceof Error ? e.message : String(e);
        loginState.set(provider, { done: true, error: msg, flowId });
        if (!urlResolved) reject(e);
      });
  });
}
