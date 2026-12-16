/**
 * OAuth token store at ~/.opencodex/auth.json, keyed by provider name.
 *
 * Multiauth shape (260706): each provider value is a ProviderAccountSet
 * `{ activeAccountId, accounts: [{ id, credential, needsReauth?, addedAt?, accountExpiresAt?, autoDisableOnExpiry?, disabledByExpiry? }] }`.
 * Legacy single-credential values (`{ access, refresh, expires, ... }`) normalize on load,
 * and the first new-shape persist writes a one-time `auth.json.pre-multiauth` backup so a
 * downgraded loader (which silently drops unknown shapes) cannot destroy refresh tokens.
 *
 * Exceptions:
 * - `chatgpt` stays single-slot (always replaced): codex-auth-api uses it as a scratch slot
 *   for Codex pool logins, which have their own ledger (codex-accounts.json).
 * - Credentials without identity (no accountId/email) replace the active slot
 *   instead of appending: their refresh tokens rotate, so a derived id would duplicate the
 *   same human on every re-login. Kimi extracts JWT `user_id`/`sub` as accountId; Cursor
 *   extracts JWT `sub` — both append distinct accounts under multiauth.
 */
import { randomUUID } from "node:crypto";
import { stableSha256Hex } from "../lib/stable-fingerprint";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  getConfigDir,
  atomicWriteFile,
  backupInvalidConfig,
  hardenConfigDir,
  hardenExistingSecret,
} from "../config";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { validateCopilotApiBaseUrl } from "./github-copilot";
import {
  createOAuthSqliteTransactionLock,
  type OAuthSqliteTransactionLockOptions,
} from "./sqlite-lock";
import {
  applyExpiryDisableToAccount,
  demoteExpiryDisabledActiveAccount,
  shouldAutoDisableExpiredAccount,
  shouldDemoteExpiryDisabledActiveAccount,
} from "./account-expiry";
import type {
  OAuthCredentialSource,
  OAuthCredentials,
  ProviderAccount,
  ProviderAccountSet,
} from "./types";

type AuthStore = Record<string, ProviderAccountSet>;

/** Providers whose account set is pinned to a single slot (see module doc). */
const SINGLE_SLOT_PROVIDERS = new Set(["chatgpt"]);

export function getAuthStorePath(): string {
  return join(getConfigDir(), "auth.json");
}
export function getAuthStoreLockPath(): string {
  return join(getConfigDir(), "auth.store.lock");
}
export function getAuthLoginTransactionLockPath(provider: string): string {
  const safeProvider = provider.replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(getConfigDir(), `auth.login.${safeProvider}.lock.sqlite3`);
}
export function getAuthRefreshIntentLockPath(
  provider: string,
  accountId: string,
): string {
  const safeProvider = provider.replace(/[^a-zA-Z0-9_-]/g, "_");
  const accountHash = stableSha256Hex(accountId).slice(0, 24);
  return join(
    getConfigDir(),
    `auth.refresh.${safeProvider}.${accountHash}.lock`,
  );
}
export function getAuthRefreshIntentPath(
  provider: string,
  accountId: string,
): string {
  return `${getAuthRefreshIntentLockPath(provider, accountId)}.json`;
}
export interface OAuthRefreshIntent {
  version: 1;
  provider: string;
  accountId: string;
  generation: string;
  createdAt: number;
  uncertain?: true;
}
function parseOAuthRefreshIntent(
  provider: string,
  accountId: string,
  raw: string,
): OAuthRefreshIntent {
  const value = JSON.parse(raw) as Partial<OAuthRefreshIntent>;
  if (
    value.version !== 1 ||
    value.provider !== provider ||
    value.accountId !== accountId ||
    typeof value.generation !== "string" ||
    typeof value.createdAt !== "number"
  ) {
    return {
      version: 1,
      provider,
      accountId,
      generation: "",
      createdAt: 0,
      uncertain: true,
    };
  }
  return value as OAuthRefreshIntent;
}

export function readOAuthRefreshIntent(
  provider: string,
  accountId: string,
): OAuthRefreshIntent | undefined {
  const path = getAuthRefreshIntentPath(provider, accountId);
  try {
    hardenConfigDir();
    hardenExistingSecret(path);
    return parseOAuthRefreshIntent(
      provider,
      accountId,
      readFileSync(path, "utf8"),
    );
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    return {
      version: 1,
      provider,
      accountId,
      generation: "",
      createdAt: 0,
      uncertain: true,
    };
  }
}

