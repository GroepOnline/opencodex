import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  readFileSync,
  mkdirSync,
  openSync,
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
import type {
  CodexAccountCredentialRecord,
  CodexAccountCredentials,
} from "../types";

type LegacyCodexAccountStore = Record<string, CodexAccountCredentials>;
type CodexAccountStore = Record<string, CodexAccountCredentialRecord>;
type RawCodexAccountStore = Record<
  string,
  CodexAccountCredentials | CodexAccountCredentialRecord
>;
export type CodexAccountRecordSnapshot = Readonly<
  Record<string, Readonly<CodexAccountCredentialRecord>>
>;

interface CodexAccountStoreStatFingerprint {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface CodexAccountStoreCacheEntry {
  path: string;
  fingerprint: CodexAccountStoreStatFingerprint;
  store: CodexAccountRecordSnapshot;
}

const EMPTY_SNAPSHOT: CodexAccountRecordSnapshot = Object.freeze({});
let codexAccountStoreCache: CodexAccountStoreCacheEntry | null = null;

const REFRESH_SKEW_MS = 60_000;
const REFRESH_LOCK_STALE_MS = 60_000;
const REFRESH_LOCK_WAIT_MS = REFRESH_LOCK_STALE_MS + 5_000;
const REFRESH_LOCK_POLL_MS = 50;

function codexAccountsPath(): string {
  return join(getConfigDir(), "codex-accounts.json");
}

export function loadCodexAccountStore(): LegacyCodexAccountStore {
  const records = loadCodexAccountRecordSnapshot();
  const credentials: LegacyCodexAccountStore = {};
  for (const [id, record] of Object.entries(records)) {
    if (record.deletedAt == null && record.credential) {
      credentials[id] = cloneCredential(record.credential);
    }
  }
  return credentials;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isCredential(value: unknown): value is CodexAccountCredentials {
  return (
    isObject(value) &&
    typeof value.accessToken === "string" &&
    typeof value.refreshToken === "string" &&
    typeof value.expiresAt === "number" &&
    typeof value.chatgptAccountId === "string"
  );
}

function isCredentialRecord(
  value: unknown,
): value is CodexAccountCredentialRecord {
  return (
    isObject(value) &&
    typeof value.generation === "number" &&
    (value.credential === undefined || isCredential(value.credential)) &&
    (value.refreshGrantFingerprint === undefined ||
      typeof value.refreshGrantFingerprint === "string") &&
    (value.deletedAt === undefined || typeof value.deletedAt === "number") &&
    (value.replacedAt === undefined || typeof value.replacedAt === "number") &&
    (value.lastCodexValidatedAt === undefined ||
      typeof value.lastCodexValidatedAt === "number") &&
    (value.lastCodexValidationStatus === undefined ||
      value.lastCodexValidationStatus === "ok" ||
      value.lastCodexValidationStatus === "failed") &&
    (value.lastCodexValidationError === undefined ||
      typeof value.lastCodexValidationError === "string")
  );
}

export function refreshGrantFingerprintForToken(refreshToken: string): string {
  return createHash("sha256")
    .update(`codex-refresh-grant:${refreshToken}`)
    .digest("hex");
}

function recordGrantFingerprint(
  record: CodexAccountCredentialRecord,
): string | undefined {
  return (
    record.refreshGrantFingerprint ??
    (record.credential
      ? refreshGrantFingerprintForToken(record.credential.refreshToken)
      : undefined)
  );
}

function normalizeRecord(
  value: CodexAccountCredentials | CodexAccountCredentialRecord | undefined,
): CodexAccountCredentialRecord | undefined {
  if (!value) return undefined;
  if (isCredentialRecord(value)) {
    const refreshGrantFingerprint = recordGrantFingerprint(value);
    return refreshGrantFingerprint
      ? { ...value, refreshGrantFingerprint }
      : value;
  }
  if (isCredential(value)) {
    return {
      credential: value,
      generation: 0,
      refreshGrantFingerprint: refreshGrantFingerprintForToken(
        value.refreshToken,
      ),
    };
  }
  return undefined;
}

function cloneCredential(
  cred: CodexAccountCredentials,
): CodexAccountCredentials {
  return { ...cred };
}

function cloneCredentialRecord(
  record: CodexAccountCredentialRecord,
): CodexAccountCredentialRecord {
  return {
    generation: record.generation,
    ...(record.credential
      ? { credential: cloneCredential(record.credential) }
      : {}),
    ...(record.refreshGrantFingerprint !== undefined
      ? { refreshGrantFingerprint: record.refreshGrantFingerprint }
      : {}),
    ...(record.deletedAt !== undefined ? { deletedAt: record.deletedAt } : {}),
    ...(record.replacedAt !== undefined
      ? { replacedAt: record.replacedAt }
      : {}),
    ...(record.lastCodexValidatedAt !== undefined
      ? { lastCodexValidatedAt: record.lastCodexValidatedAt }
      : {}),
    ...(record.lastCodexValidationStatus !== undefined
      ? { lastCodexValidationStatus: record.lastCodexValidationStatus }
      : {}),
    ...(record.lastCodexValidationError !== undefined
      ? { lastCodexValidationError: record.lastCodexValidationError }
      : {}),
  };
}

function freezeCodexAccountStore(
  store: CodexAccountStore,
): CodexAccountRecordSnapshot {
  const frozen: Record<string, Readonly<CodexAccountCredentialRecord>> = {};
  for (const [id, record] of Object.entries(store)) {
    const cloned = cloneCredentialRecord(record);
    if (cloned.credential) Object.freeze(cloned.credential);
    frozen[id] = Object.freeze(cloned);
  }
  return Object.freeze(frozen);
}

function readStatFingerprint(
  path: string,
): CodexAccountStoreStatFingerprint | null {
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
    const code = errCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

function sameStatFingerprint(
  a: CodexAccountStoreStatFingerprint,
  b: CodexAccountStoreStatFingerprint,
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

// An empty store and a replaced codex-accounts.json both miss the file cache.
// Avoid a directory chmod on every such read, but recheck permissions even on
// the same inode. Windows ACLs cannot be inferred from POSIX mode bits.
function hardenCodexDirectoryForRead(): void {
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

function updateCodexAccountStoreCacheAfterPersist(
  path: string,
  store: CodexAccountStore,
): void {
  try {
    const fingerprint = readStatFingerprint(path);
    if (!fingerprint) {
      codexAccountStoreCache = null;
      return;
    }
    const normalized: CodexAccountStore = {};
    for (const [id, value] of Object.entries(store)) {
      const record = normalizeRecord(value);
      if (record) normalized[id] = record;
    }
    codexAccountStoreCache = {
      path,
      fingerprint,
      store: freezeCodexAccountStore(normalized),
    };
  } catch {
    codexAccountStoreCache = null;
  }
}

function loadCodexAccountRecordStore(options?: {
  bypassCache?: boolean;
}): CodexAccountStore {
  const bypassCache = options?.bypassCache === true;
  const path = codexAccountsPath();

  if (
    !bypassCache &&
    codexAccountStoreCache &&
    codexAccountStoreCache.path === path
  ) {
    try {
      const current = readStatFingerprint(path);
      if (
        current &&
        sameStatFingerprint(codexAccountStoreCache.fingerprint, current)
      ) {
        return codexAccountStoreCache.store as CodexAccountStore;
      }
      if (!current) {
        codexAccountStoreCache = null;
        hardenCodexDirectoryForRead();
        return EMPTY_SNAPSHOT as CodexAccountStore;
      }
    } catch {
      codexAccountStoreCache = null;
    }
  }

  hardenCodexDirectoryForRead();
  hardenExistingSecret(path);

  // A file that disappeared or became unreadable after stat is not corrupt
  // JSON. Do not copy a replacement file or commit over an unreadable store.
  let current: CodexAccountStoreStatFingerprint | null;
  let rawText: string;
  try {
    current = readStatFingerprint(path);
    if (!current) {
      codexAccountStoreCache = null;
      return bypassCache ? {} : (EMPTY_SNAPSHOT as CodexAccountStore);
    }
    rawText = readFileSync(path, "utf-8");
  } catch (error) {
    codexAccountStoreCache = null;
    if (bypassCache) {
      throw new Error(
        "Cannot update the Codex account store after a failed read",
        {
          cause: error,
        },
      );
    }
    return EMPTY_SNAPSHOT as CodexAccountStore;
  }

  try {
    const raw = JSON.parse(rawText) as RawCodexAccountStore;
    const normalized: CodexAccountStore = {};
    for (const [id, value] of Object.entries(raw)) {
      const record = normalizeRecord(value);
      if (record) normalized[id] = record;
    }
    if (!bypassCache) {
      const frozen = freezeCodexAccountStore(normalized);
      codexAccountStoreCache = {
        path,
        fingerprint: current,
        store: frozen,
      };
      return frozen as CodexAccountStore;
    }
    return normalized;
  } catch {
    codexAccountStoreCache = null;
    backupInvalidConfig(path);
    return bypassCache ? {} : (EMPTY_SNAPSHOT as CodexAccountStore);
  }
}

export function loadCodexAccountRecordSnapshot(): CodexAccountRecordSnapshot {
  return loadCodexAccountRecordStore();
}

export function hasCodexAccountCredentialInSnapshot(
  snapshot: CodexAccountRecordSnapshot,
  id: string,
): boolean {
  const record = snapshot[id];
  return !!record && record.deletedAt == null && !!record.credential;
}

export function getCodexAccountCredentialFromSnapshot(
  snapshot: CodexAccountRecordSnapshot,
  id: string,
): CodexAccountCredentials | null {
  const record = snapshot[id];
  if (!record || record.deletedAt != null || !record.credential) return null;
  return cloneCredential(record.credential);
}

export function readCodexAccountRecordFromSnapshot(
  snapshot: CodexAccountRecordSnapshot,
  id: string,
): CodexAccountCredentialRecord | null {
  const record = snapshot[id];
  return record ? cloneCredentialRecord(record) : null;
}

export function isCodexAccountGenerationLiveInSnapshot(
  snapshot: CodexAccountRecordSnapshot,
  id: string,
  generation: number,
): boolean {
  const record = snapshot[id];
  return (
    !!record?.credential &&
    record.deletedAt == null &&
    record.generation === generation
  );
}

function persist(store: CodexAccountStore): void {
  const dir = getConfigDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  hardenConfigDir();
  const path = codexAccountsPath();
  codexAccountStoreCache = null;
  atomicWriteFile(path, JSON.stringify(store, null, 2) + "\n");
  hardenExistingSecret(path);
  updateCodexAccountStoreCacheAfterPersist(path, store);
}

function preservedValidationMetadata(
  record: CodexAccountCredentialRecord | undefined,
): Pick<
  CodexAccountCredentialRecord,
  | "lastCodexValidatedAt"
  | "lastCodexValidationStatus"
  | "lastCodexValidationError"
> {
  return {
    ...(record?.lastCodexValidatedAt !== undefined
      ? { lastCodexValidatedAt: record.lastCodexValidatedAt }
      : {}),
    ...(record?.lastCodexValidationStatus !== undefined
      ? { lastCodexValidationStatus: record.lastCodexValidationStatus }
      : {}),
    ...(record?.lastCodexValidationError !== undefined
      ? { lastCodexValidationError: record.lastCodexValidationError }
      : {}),
  };
}

export function getCodexAccountCredential(
  id: string,
): CodexAccountCredentials | null {
  return getCodexAccountCredentialFromSnapshot(
    loadCodexAccountRecordSnapshot(),
    id,
  );
}

export function saveCodexAccountCredential(
  id: string,
  cred: CodexAccountCredentials,
): void {
  const store = loadCodexAccountRecordStore({ bypassCache: true });
  const current = store[id];
  const refreshGrantFingerprint =
    current?.credential?.refreshToken === cred.refreshToken
      ? (current.refreshGrantFingerprint ??
        refreshGrantFingerprintForToken(cred.refreshToken))
      : refreshGrantFingerprintForToken(cred.refreshToken);
  store[id] = {
    credential: cloneCredential(cred),
    generation: (current?.generation ?? 0) + 1,
    refreshGrantFingerprint,
    replacedAt: current ? Date.now() : undefined,
    ...preservedValidationMetadata(current),
  };
  persist(store);
}

export function markCodexAccountValidated(
  id: string,
  atMs: number = Date.now(),
): void {
  const store = loadCodexAccountRecordStore({ bypassCache: true });
  const current = store[id];
  if (!current || current.deletedAt != null || !current.credential) return;
  store[id] = {
    ...current,
    lastCodexValidatedAt: atMs,
    lastCodexValidationStatus: "ok",
    lastCodexValidationError: undefined,
  };
  persist(store);
}

export function markCodexAccountValidationFailed(
  id: string,
  reason: string,
): void {
  const store = loadCodexAccountRecordStore({ bypassCache: true });
  const current = store[id];
  if (!current || current.deletedAt != null || !current.credential) return;
  store[id] = {
    ...current,
    lastCodexValidationStatus: "failed",
    lastCodexValidationError: reason,
  };
  persist(store);
}

export function removeCodexAccountCredential(id: string): void {
  tombstoneCodexAccount(id);
}

export function listCodexAccountIds(): string[] {
  const records = loadCodexAccountRecordSnapshot();
  const ids: string[] = [];
  for (const [id, record] of Object.entries(records)) {
    if (record.deletedAt == null && record.credential) ids.push(id);
  }
  return ids;
}

export function readCodexAccountRecord(
  id: string,
): CodexAccountCredentialRecord | null {
  return readCodexAccountRecordFromSnapshot(
    loadCodexAccountRecordSnapshot(),
    id,
  );
}

export function isCodexAccountGenerationLive(
  id: string,
  generation: number,
): boolean {
  return isCodexAccountGenerationLiveInSnapshot(
    loadCodexAccountRecordSnapshot(),
    id,
    generation,
  );
}

export function saveCodexAccountCredentialIfGeneration(
  id: string,
  generation: number,
  cred: CodexAccountCredentials,
): boolean {
  const store = loadCodexAccountRecordStore({ bypassCache: true });
  const current = store[id];
  if (
    !current ||
    current.generation !== generation ||
    current.deletedAt != null ||
    !current.credential
  ) {
    return false;
  }
  const refreshGrantFingerprint =
    current.credential.refreshToken === cred.refreshToken
      ? (current.refreshGrantFingerprint ??
        refreshGrantFingerprintForToken(cred.refreshToken))
      : refreshGrantFingerprintForToken(cred.refreshToken);
  store[id] = {
    credential: cloneCredential(cred),
    generation: generation + 1,
    refreshGrantFingerprint,
    replacedAt: current.replacedAt,
    ...preservedValidationMetadata(current),
  };
  persist(store);
  return true;
}

export function tombstoneCodexAccount(id: string): number {
  const store = loadCodexAccountRecordStore({ bypassCache: true });
  const current = store[id];
  const generation = (current?.generation ?? 0) + 1;
  store[id] = { generation, deletedAt: Date.now() };
  persist(store);
  return generation;
}

const CHATGPT_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CHATGPT_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

export class TokenRefreshError extends Error {
  reason: "expired" | "revoked" | "unknown";
  constructor(reason: "expired" | "revoked" | "unknown", message: string) {
    super(message);
    this.name = "TokenRefreshError";
    this.reason = reason;
  }
}

export class CodexCredentialGenerationConflictError extends Error {
  constructor(message = "Codex account changed during refresh") {
    super(message);
    this.name = "CodexCredentialGenerationConflictError";
  }
}

export class CodexCredentialRefreshLockTimeoutError extends Error {
  constructor(message = "Timed out waiting for Codex account refresh lock") {
    super(message);
    this.name = "CodexCredentialRefreshLockTimeoutError";
  }
}

type CodexTokenResult = {
  accessToken: string;
  chatgptAccountId: string;
  generation: number;
};
type CodexRefreshResult = CodexTokenResult & {
  credential?: CodexAccountCredentials;
};
const refreshLocks = new Map<string, Promise<CodexRefreshResult>>();

function codexRefreshLockPath(lockKey: string): string {
  const digest = createHash("sha256")
    .update(lockKey)
    .digest("hex")
    .slice(0, 32);
  return join(getConfigDir(), `codex-refresh-${digest}.lock`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

function isRefreshLockStale(path: string): boolean {
  try {
    hardenExistingSecret(path);
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
      acquiredAt?: unknown;
    };
    return (
      typeof parsed.acquiredAt !== "number" ||
      Date.now() - parsed.acquiredAt > REFRESH_LOCK_STALE_MS
    );
  } catch {
    return true;
  }
}

async function withCodexRefreshFileLock<T>(
  lockKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  hardenConfigDir();
  const dir = getConfigDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });

  const path = codexRefreshLockPath(lockKey);
  const deadline = Date.now() + REFRESH_LOCK_WAIT_MS;
  let fd: number | null = null;
  while (fd == null) {
    try {
      fd = openSync(path, "wx", 0o600);
      writeFileSync(
        fd,
        JSON.stringify({ acquiredAt: Date.now(), pid: process.pid }) + "\n",
      );
      break;
    } catch (err) {
      if (errCode(err) !== "EEXIST") throw err;
      if (isRefreshLockStale(path)) {
        try {
          unlinkSync(path);
        } catch (unlinkErr) {
          if (errCode(unlinkErr) !== "ENOENT") throw unlinkErr;
        }
        continue;
      }
      if (Date.now() >= deadline)
        throw new CodexCredentialRefreshLockTimeoutError();
      await sleep(REFRESH_LOCK_POLL_MS);
    }
  }

  try {
    return await fn();
  } finally {
    if (fd != null) closeSync(fd);
    try {
      unlinkSync(path);
    } catch (err) {
      if (errCode(err) !== "ENOENT") throw err;
    }
  }
}

function findFreshCredentialForGrant(
  refreshGrantFingerprint: string,
  excludeId: string,
): CodexAccountCredentials | null {
  const now = Date.now();
  const records = loadCodexAccountRecordSnapshot();
  for (const [candidateId, candidate] of Object.entries(records)) {
    if (
      candidateId === excludeId ||
      candidate.deletedAt != null ||
      !candidate.credential
    )
      continue;
    if (recordGrantFingerprint(candidate) !== refreshGrantFingerprint) continue;
    if (candidate.credential.expiresAt > now + REFRESH_SKEW_MS)
      return cloneCredential(candidate.credential);
  }
  return null;
}

export async function getValidCodexToken(
  id: string,
): Promise<CodexTokenResult> {
  const record = readCodexAccountRecord(id);
  const cred = record?.deletedAt == null ? record?.credential : undefined;
  if (!record || !cred)
    throw new Error(
      "Codex account credential is unavailable; reauthenticate the account.",
    );
  const refreshGrantFingerprint = recordGrantFingerprint(record);
  if (!refreshGrantFingerprint)
    throw new Error(
      "Codex account credential is unavailable; reauthenticate the account.",
    );

  if (cred.expiresAt > Date.now() + REFRESH_SKEW_MS) {
    return {
      accessToken: cred.accessToken,
      chatgptAccountId: cred.chatgptAccountId,
      generation: record.generation,
    };
  }

  const existing = refreshLocks.get(refreshGrantFingerprint);
  if (existing) {
    const refreshed = await existing;
    const current = readCodexAccountRecord(id);
    const currentCred =
      current?.deletedAt == null ? current?.credential : undefined;
    if (
      current &&
      currentCred &&
      refreshed.credential &&
      recordGrantFingerprint(current) === refreshGrantFingerprint
    ) {
      if (
        !saveCodexAccountCredentialIfGeneration(
          id,
          current.generation,
          refreshed.credential,
        )
      ) {
        throw new CodexCredentialGenerationConflictError();
      }
      return {
        accessToken: refreshed.credential.accessToken,
        chatgptAccountId: refreshed.credential.chatgptAccountId,
        generation: current.generation + 1,
      };
    }
    return getValidCodexToken(id);
  }

  const refreshPromise = withCodexRefreshFileLock(
    refreshGrantFingerprint,
    async (): Promise<CodexRefreshResult> => {
      const lockedRecord = readCodexAccountRecord(id);
      const lockedCred =
        lockedRecord?.deletedAt == null ? lockedRecord?.credential : undefined;
      if (!lockedRecord || !lockedCred)
        throw new CodexCredentialGenerationConflictError();
      const startGeneration = lockedRecord.generation;
      const lockedRefreshGrantFingerprint =
        recordGrantFingerprint(lockedRecord);
      if (lockedRefreshGrantFingerprint !== refreshGrantFingerprint) {
        if (lockedCred.expiresAt > Date.now() + REFRESH_SKEW_MS) {
          return {
            accessToken: lockedCred.accessToken,
            chatgptAccountId: lockedCred.chatgptAccountId,
            generation: startGeneration,
            credential: lockedCred,
          };
        }
        throw new CodexCredentialGenerationConflictError();
      }
      if (lockedCred.expiresAt > Date.now() + REFRESH_SKEW_MS) {
        return {
          accessToken: lockedCred.accessToken,
          chatgptAccountId: lockedCred.chatgptAccountId,
          generation: startGeneration,
          credential: lockedCred,
        };
      }
      const sameGrantFreshCredential = findFreshCredentialForGrant(
        refreshGrantFingerprint,
        id,
      );
      if (sameGrantFreshCredential) {
        if (
          !saveCodexAccountCredentialIfGeneration(
            id,
            startGeneration,
            sameGrantFreshCredential,
          )
        ) {
          throw new CodexCredentialGenerationConflictError();
        }
        return {
          accessToken: sameGrantFreshCredential.accessToken,
          chatgptAccountId: sameGrantFreshCredential.chatgptAccountId,
          generation: startGeneration + 1,
          credential: sameGrantFreshCredential,
        };
      }
      const res = await fetch(CHATGPT_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: CHATGPT_CLIENT_ID,
          refresh_token: lockedCred.refreshToken,
        }).toString(),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        let errDesc: string;
        try {
          const parsed = JSON.parse(errText) as {
            error?: string;
            error_description?: string;
          };
          errDesc =
            [parsed.error, parsed.error_description]
              .filter(Boolean)
              .join(": ") || `HTTP ${res.status}`;
        } catch {
          errDesc = `HTTP ${res.status}`;
        }
        const reason =
          errDesc.includes("invalidated") || errDesc.includes("revoked")
            ? ("revoked" as const)
            : errDesc.includes("expired")
              ? ("expired" as const)
              : ("unknown" as const);
        throw new TokenRefreshError(
          reason,
          `Codex token refresh failed (${reason}); reauthenticate the account.`,
        );
      }
      const data = (await res.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in: number;
      };

      const updated: CodexAccountCredentials = {
        accessToken: data.access_token,
        refreshToken: data.refresh_token ?? lockedCred.refreshToken,
        expiresAt: Date.now() + data.expires_in * 1000,
        chatgptAccountId: lockedCred.chatgptAccountId,
      };
      if (
        !saveCodexAccountCredentialIfGeneration(id, startGeneration, updated)
      ) {
        throw new CodexCredentialGenerationConflictError();
      }
      return {
        accessToken: updated.accessToken,
        chatgptAccountId: updated.chatgptAccountId,
        generation: startGeneration + 1,
        credential: updated,
      };
    },
  ).finally(() => {
    refreshLocks.delete(refreshGrantFingerprint);
  });

  refreshLocks.set(refreshGrantFingerprint, refreshPromise);
  const result = await refreshPromise;
  return {
    accessToken: result.accessToken,
    chatgptAccountId: result.chatgptAccountId,
    generation: result.generation,
  };
}