/** Observe-only intent read for diagnostics: no chmod/ACL hardening. */
export function peekOAuthRefreshIntent(
  provider: string,
  accountId: string,
): OAuthRefreshIntent | undefined {
  const path = getAuthRefreshIntentPath(provider, accountId);
  try {
    return parseOAuthRefreshIntent(
      provider,
      accountId,
      readFileSync(path, "utf8"),
    );
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    return {
      version: 1,
      provider,
      accountId,
      generation: "",
      createdAt: 0,
      uncertain: true,
    };
  }
}
export function writeOAuthRefreshIntent(
  provider: string,
  accountId: string,
  generation: string,
  createdAt = Date.now(),
): void {
  const dir = getConfigDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  hardenConfigDir();
  const intent: OAuthRefreshIntent = {
    version: 1,
    provider,
    accountId,
    generation,
    createdAt,
  };
  atomicWriteFile(
    getAuthRefreshIntentPath(provider, accountId),
    `${JSON.stringify(intent)}\n`,
  );
}
export function clearOAuthRefreshIntent(
  provider: string,
  accountId: string,
  generation: string,
): boolean {
  const current = readOAuthRefreshIntent(provider, accountId);
  if (!current || current.generation !== generation) return false;
  try {
    unlinkSync(getAuthRefreshIntentPath(provider, accountId));
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}
export function credentialGeneration(cred: OAuthCredentials): string {
  return stableSha256Hex(
    JSON.stringify([cred.refresh, cred.access, cred.expires]),
  );
}

interface AuthStoreStatFingerprint {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface AuthStoreCacheEntry {
  path: string;
  fingerprint: AuthStoreStatFingerprint;
  store: AuthStore;
  hadLegacy: boolean;
}

let authStoreCache: AuthStoreCacheEntry | null = null;

function cloneCredential(cred: OAuthCredentials): OAuthCredentials {
  return {
    ...cred,
    ...(cred.kiro ? { kiro: { ...cred.kiro } } : {}),
  };
}

function cloneProviderAccount(account: ProviderAccount): ProviderAccount {
  return {
    ...account,
    credential: cloneCredential(account.credential),
  };
}

function cloneProviderAccountSet(set: ProviderAccountSet): ProviderAccountSet {
  return {
    activeAccountId: set.activeAccountId,
    ...(set.activeAccountToken !== undefined
      ? { activeAccountToken: set.activeAccountToken }
      : {}),
    accounts: set.accounts.map(cloneProviderAccount),
  };
}

function cloneAuthStore(store: AuthStore): AuthStore {
  const cloned: AuthStore = {};
  for (const [provider, set] of Object.entries(store)) {
    cloned[provider] = cloneProviderAccountSet(set);
  }
  return cloned;
}

function readStatFingerprint(path: string): AuthStoreStatFingerprint | null {
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
    };
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

// An empty store and a replaced auth.json both miss the file cache. Avoid a
// directory chmod on every such read, but recheck permissions even on the same
// inode. Windows ACLs cannot be inferred from POSIX mode bits.
function hardenAuthDirectoryForRead(): void {
  if (process.platform !== "win32") {
    try {
      const dir = statSync(getConfigDir(), { throwIfNoEntry: false });
      if (!dir || (dir.isDirectory() && (dir.mode & 0o7777) === 0o700)) return;
    } catch {
      // Fall through to the existing best-effort hardening path.
    }
  }
  hardenConfigDir();
}

function sameStatFingerprint(
  a: AuthStoreStatFingerprint,
  b: AuthStoreStatFingerprint,
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

function updateAuthStoreCacheAfterPersist(
  path: string,
  store: AuthStore,
): void {
  try {
    const fingerprint = readStatFingerprint(path);
    if (!fingerprint) {
      authStoreCache = null;
      return;
    }
    const normalized = normalizeAuthStore(store);
    authStoreCache = {
      path,
      fingerprint,
      store: normalized.store,
      hadLegacy: false,
    };
  } catch {
    authStoreCache = null;
  }
}

function loadAuthStoreInternal(options?: { bypassCache?: boolean }): {
  store: AuthStore;
  hadLegacy: boolean;
} {
  const bypassCache = options?.bypassCache === true;
  const path = getAuthStorePath();

  if (!bypassCache && authStoreCache && authStoreCache.path === path) {
    try {
      const current = readStatFingerprint(path);
      if (current && sameStatFingerprint(authStoreCache.fingerprint, current)) {
        return {
          store: authStoreCache.store,
          hadLegacy: authStoreCache.hadLegacy,
        };
      }
      if (!current) {
        authStoreCache = null;
        hardenAuthDirectoryForRead();
        return { store: {}, hadLegacy: false };
      }
    } catch {
      authStoreCache = null;
    }
  }

  hardenAuthDirectoryForRead();
  hardenExistingSecret(path);

  // A file that disappeared or became unreadable after stat is not corrupt
  // JSON. Do not copy a replacement file or commit over an unreadable store.
  let current: AuthStoreStatFingerprint | null;
  let raw: string;
  try {
    current = readStatFingerprint(path);
    if (!current) {
      authStoreCache = null;
      return { store: {}, hadLegacy: false };
    }
    raw = readFileSync(path, "utf-8");
  } catch (error) {
    authStoreCache = null;
    if (bypassCache) {
      throw new Error("Cannot update the OAuth store after a failed read", {
        cause: error,
      });
    }
    return { store: {}, hadLegacy: false };
  }

  try {
    const normalized = normalizeAuthStore(JSON.parse(raw));
    if (!bypassCache) {
      authStoreCache = {
        path,
        fingerprint: current,
        store: normalized.store,
        hadLegacy: normalized.hadLegacy,
      };
    }
    return normalized;
  } catch {
    authStoreCache = null;
    backupInvalidConfig(path);
    return { store: {}, hadLegacy: false };
  }
}

export function loadAuthStore(): AuthStore {
  return cloneAuthStore(loadAuthStoreInternal().store);
}

/**
 * Observe-only auth store read for diagnostics (`ocx doctor` / status).
 * Does not chmod paths or backup invalid JSON — corrupt files are treated as empty.
 */
export function peekAuthStore(): AuthStore {
  const path = getAuthStorePath();
  if (!existsSync(path)) return {};
  try {
    return normalizeAuthStore(JSON.parse(readFileSync(path, "utf-8"))).store;
  } catch {
    return {};
  }
}

function persist(store: AuthStore): void {
  const dir = getConfigDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  hardenConfigDir();
  const path = getAuthStorePath();
  authStoreCache = null;
  atomicWriteFile(path, JSON.stringify(store, null, 2) + "\n");
  hardenExistingSecret(path);
  updateAuthStoreCacheAfterPersist(path, store);
}

export class OAuthFileLockError extends Error {
  readonly code = "OAUTH_FILE_LOCK_UNAVAILABLE";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OAuthFileLockError";
  }
}
interface LockSnapshot {
  bytes: string;
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
}
export interface OAuthFileLockOptions {
  path: string;
  waitTimeoutMs?: number;
  staleAfterMs?: number;
  pollMinMs?: number;
  pollMaxMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  beforeStaleUnlink?: () => void;
  beforeReleaseUnlink?: () => void;
  beforeFailedCreateUnlink?: () => void;
  writeMetadata?: (fd: number, bytes: string) => void;
}
export interface OAuthFileLockGuard {
  readonly ownerId: string;
  release(): void;
}
function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}
function snapshot(path: string): LockSnapshot {
  const bytes = readFileSync(path, "utf8");
  const s = statSync(path);
  return { bytes, dev: s.dev, ino: s.ino, mtimeMs: s.mtimeMs, size: s.size };
}
function sameSnapshot(a: LockSnapshot, b: LockSnapshot): boolean {
  return (
    a.bytes === b.bytes &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mtimeMs === b.mtimeMs &&
    a.size === b.size
  );
}
function sameFd(a: LockSnapshot, b: ReturnType<typeof fstatSync>): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mtimeMs === b.mtimeMs &&
    a.size === b.size
  );
}
export function createOAuthFileLock(options: OAuthFileLockOptions): {
  acquire(): Promise<OAuthFileLockGuard>;
} {
  const wait = options.waitTimeoutMs ?? 5000,
    stale = options.staleAfterMs ?? 120000,
    min = options.pollMinMs ?? 25,
    max = options.pollMaxMs ?? 100,
    sleep = options.sleep ?? ((ms) => Bun.sleep(ms)),
    now = options.now ?? Date.now,
    random = options.random ?? Math.random,
    write = options.writeMetadata ?? ((fd, b) => writeFileSync(fd, b, "utf8"));
  if (wait < 0 || stale <= 0 || min < 0 || max < min)
    throw new OAuthFileLockError("Invalid OAuth file-lock timing options");
  return {
    async acquire() {
      hardenConfigDir();
      recordOwnedConfigPath(getConfigDir(), options.path);
      if (!existsSync(getConfigDir()))
        mkdirSync(getConfigDir(), { recursive: true, mode: 0o700 });
      const ownerId = randomUUID(),
        started = now();
      for (;;) {
        let fd: number | undefined;
        try {
          fd = openSync(options.path, "wx", 0o600);
          const bytes = `${JSON.stringify({ version: 1, ownerId, pid: process.pid, createdAt: now() })}\n`;
          write(fd, bytes);
          const fs = fstatSync(fd);
          closeSync(fd);
          fd = undefined;
          const owned = snapshot(options.path);
          if (owned.bytes !== bytes || !sameFd(owned, fs))
            throw new OAuthFileLockError("OAuth lock changed during creation");
          let released = false;
          return {
            ownerId,
            release() {
              if (released) return;
              released = true;
              try {
                const a = snapshot(options.path);
                if (!sameSnapshot(owned, a)) return;
                options.beforeReleaseUnlink?.();
                const b = snapshot(options.path);
                if (sameSnapshot(owned, b)) unlinkSync(options.path);
              } catch (e) {
                if (errorCode(e) !== "ENOENT")
                  console.warn(
                    `[oauth] lock release failed: ${e instanceof Error ? e.message : String(e)}`,
                  );
              }
            },
          };
        } catch (e) {
          if (fd !== undefined) {
            let fs;
            try {
              fs = fstatSync(fd);
            } catch {
              // Best-effort cleanup must not mask the original lock failure.
            }
            try {
              closeSync(fd);
            } catch {
              // Best-effort cleanup must not mask the original lock failure.
            }
            if (fs)
              try {
                const a = snapshot(options.path);
                if (sameFd(a, fs)) {
                  options.beforeFailedCreateUnlink?.();
                  const b = snapshot(options.path);
                  if (sameSnapshot(a, b) && sameFd(b, fs))
                    unlinkSync(options.path);
                }
              } catch {
                // Best-effort failed-lock cleanup must not mask the original failure.
              }
          }
          if (errorCode(e) !== "EEXIST")
            throw e instanceof OAuthFileLockError
              ? e
              : new OAuthFileLockError("Could not create OAuth file lock", {
                  cause: e,
                });
        }
        try {
          const a = snapshot(options.path);
          let created = a.mtimeMs;
          try {
            const p = JSON.parse(a.bytes);
            if (typeof p.createdAt === "number")
              created = Math.max(created, p.createdAt);
          } catch {
            // Malformed lock metadata falls back to the file mtime.
          }
          if (now() - created > stale) {
            options.beforeStaleUnlink?.();
            const b = snapshot(options.path);
            if (sameSnapshot(a, b)) unlinkSync(options.path);
            continue;
          }
        } catch (e) {
          if (errorCode(e) === "ENOENT") continue;
          throw new OAuthFileLockError("Could not inspect OAuth file lock", {
            cause: e,
          });
        }
        const elapsed = now() - started;
        if (elapsed >= wait)
          throw new OAuthFileLockError(
            `Timed out after ${wait}ms waiting for OAuth file lock`,
          );
        await sleep(
          Math.min(
            wait - elapsed,
            min + Math.floor(random() * (max - min + 1)),
          ),
        );
      }
    },
  };
}
/** Wait long enough for slow IdP refreshes (e.g. Cursor 15s × 3 attempts) before timing out. */
export const OAUTH_REFRESH_LOCK_WAIT_MS = 60_000;

export function createOAuthRefreshIntentLock(
  provider: string,
  accountId: string,
  overrides: Partial<OAuthFileLockOptions> = {},
) {
  return createOAuthFileLock({
    path: getAuthRefreshIntentLockPath(provider, accountId),
    staleAfterMs: 120000,
    waitTimeoutMs: OAUTH_REFRESH_LOCK_WAIT_MS,
    ...overrides,
  });
}

/** Serializes the credential-write → config-write → rollback transaction for one provider. */
export function createOAuthLoginTransactionLock(
  provider: string,
  overrides: Partial<OAuthSqliteTransactionLockOptions> = {},
) {
  const path = getAuthLoginTransactionLockPath(provider);
  hardenConfigDir();
  recordOwnedConfigPath(getConfigDir(), path);
  return createOAuthSqliteTransactionLock({
    path,
    waitTimeoutMs: OAUTH_REFRESH_LOCK_WAIT_MS,
    ...overrides,
  });
}

/**
 * One-time downgrade safety net: the first time we persist the NEW shape over a file that
 * still contains legacy single-credential entries, keep a pristine copy. An older opencodex
 * would silently drop the new shape (normalizeCredential -> null) and then persist an empty
 * store, destroying refresh tokens; the backup makes that recoverable.
 */
function backupLegacyOnce(): void {
  const path = getAuthStorePath();
  const backup = `${path}.pre-multiauth`;
  if (!existsSync(path) || existsSync(backup)) return;
  try {
    copyFileSync(path, backup);
    try {
      chmodSync(backup, 0o600);
    } catch {
      /* best-effort */
    }
  } catch {
    /* best-effort */
  }
}

function isCredentialSource(value: unknown): value is OAuthCredentialSource {
  return (
    value === "oauth" ||
    value === "local-cli" ||
    value === "credential-file" ||
    value === "environment" ||
    value === "manual"
  );
}

function normalizeCredential(cred: unknown): OAuthCredentials | null {
  if (!cred || typeof cred !== "object") return null;
  const candidate = cred as Partial<OAuthCredentials>;
  if (
    typeof candidate.access !== "string" ||
    typeof candidate.refresh !== "string" ||
    typeof candidate.expires !== "number"
  ) {
    return null;
  }
  const normalized: OAuthCredentials = {
    access: candidate.access,
    refresh: candidate.refresh,
    expires: candidate.expires,
  };
  if (typeof candidate.email === "string" && candidate.email.length > 0)
    normalized.email = candidate.email;
  if (typeof candidate.accountId === "string" && candidate.accountId.length > 0)
    normalized.accountId = candidate.accountId;
  if (isCredentialSource(candidate.source))
    normalized.source = candidate.source;
  if (typeof candidate.projectId === "string" && candidate.projectId.length > 0)
    normalized.projectId = candidate.projectId;
  if (
    typeof candidate.apiBaseUrl === "string" &&
    candidate.apiBaseUrl.length > 0
  ) {
    // Persist only allowlisted Copilot origins; drop anything else so auth.json cannot
    // become an SSRF springboard across reloads.
    const validated = validateCopilotApiBaseUrl(candidate.apiBaseUrl);
    if (validated) normalized.apiBaseUrl = validated;
  }
  if (candidate.kiro && typeof candidate.kiro === "object") {
    const kiro = candidate.kiro;
    const clean = (value: unknown, max: number): string | undefined => {
      if (typeof value !== "string") return undefined;
      const trimmed = value.trim();
      return trimmed &&
        trimmed.length <= max &&
        !/[\x00-\x1f\x7f]/.test(trimmed)
        ? trimmed
        : undefined;
    };
    const profileArn = clean(kiro.profileArn, 1024);
    const ssoRegion = clean(kiro.ssoRegion, 64);
    const apiRegion = clean(kiro.apiRegion, 64);
    const clientId = clean(kiro.clientId, 4096);
    const clientSecret = clean(kiro.clientSecret, 4096);
    if (profileArn || ssoRegion || apiRegion || clientId || clientSecret) {
      normalized.kiro = {
        ...(profileArn ? { profileArn } : {}),
        ...(ssoRegion ? { ssoRegion } : {}),
        ...(apiRegion ? { apiRegion } : {}),
        ...(clientId ? { clientId } : {}),
        ...(clientSecret ? { clientSecret } : {}),
      };
    }
  }
  return normalized;
}

/**
 * Stable short account id. MUST be deterministic for a given credential: legacy
 * single-credential stores are re-normalized on EVERY load without being persisted,
 * so a time-salted id would differ between two loads (getAccountSet vs
 * getAccountCredential), surfacing as a spurious OAuthLoginRequiredError and making
 * refresh persists silently miss the account (rotated refresh token lost).
 */
function newAccountId(cred: OAuthCredentials): string {
  const identity = cred.accountId ?? cred.email ?? cred.refresh;
  return stableSha256Hex(identity).slice(0, 8);
}

function activateAccount(set: ProviderAccountSet, accountId: string): string {
  if (set.activeAccountId !== accountId) {
    const previousActiveAccountId = set.activeAccountId;
    const previousActiveAccountToken = set.activeAccountToken;
    set.activeAccountId = accountId;
    set.activeAccountToken = randomUUID();
    const activatedRow = set.accounts.find(
      (account) => account.id === accountId,
    );
    if (activatedRow) {
      activatedRow.activatedFromAccountId = previousActiveAccountId;
      if (previousActiveAccountToken !== undefined) {
        activatedRow.activatedFromActiveToken = previousActiveAccountToken;
      } else {
        delete activatedRow.activatedFromActiveToken;
      }
    }
  }
  return set.activeAccountToken ?? "";
}

function restoreActiveAccount(
  set: ProviderAccountSet,
  accountId: string,
  activeToken: string | undefined,
): void {
  set.activeAccountId = accountId;
  if (activeToken !== undefined && activeToken.length > 0) {
    set.activeAccountToken = activeToken;
  } else {
    delete set.activeAccountToken;
  }
}

function retargetRolledBackActivation(
  set: ProviderAccountSet,
  ownership: WrittenAccountOwnership,
  repairedSourceAccountId: string | undefined,
  repairedSourceActiveToken: string | undefined,
): void {
  if (!ownership.activatedAccount) return;
  const replacementAccountId =
    repairedSourceAccountId ?? ownership.previousActiveAccountId;
  const replacementActiveToken =
    repairedSourceAccountId !== undefined
      ? repairedSourceActiveToken
      : ownership.previousActiveAccountToken;
  for (const account of set.accounts) {
    if (
      account.activatedFromAccountId === ownership.accountId &&
      account.activatedFromActiveToken === ownership.activeAccountToken
    ) {
      if (replacementAccountId !== undefined) {
        account.activatedFromAccountId = replacementAccountId;
      } else {
        delete account.activatedFromAccountId;
      }
      if (replacementActiveToken !== undefined) {
        account.activatedFromActiveToken = replacementActiveToken;
      } else {
        delete account.activatedFromActiveToken;
      }
    }
  }
}

function issueLoginWriteToken(): string {
  return randomUUID();
}

function persistAccountMeta(
  account: ProviderAccount,
): Omit<ProviderAccount, "id" | "credential"> {
  return {
    ...(account.alias ? { alias: account.alias } : {}),
    ...(account.needsReauth ? { needsReauth: true } : {}),
    ...(account.addedAt !== undefined ? { addedAt: account.addedAt } : {}),
    ...(typeof account.accountExpiresAt === "number" &&
    Number.isFinite(account.accountExpiresAt)
      ? { accountExpiresAt: account.accountExpiresAt }
      : {}),
    ...(account.autoDisableOnExpiry ? { autoDisableOnExpiry: true } : {}),
    ...(account.disabledByExpiry ? { disabledByExpiry: true } : {}),
    ...(account.credentialWriteKind
      ? { credentialWriteKind: account.credentialWriteKind }
      : {}),
    ...(typeof account.loginWriteToken === "string" &&
    account.loginWriteToken.length > 0
      ? { loginWriteToken: account.loginWriteToken }
      : {}),
    ...(typeof account.activatedFromAccountId === "string" &&
    account.activatedFromAccountId.length > 0
      ? { activatedFromAccountId: account.activatedFromAccountId }
      : {}),
    ...(typeof account.activatedFromActiveToken === "string" &&
    account.activatedFromActiveToken.length > 0
      ? { activatedFromActiveToken: account.activatedFromActiveToken }
      : {}),
  };
}

function normalizeAccount(value: unknown): ProviderAccount | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<ProviderAccount>;
  if (typeof candidate.id !== "string" || candidate.id.length === 0)
    return null;
  const credential = normalizeCredential(candidate.credential);
  if (!credential) return null;
  const account: ProviderAccount = { id: candidate.id, credential };
  if (typeof candidate.alias === "string" && candidate.alias.trim())
    account.alias = candidate.alias.trim();
  if (candidate.needsReauth === true) account.needsReauth = true;
  if (
    typeof candidate.addedAt === "number" &&
    Number.isFinite(candidate.addedAt)
  )
    account.addedAt = candidate.addedAt;
  if (
    typeof candidate.accountExpiresAt === "number" &&
    Number.isFinite(candidate.accountExpiresAt)
  ) {
    account.accountExpiresAt = candidate.accountExpiresAt;
  }
  if (candidate.autoDisableOnExpiry === true)
    account.autoDisableOnExpiry = true;
  if (candidate.disabledByExpiry === true) account.disabledByExpiry = true;
  if (
    candidate.credentialWriteKind === "login" ||
    candidate.credentialWriteKind === "credential-update"
  ) {
    account.credentialWriteKind = candidate.credentialWriteKind;
  }
  if (
    typeof candidate.loginWriteToken === "string" &&
    candidate.loginWriteToken.length > 0
  ) {
    account.loginWriteToken = candidate.loginWriteToken;
  }
  if (
    typeof candidate.activatedFromAccountId === "string" &&
    candidate.activatedFromAccountId.length > 0
  ) {
    account.activatedFromAccountId = candidate.activatedFromAccountId;
  }
  if (
    typeof candidate.activatedFromActiveToken === "string" &&
    candidate.activatedFromActiveToken.length > 0
  ) {
    account.activatedFromActiveToken = candidate.activatedFromActiveToken;
  }
  return account;
}

function normalizeAccountSet(raw: unknown): {
  set: ProviderAccountSet | null;
  wasLegacy: boolean;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { set: null, wasLegacy: false };
  const candidate = raw as Partial<ProviderAccountSet>;
  if (Array.isArray(candidate.accounts)) {
    const accounts = candidate.accounts
      .map(normalizeAccount)
      .filter((a): a is ProviderAccount => a !== null);
    if (accounts.length === 0) return { set: null, wasLegacy: false };
    const active =
      typeof candidate.activeAccountId === "string" &&
      accounts.some((a) => a.id === candidate.activeAccountId)
        ? candidate.activeAccountId
        : accounts[0]!.id;
    return {
      set: {
        activeAccountId: active,
        ...(typeof candidate.activeAccountToken === "string" &&
        candidate.activeAccountToken.length > 0
          ? { activeAccountToken: candidate.activeAccountToken }
          : {}),
        accounts,
      },
      wasLegacy: false,
    };
  }
  // Legacy single-credential value.
  const cred = normalizeCredential(raw);
  if (!cred) return { set: null, wasLegacy: false };
  const id = newAccountId(cred);
  return {
    set: { activeAccountId: id, accounts: [{ id, credential: cred }] },
    wasLegacy: true,
  };
}

function normalizeAuthStore(raw: unknown): {
  store: AuthStore;
  hadLegacy: boolean;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { store: {}, hadLegacy: false };
  const normalized: AuthStore = {};
  let hadLegacy = false;
  for (const [provider, value] of Object.entries(raw)) {
    const { set, wasLegacy } = normalizeAccountSet(value);
    if (set) normalized[provider] = set;
    if (wasLegacy) hadLegacy = true;
  }
  return { store: normalized, hadLegacy };
}

/**
 * In-process write serialization: every mutation runs load-modify-persist under this queue so
 * a guardian refresh persisting a non-active account cannot roll back a concurrent
 * active-account switch (lost update). Cross-process races are accepted (single proxy).
 */
let mutationTail: Promise<void> = Promise.resolve();
function serializeMutation<T>(work: () => Promise<T>): Promise<T> {
  const result = mutationTail.then(work, work);
  mutationTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
function throwIfStoreMutationAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("OAuth store mutation aborted", "AbortError");
  }
}

export function mutateStore<T>(
  fn: (store: AuthStore) => T | Promise<T>,
  opts: { signal?: AbortSignal } = {},
): Promise<T> {
  return serializeMutation(async () => {
    throwIfStoreMutationAborted(opts.signal);
    const guard = await createOAuthFileLock({
      path: getAuthStoreLockPath(),
      staleAfterMs: 30000,
    }).acquire();
    try {
      throwIfStoreMutationAborted(opts.signal);
      const { store, hadLegacy } = loadAuthStoreInternal({ bypassCache: true });
      if (hadLegacy) backupLegacyOnce();
      const result = await fn(store);
      throwIfStoreMutationAborted(opts.signal);
      persist(store);
      return result;
    } finally {
      guard.release();
    }
  });
}

/** The ACTIVE account's credential for a provider (what requests should use). */
export function getCredential(provider: string): OAuthCredentials | null {
  const set = loadAuthStoreInternal().store[provider];
  if (!set) return null;
  const cred = set.accounts.find(
    (a) => a.id === set.activeAccountId,
  )?.credential;
  return cred ? cloneCredential(cred) : null;
}

export type WrittenAccountOwnership = {
  accountId: string;
  generation: string;
  loginWriteToken: string;
  activeAccountToken: string;
  previousCredential?: OAuthCredentials;
  previousNeedsReauth?: boolean;
  previousActiveAccountId?: string;
  previousActiveAccountToken?: string;
  previousLoginWriteToken?: string;
  activatedAccount: boolean;
  createdAccount: boolean;
};

export type CredentialWriteKind = "login" | "credential-update";

/**
 * Persist a credential as the ACTIVE account. Identity-matching (accountId ?? email) upserts
 * the same human's slot; a new identity appends a new account. Credentials without identity
 * (rotating refresh tokens would fabricate duplicates) and single-slot providers replace the
 * active slot / whole set instead.
 */
export async function saveCredential(
  provider: string,
  cred: OAuthCredentials,
  opts: { preserveIdentityless?: boolean; signal?: AbortSignal } = {},
): Promise<WrittenAccountOwnership | void> {
  const safe = normalizeCredential(cred);
  if (!safe) return;
  const generation = credentialGeneration(safe);
  return await mutateStore(
    (store): WrittenAccountOwnership => {
      const set = store[provider];
      const previousActiveAccountToken = set?.activeAccountToken;
      const identity = safe.accountId ?? safe.email;
      if (!set || SINGLE_SLOT_PROVIDERS.has(provider)) {
        const id = newAccountId(safe);
        const previousActiveAccountId = set?.activeAccountId;
        const replacedSameAccount = set?.accounts.find(
          (account) => account.id === id,
        );
        const activeAccountToken = randomUUID();
        const loginWriteToken = randomUUID();
        store[provider] = {
          activeAccountId: id,
          activeAccountToken,
          accounts: [
            {
              id,
              credential: safe,
              addedAt: replacedSameAccount?.addedAt ?? Date.now(),
              credentialWriteKind: "login",
              loginWriteToken,
            },
          ],
        };
        return {
          accountId: id,
          generation,
          loginWriteToken,
          activeAccountToken,
          ...(replacedSameAccount
            ? {
                previousCredential: cloneCredential(
                  replacedSameAccount.credential,
                ),
                previousNeedsReauth: replacedSameAccount.needsReauth,
              }
            : {}),
          ...(replacedSameAccount?.loginWriteToken !== undefined
            ? { previousLoginWriteToken: replacedSameAccount.loginWriteToken }
            : {}),
          ...(previousActiveAccountId ? { previousActiveAccountId } : {}),
          ...(previousActiveAccountToken !== undefined
            ? { previousActiveAccountToken }
            : {}),
          activatedAccount: previousActiveAccountId !== id,
          createdAccount: !replacedSameAccount,
        };
      }
      if (identity) {
        const existing = set.accounts.find(
          (a) => (a.credential.accountId ?? a.credential.email) === identity,
        );
        if (existing) {
          const previousActiveAccountId = set.activeAccountId;
          const previousCredential = cloneCredential(existing.credential);
          const previousNeedsReauth = existing.needsReauth;
          const previousLoginWriteToken = existing.loginWriteToken;
          existing.credential = safe;
          existing.credentialWriteKind = "login";
          existing.loginWriteToken = issueLoginWriteToken();
          delete existing.needsReauth;
          const activeAccountToken = activateAccount(set, existing.id);
          return {
            accountId: existing.id,
            generation,
            loginWriteToken: existing.loginWriteToken,
            activeAccountToken,
            previousCredential,
            previousNeedsReauth,
            previousActiveAccountId,
            previousActiveAccountToken,
            ...(previousLoginWriteToken !== undefined
              ? { previousLoginWriteToken }
              : {}),
            activatedAccount: previousActiveAccountId !== existing.id,
            createdAccount: false,
          };
        }
        // Legacy migration: a pre-identity row (no accountId/email) for this provider is the
        // SAME human re-logging in after the identity extraction shipped — upgrading the
        // active identity-less row in place prevents a stale duplicate that stays selectable
        // and would re-refresh into a second row with the same identity.
        const active = set.accounts.find((a) => a.id === set.activeAccountId);
        if (
          !opts.preserveIdentityless &&
          active &&
          active.credential.accountId === undefined &&
          active.credential.email === undefined
        ) {
          const previousActiveAccountId = set.activeAccountId;
          const previousCredential = cloneCredential(active.credential);
          const previousNeedsReauth = active.needsReauth;
          const previousLoginWriteToken = active.loginWriteToken;
          active.credential = safe;
          active.credentialWriteKind = "login";
          active.loginWriteToken = issueLoginWriteToken();
          delete active.needsReauth;
          return {
            accountId: active.id,
            generation,
            loginWriteToken: active.loginWriteToken,
            activeAccountToken: set.activeAccountToken ?? "",
            previousCredential,
            previousNeedsReauth,
            previousActiveAccountId,
            previousActiveAccountToken,
            ...(previousLoginWriteToken !== undefined
              ? { previousLoginWriteToken }
              : {}),
            activatedAccount: false,
            createdAccount: false,
          };
        }
        const id = newAccountId(safe);
        const previousActiveAccountId = set.activeAccountId;
        const loginWriteToken = issueLoginWriteToken();
        const account: ProviderAccount = {
          id,
          credential: safe,
          addedAt: Date.now(),
          credentialWriteKind: "login",
          loginWriteToken,
        };
        set.accounts.push(account);
        const activeAccountToken = activateAccount(set, id);
        return {
          accountId: id,
          generation,
          loginWriteToken,
          activeAccountToken,
          previousActiveAccountId,
          previousActiveAccountToken,
          activatedAccount: true,
          createdAccount: true,
        };
      }
      // No identity: replace the active slot in place (single-account semantics).
      const active = set.accounts.find((a) => a.id === set.activeAccountId);
      if (active) {
        const previousActiveAccountId = set.activeAccountId;
        const previousCredential = cloneCredential(active.credential);
        const previousNeedsReauth = active.needsReauth;
        const previousLoginWriteToken = active.loginWriteToken;
        active.credential = safe;
        active.credentialWriteKind = "login";
        active.loginWriteToken = issueLoginWriteToken();
        delete active.needsReauth;
        return {
          accountId: active.id,
          generation,
          loginWriteToken: active.loginWriteToken,
          activeAccountToken: set.activeAccountToken ?? "",
          previousCredential,
          previousNeedsReauth,
          previousActiveAccountId,
          previousActiveAccountToken,
          ...(previousLoginWriteToken !== undefined
            ? { previousLoginWriteToken }
            : {}),
          activatedAccount: false,
          createdAccount: false,
        };
      }
      const id = newAccountId(safe);
      const previousActiveAccountId = set.activeAccountId;
      const loginWriteToken = issueLoginWriteToken();
      const account: ProviderAccount = {
        id,
        credential: safe,
        addedAt: Date.now(),
        credentialWriteKind: "login",
        loginWriteToken,
      };
      set.accounts.push(account);
      const activeAccountToken = activateAccount(set, id);
      return {
        accountId: id,
        generation,
        loginWriteToken,
        activeAccountToken,
        previousActiveAccountId,
        previousActiveAccountToken,
        activatedAccount: true,
        createdAccount: true,
      };
    },
    { signal: opts.signal },
  );
}

/** Remove the ACTIVE account; remaining accounts promote the first one. */
export async function removeCredential(provider: string): Promise<void> {
  await mutateStore((store) => {
    const set = store[provider];
    if (!set) return;
    set.accounts = set.accounts.filter((a) => a.id !== set.activeAccountId);
    if (set.accounts.length === 0) {
      delete store[provider];
      return;
    }
    activateAccount(set, set.accounts[0]!.id);
  });
}

// ---------------------------------------------------------------------------
// Multi-account API
// ---------------------------------------------------------------------------

export function getAccountSet(provider: string): ProviderAccountSet | null {
  const set = loadAuthStoreInternal().store[provider];
  return set ? cloneProviderAccountSet(set) : null;
}

export function listAccounts(provider: string): ProviderAccount[] {
  const set = loadAuthStoreInternal().store[provider];
  return set ? set.accounts.map(cloneProviderAccount) : [];
}

export function getAccountCredential(
  provider: string,
  accountId: string,
): OAuthCredentials | null {
  const cred = loadAuthStoreInternal().store[provider]?.accounts.find(
    (a) => a.id === accountId,
  )?.credential;
  return cred ? cloneCredential(cred) : null;
}

/** Persist a refreshed credential for a SPECIFIC account without touching activeAccountId. */
export async function saveAccountCredential(
  provider: string,
  accountId: string,
  cred: OAuthCredentials,
  opts: { writeKind?: CredentialWriteKind; signal?: AbortSignal } = {},
): Promise<void> {
  const safe = normalizeCredential(cred);
  if (!safe) return;
  await mutateStore(
    (store) => {
      const set = store[provider];
      const account = set?.accounts.find((a) => a.id === accountId);
      if (!set || !account) return;
      account.credential = safe;
      account.credentialWriteKind = opts.writeKind ?? "credential-update";
      if (account.credentialWriteKind === "login") {
        account.loginWriteToken = issueLoginWriteToken();
      }
      delete account.needsReauth;
    },
    { signal: opts.signal },
  );
}

export async function setActiveAccount(
  provider: string,
  accountId: string,
): Promise<boolean> {
  return await mutateStore((store) => {
    const set = store[provider];
    if (!set || !set.accounts.some((a) => a.id === accountId)) return false;
    activateAccount(set, accountId);
    return true;
  });
}

export async function setAccountAlias(
  provider: string,
  accountId: string,
  alias: string | undefined,
): Promise<boolean> {
  return await mutateStore((store) => {
    const account = store[provider]?.accounts.find((a) => a.id === accountId);
    if (!account) return false;
    if (alias) account.alias = alias;
    else delete account.alias;
    return true;
  });
}

export async function setAccountExpiryPolicy(
  provider: string,
  accountId: string,
  patch: {
    accountExpiresAt?: number | null;
    autoDisableOnExpiry?: boolean | null;
  },
  now = Date.now(),
): Promise<boolean> {
  return await mutateStore((store) => {
    const account = store[provider]?.accounts.find((a) => a.id === accountId);
    if (!account) return false;
    if (patch.accountExpiresAt === null) delete account.accountExpiresAt;
    else if (
      typeof patch.accountExpiresAt === "number" &&
      Number.isFinite(patch.accountExpiresAt)
    ) {
      account.accountExpiresAt = patch.accountExpiresAt;
    }
    if (
      patch.autoDisableOnExpiry === null ||
      patch.autoDisableOnExpiry === false
    ) {
      delete account.autoDisableOnExpiry;
    } else if (patch.autoDisableOnExpiry === true) {
      account.autoDisableOnExpiry = true;
    }
    if (
      account.autoDisableOnExpiry !== true ||
      typeof account.accountExpiresAt !== "number" ||
      account.accountExpiresAt > now
    ) {
      delete account.disabledByExpiry;
    }
    applyExpiryDisableToAccount(account, now);
    const set = store[provider];
    if (set) demoteExpiryDisabledActiveAccount(set, now);
    return true;
  });
}

/** Latch auto-disable on every expired opted-in seat. Returns how many accounts flipped. */
export async function applyExpiredAccountDisables(
  now = Date.now(),
): Promise<number> {
  const snapshot = loadAuthStore();
  let pending = 0;
  let needsDemote = false;
  for (const set of Object.values(snapshot)) {
    for (const account of set.accounts) {
      if (shouldAutoDisableExpiredAccount(account, now)) pending += 1;
    }
    if (shouldDemoteExpiryDisabledActiveAccount(set, now)) needsDemote = true;
  }
  if (pending === 0 && !needsDemote) return 0;
  return await mutateStore((store) => {
    let flipped = 0;
    for (const set of Object.values(store)) {
      for (const account of set.accounts) {
        if (applyExpiryDisableToAccount(account, now)) flipped += 1;
      }
      demoteExpiryDisabledActiveAccount(set, now);
    }
    return flipped;
  });
}

/** Remove one account by id; active removal promotes the first remaining account. */
export async function removeAccount(
  provider: string,
  accountId: string,
): Promise<boolean> {
  return await mutateStore((store) => {
    const set = store[provider];
    if (!set) return false;
    const before = set.accounts.length;
    set.accounts = set.accounts.filter((a) => a.id !== accountId);
    if (set.accounts.length === before) return false;
    if (set.accounts.length === 0) {
      delete store[provider];
      return true;
    }
    if (set.activeAccountId === accountId)
      activateAccount(set, set.accounts[0]!.id);
    return true;
  });
}

/**
 * Atomically roll back a newly written login account while preserving concurrent ownership.
 * The active-owner predicate is evaluated inside the same mutation lock as removal and
 * compare-and-set restoration; no concurrent account switch can be overwritten by a stale snapshot.
 */
export async function rollbackNewAccountWrite(
  provider: string,
  writtenAccount: string | WrittenAccountOwnership | undefined,
  previousAccountIds: ReadonlySet<string>,
  previousActiveId: string | undefined,
): Promise<void> {
  const writtenAccountId =
    typeof writtenAccount === "string"
      ? writtenAccount
      : writtenAccount?.accountId;
  const ownership =
    typeof writtenAccount === "string" ? undefined : writtenAccount;
  if (!writtenAccountId) return;
  await mutateStore((store) => {
    const set = store[provider];
    if (!set) return;
    const activeBeforeRollback = set.activeAccountId;
    const before = set.accounts.length;
    const writtenRow = set.accounts.find(
      (account) => account.id === writtenAccountId,
    );
    if (!writtenRow) return;

    if (ownership && writtenRow.loginWriteToken !== ownership.loginWriteToken) {
      return;
    }
    if (
      ownership?.activatedAccount &&
      activeBeforeRollback === writtenAccountId &&
      set.activeAccountToken !== ownership.activeAccountToken
    ) {
      return;
    }

    const currentGeneration = credentialGeneration(writtenRow.credential);
    const generationMatches =
      !ownership?.generation || currentGeneration === ownership.generation;
    if (!generationMatches) {
      const currentWriteKind = writtenRow.credentialWriteKind;
      // A credential refresh does not transfer active-account ownership, so it must
      // not waive rollback of activation/removal. The login-write token survives that
      // refresh; a newer login replaces it and is rejected above. Unknown writes do
      // not prove refresh-only lineage and therefore supersede the failed login.
      if (currentWriteKind !== "credential-update") return;
    }

    const writtenActivationSourceAccountId = writtenRow.activatedFromAccountId;
    const writtenActivationSourceActiveToken =
      writtenRow.activatedFromActiveToken;
    if (ownership) {
      retargetRolledBackActivation(
        set,
        ownership,
        writtenActivationSourceAccountId,
        writtenActivationSourceActiveToken,
      );
    }

    if (ownership?.createdAccount === true) {
      set.accounts = set.accounts.filter(
        (account) => account.id !== writtenAccountId,
      );
    } else {
      const previousCredential = ownership?.previousCredential;
      if (previousCredential) {
        if (generationMatches) {
          writtenRow.credential = cloneCredential(previousCredential);
          if (ownership?.previousNeedsReauth) {
            writtenRow.needsReauth = true;
          } else {
            delete writtenRow.needsReauth;
          }
          if (ownership?.previousLoginWriteToken !== undefined) {
            writtenRow.loginWriteToken = ownership.previousLoginWriteToken;
          } else {
            delete writtenRow.loginWriteToken;
          }
          delete writtenRow.credentialWriteKind;
        }
      } else if (!ownership) {
        set.accounts = set.accounts.filter(
          (account) =>
            account.id !== writtenAccountId ||
            previousAccountIds.has(account.id),
        );
      }
    }

    const removed = set.accounts.length !== before;
    if (removed && set.accounts.length === 0) {
      delete store[provider];
      return;
    }
    if (ownership && !ownership.activatedAccount) return;
    if (activeBeforeRollback !== writtenAccountId) return;
    if (ownership && set.activeAccountToken !== ownership.activeAccountToken) {
      return;
    }
    const restoreCandidates: (readonly [
      string | undefined,
      string | undefined,
    ])[] = [
      [writtenActivationSourceAccountId, writtenActivationSourceActiveToken],
      [
        ownership?.previousActiveAccountId,
        ownership?.previousActiveAccountToken,
      ],
      [previousActiveId, undefined],
    ];
    const restoreCandidate = restoreCandidates.find(
      ([accountId]) =>
        accountId !== undefined &&
        set.accounts.some((account) => account.id === accountId),
    );
    if (restoreCandidate?.[0]) {
      restoreActiveAccount(set, restoreCandidate[0], restoreCandidate[1]);
    } else {
      activateAccount(set, set.accounts[0]!.id);
    }
  });
}

/** Replace or clear a provider account set (used for transactional Kiro add-account rollback). */
export async function replaceProviderAccountSet(
  provider: string,
  set: ProviderAccountSet | null,
): Promise<void> {
  await mutateStore((store) => {
    if (!set || set.accounts.length === 0) {
      delete store[provider];
      return;
    }
    store[provider] = {
      activeAccountId: set.activeAccountId,
      ...(set.activeAccountToken !== undefined
        ? { activeAccountToken: set.activeAccountToken }
        : {}),
      accounts: set.accounts.map((account) => ({
        id: account.id,
        credential: {
          ...account.credential,
          ...(account.credential.kiro
            ? { kiro: { ...account.credential.kiro } }
            : {}),
        },
        ...persistAccountMeta(account),
      })),
    };
  });
}

export async function markAccountNeedsReauth(
  provider: string,
  accountId: string,
  needsReauth: boolean,
): Promise<void> {
  await mutateStore((store) => {
    const account = store[provider]?.accounts.find((a) => a.id === accountId);
    if (!account) return;
    if (needsReauth) account.needsReauth = true;
    else delete account.needsReauth;
  });
}

export async function mergeAccountCredential(
  provider: string,
  accountId: string,
  credential: OAuthCredentials,
  opts: {
    expectedGeneration?: string;
    afterPrePersistRead?: () => void | Promise<void>;
  } = {},
): Promise<
  { superseded: false } | { superseded: true; stored: OAuthCredentials }
> {
  const safe = normalizeCredential(credential);
  if (!safe) throw new Error("Refusing to persist invalid OAuth credential");
  return await mutateStore(async (store) => {
    await opts.afterPrePersistRead?.();
    const account = store[provider]?.accounts.find((x) => x.id === accountId);
    if (!account)
      throw new Error(`OAuth account disappeared before persist: ${provider}`);
    if (
      opts.expectedGeneration !== undefined &&
      credentialGeneration(account.credential) !== opts.expectedGeneration
    )
      return { superseded: true, stored: account.credential };
    account.credential = safe;
    account.credentialWriteKind = "credential-update";
    delete account.needsReauth;
    return { superseded: false };
  });
}
export async function markAccountNeedsReauthIfGeneration(
  provider: string,
  accountId: string,
  generation: string,
): Promise<boolean> {
  return await mutateStore((store) => {
    const account = store[provider]?.accounts.find((x) => x.id === accountId);
    if (
      !account?.credential ||
      credentialGeneration(account.credential) !== generation
    )
      return false;
    account.needsReauth = true;
    return true;
  });
}
