import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { getConfigDir } from "../config";
import { withFileLock } from "../lib/file-lock";
import { hardenSecretDir, hardenSecretPath } from "../lib/windows-secret-acl";
import { isManagementRole, type ManagementRole } from "./management-rbac";

export type StoredOidcIdentity = {
  email: string;
  sub: string;
  groups?: string[];
  role?: ManagementRole;
};

export type StoredOidcSession = {
  identity: StoredOidcIdentity;
  accessToken?: string;
  refreshToken?: string;
  accessTokenExpiresAt?: number;
  expiresAt: number;
  lastVerifiedAt?: number;
  transientErrorCount?: number;
};

export type StoredOidcTokenUpdate = {
  identity?: StoredOidcIdentity;
  accessToken?: string;
  refreshToken?: string;
  accessTokenExpiresAt?: number;
  expiresAt?: number;
  lastVerifiedAt?: number;
  transientErrorCount?: number;
};

const OIDC_SESSION_KEY_FILE = "oidc-session-key";
const OIDC_SESSION_DB_FILE = "oidc-sessions.sqlite";
const KEY_BYTES = 32;
const KEY_FILE_MAX_BYTES = 256;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const ENC_PREFIX = "v1:";
const BUSY_TIMEOUT_MS = 5_000;
const DEFAULT_PRUNE_INTERVAL_MS = 5 * 60_000;

interface SessionRow {
  session_id_hash: string;
  identity_json: string;
  access_token_enc: string | null;
  refresh_token_enc: string | null;
  access_token_expires_at: number | null;
  expires_at: number;
  last_verified_at: number | null;
  transient_error_count: number;
}

interface StoreHandle {
  configDir: string;
  dbPath: string;
  keyPath: string;
  key: Buffer;
  db: Database;
}

let activeHandle: StoreHandle | null = null;
let pruneTimer: ReturnType<typeof setInterval> | null = null;
let pruneIntervalMs = DEFAULT_PRUNE_INTERVAL_MS;

function stopPruneTimer(): void {
  if (!pruneTimer) return;
  clearInterval(pruneTimer);
  pruneTimer = null;
}

function startPruneTimer(): void {
  stopPruneTimer();
  const interval = Math.max(10, pruneIntervalMs);
  pruneTimer = setInterval(() => {
    try {
      if (activeHandle) pruneOidcSessions();
    } catch {
      /* best effort */
    }
  }, interval);
  pruneTimer.unref?.();
}

export function setOidcPruneIntervalForTests(intervalMs: number | null): void {
  pruneIntervalMs =
    typeof intervalMs === "number" &&
    Number.isFinite(intervalMs) &&
    intervalMs > 0
      ? intervalMs
      : DEFAULT_PRUNE_INTERVAL_MS;
  if (activeHandle) {
    startPruneTimer();
  }
}

export function oidcSessionKeyPath(configDir = getConfigDir()): string {
  return join(configDir, OIDC_SESSION_KEY_FILE);
}

export function oidcSessionDbPath(configDir = getConfigDir()): string {
  return join(configDir, OIDC_SESSION_DB_FILE);
}

export function hashOidcSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function removeBestEffort(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* best effort */
  }
}

function assertSafeSecretDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("OIDC session directory is not a regular directory");
  }
  chmodSync(path, 0o700);
  const hardened = hardenSecretDir(path, { required: true });
  if (!hardened.ok) {
    throw new Error("OIDC session directory ACL hardening did not complete");
  }
}

function hardenExistingRegularFile(path: string, label: string): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} is not a regular file`);
  }
  chmodSync(path, 0o600);
  const hardened = hardenSecretPath(path, { required: true });
  if (!hardened.ok) {
    throw new Error(`${label} ACL hardening did not complete`);
  }
}

function readExistingKey(path: string): Buffer {
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.size > KEY_FILE_MAX_BYTES
  ) {
    throw new Error("OIDC session key path is not a regular secret file");
  }
  chmodSync(path, 0o600);
  const hardened = hardenSecretPath(path, { required: true });
  if (!hardened.ok) {
    throw new Error("OIDC session key ACL hardening did not complete");
  }
  const encoded = readFileSync(path, "utf8").trim();
  const decoded = Buffer.from(encoded, "base64url");
  if (decoded.length !== KEY_BYTES) {
    throw new Error("OIDC session key file is invalid");
  }
  return decoded;
}

function createKeyFile(path: string): Buffer {
  const directory = dirname(path);
  const key = randomBytes(KEY_BYTES);
  const temporary = join(directory, `.${randomUUID()}.oidc-key.tmp`);
  let linked = false;
  let fd: number | null = null;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, `${key.toString("base64url")}\n`, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(temporary, 0o600);
    const tmpHardened = hardenSecretPath(temporary, { required: true });
    if (!tmpHardened.ok) {
      throw new Error(
        "OIDC session key temporary ACL hardening did not complete",
      );
    }
    try {
      linkSync(temporary, path);
      linked = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return readExistingKey(path);
      }
      throw error;
    }
    const finalHardened = hardenSecretPath(path, { required: true });
    if (!finalHardened.ok) {
      throw new Error("OIDC session key ACL hardening did not complete");
    }
    return key;
  } catch (error) {
    if (linked) removeBestEffort(path);
    throw error;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* best effort */
      }
    }
    removeBestEffort(temporary);
  }
}

function loadOrCreateSessionKey(keyPath: string): Buffer {
  try {
    return readExistingKey(keyPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return createKeyFile(keyPath);
  }
}

function ensureHardenedDbFile(dbPath: string): void {
  if (!existsSync(dbPath)) {
    const fd = openSync(dbPath, "a", 0o600);
    closeSync(fd);
  }
  hardenExistingRegularFile(dbPath, "OIDC session database");
}

function hardenSqliteSidecarsBestEffort(dbPath: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${dbPath}${suffix}`;
    try {
      if (!existsSync(sidecar)) continue;
      const stat = lstatSync(sidecar);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        chmodSync(sidecar, 0o600);
        hardenSecretPath(sidecar, { required: false });
      }
    } catch {
      /* best effort for transient WAL/SHM sidecars */
    }
  }
}

function initSchema(db: Database): void {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
  const journalMode = (
    db.query("PRAGMA journal_mode;").get() as { journal_mode?: string } | null
  )?.journal_mode?.toLowerCase();
  if (journalMode !== "wal") db.exec(`PRAGMA journal_mode = WAL;`);
  let transactionOpen = false;
  try {
    db.exec("BEGIN IMMEDIATE;");
    transactionOpen = true;
    db.exec(`
      CREATE TABLE IF NOT EXISTS oidc_sessions (
        session_id_hash TEXT PRIMARY KEY,
        identity_json TEXT NOT NULL,
        access_token_enc TEXT,
        refresh_token_enc TEXT,
        access_token_expires_at INTEGER,
        expires_at INTEGER NOT NULL,
        last_verified_at INTEGER,
        transient_error_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_oidc_sessions_expires_at
        ON oidc_sessions(expires_at);
    `);
    const columns = db.query("PRAGMA table_info(oidc_sessions)").all() as {
      name: string;
    }[];
    const columnNames = new Set(columns.map((column) => column.name));
    if (!columnNames.has("last_verified_at")) {
      db.exec("ALTER TABLE oidc_sessions ADD COLUMN last_verified_at INTEGER;");
    }
    if (!columnNames.has("transient_error_count")) {
      db.exec(
        "ALTER TABLE oidc_sessions ADD COLUMN transient_error_count INTEGER NOT NULL DEFAULT 0;",
      );
    }
    db.exec("COMMIT;");
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        /* best effort rollback before rethrowing the migration failure */
      }
    }
    throw error;
  }
}

function openHandle(): StoreHandle {
  const configDir = getConfigDir();
  if (activeHandle && activeHandle.configDir === configDir) {
    return activeHandle;
  }
  closeOidcSessionStore();
  assertSafeSecretDirectory(configDir);
  const keyPath = oidcSessionKeyPath(configDir);
  const dbPath = oidcSessionDbPath(configDir);
  const key = loadOrCreateSessionKey(keyPath);
  ensureHardenedDbFile(dbPath);
  const db = withFileLock(
    () => {
      const migrationDb = new Database(dbPath);
      try {
        initSchema(migrationDb);
        return migrationDb;
      } catch (error) {
        migrationDb.close();
        throw error;
      }
    },
    {
      path: join(configDir, "oidc-sessions-migrate.lock"),
      waitMs: 10_000,
      staleMs: 60_000,
      recordOwned: true,
      timeoutError: () =>
        new Error(
          "OIDC session database migration is locked by another opencodex process",
        ),
    },
  );
  hardenSqliteSidecarsBestEffort(dbPath);
  activeHandle = { configDir, dbPath, keyPath, key, db };
  startPruneTimer();
  return activeHandle;
}

function encryptSecret(key: Buffer, plaintext: string, aad: string): string {
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString("base64url")}:${tag.toString("base64url")}:${ciphertext.toString("base64url")}`;
}

function decryptSecret(
  key: Buffer,
  encoded: string,
  aad: string,
): string | null {
  if (!encoded.startsWith(ENC_PREFIX)) return null;
  const parts = encoded.slice(ENC_PREFIX.length).split(":");
  if (parts.length !== 3) return null;
  const [ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || dataB64 === undefined) return null;
  try {
    const iv = Buffer.from(ivB64, "base64url");
    const tag = Buffer.from(tagB64, "base64url");
    const ciphertext = Buffer.from(dataB64, "base64url");
    if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_TAG_BYTES) return null;
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

function parseStoredIdentity(raw: string): StoredOidcIdentity | null {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredOidcIdentity>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.email !== "string" ||
      !parsed.email ||
      typeof parsed.sub !== "string" ||
      !parsed.sub
    ) {
      return null;
    }
    if (
      parsed.groups !== undefined &&
      (!Array.isArray(parsed.groups) ||
        parsed.groups.some((group) => typeof group !== "string"))
    ) {
      return null;
    }
    if (parsed.role !== undefined && !isManagementRole(parsed.role)) {
      return null;
    }
    return {
      email: parsed.email,
      sub: parsed.sub,
      ...(parsed.groups !== undefined ? { groups: parsed.groups } : {}),
      ...(parsed.role !== undefined ? { role: parsed.role } : {}),
    };
  } catch {
    return null;
  }
}

function decodeSessionRow(
  row: SessionRow,
  key: Buffer,
): StoredOidcSession | null {
  const identity = parseStoredIdentity(row.identity_json);
  if (!identity) return null;
  let accessToken: string | undefined;
  if (row.access_token_enc !== null) {
    const decrypted = decryptSecret(
      key,
      row.access_token_enc,
      `${row.session_id_hash}:access_token`,
    );
    if (decrypted === null) return null;
    accessToken = decrypted;
  }
  let refreshToken: string | undefined;
  if (row.refresh_token_enc !== null) {
    const decrypted = decryptSecret(
      key,
      row.refresh_token_enc,
      `${row.session_id_hash}:refresh_token`,
    );
    if (decrypted === null) return null;
    refreshToken = decrypted;
  }
  return {
    identity,
    ...(accessToken ? { accessToken } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(typeof row.access_token_expires_at === "number"
      ? { accessTokenExpiresAt: row.access_token_expires_at }
      : {}),
    expiresAt: row.expires_at,
    ...(typeof row.last_verified_at === "number"
      ? { lastVerifiedAt: row.last_verified_at }
      : {}),
    ...(typeof row.transient_error_count === "number"
      ? { transientErrorCount: row.transient_error_count }
      : {}),
  };
}

let lastPruneAt = 0;
let onSessionDeleted: ((sessionIdHash: string) => void) | null = null;

function notifySessionDeleted(sessionIdHash: string): void {
  if (!onSessionDeleted) return;
  try {
    onSessionDeleted(sessionIdHash);
  } catch {
    /* best effort — row deletion already committed */
  }
}

export function setOidcSessionDeleteListener(
  listener: ((sessionIdHash: string) => void) | null,
): void {
  onSessionDeleted = listener;
}

export function closeOidcSessionStore(): void {
  stopPruneTimer();
  lastPruneAt = 0;
  if (!activeHandle) return;
  try {
    activeHandle.db.close();
  } catch {
    /* ignore close errors */
  }
  activeHandle = null;
}

export function clearOidcSessionStore(): void {
  lastPruneAt = 0;
  if (activeHandle) {
    try {
      const rows = activeHandle.db
        .query("SELECT session_id_hash FROM oidc_sessions")
        .all() as { session_id_hash: string }[];
      activeHandle.db.exec("DELETE FROM oidc_sessions;");
      for (const row of rows) notifySessionDeleted(row.session_id_hash);
    } catch {
      /* ignore */
    }
  }
  closeOidcSessionStore();
}

export function pruneOidcSessions(
  now = Date.now(),
  minIntervalMs = 0,
): boolean {
  if (
    minIntervalMs > 0 &&
    lastPruneAt > 0 &&
    now - lastPruneAt < minIntervalMs
  ) {
    return false;
  }
  const handle = openHandle();
  const tx = handle.db.transaction((): string[] => {
    const expiredRows = handle.db
      .query("SELECT session_id_hash FROM oidc_sessions WHERE expires_at <= ?1")
      .all(now) as { session_id_hash: string }[];
    if (expiredRows.length > 0) {
      handle.db
        .query("DELETE FROM oidc_sessions WHERE expires_at <= ?1")
        .run(now);
    }
    return expiredRows.map((row) => row.session_id_hash);
  });
  const prunedHashes = tx.immediate();
  lastPruneAt = now;
  for (const hash of prunedHashes) {
    notifySessionDeleted(hash);
  }
  return true;
}

export function putOidcSession(
  token: string,
  record: StoredOidcSession,
  limit: number,
  now = Date.now(),
): void {
  const handle = openHandle();
  const sessionIdHash = hashOidcSessionToken(token);
  const accessTokenEnc = record.accessToken
    ? encryptSecret(
        handle.key,
        record.accessToken,
        `${sessionIdHash}:access_token`,
      )
    : null;
  const refreshTokenEnc = record.refreshToken
    ? encryptSecret(
        handle.key,
        record.refreshToken,
        `${sessionIdHash}:refresh_token`,
      )
    : null;
  const identityJson = JSON.stringify(record.identity);
  const accessTokenExpiresAt =
    typeof record.accessTokenExpiresAt === "number"
      ? record.accessTokenExpiresAt
      : null;
  const lastVerifiedAt =
    typeof record.lastVerifiedAt === "number" ? record.lastVerifiedAt : null;
  const transientErrorCount =
    typeof record.transientErrorCount === "number"
      ? Math.max(0, Math.floor(record.transientErrorCount))
      : 0;

  const tx = handle.db.transaction((): string[] => {
    const expiredRows = handle.db
      .query("SELECT session_id_hash FROM oidc_sessions WHERE expires_at <= ?1")
      .all(now) as { session_id_hash: string }[];
    handle.db
      .query("DELETE FROM oidc_sessions WHERE expires_at <= ?1")
      .run(now);
    handle.db
      .query(
        `INSERT OR REPLACE INTO oidc_sessions (
          session_id_hash,
          identity_json,
          access_token_enc,
          refresh_token_enc,
          access_token_expires_at,
          expires_at,
          last_verified_at,
          transient_error_count,
          created_at,
          updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`,
      )
      .run(
        sessionIdHash,
        identityJson,
        accessTokenEnc,
        refreshTokenEnc,
        accessTokenExpiresAt,
        record.expiresAt,
        lastVerifiedAt,
        transientErrorCount,
        now,
      );
    const keepCount = Math.max(1, limit);
    const countRow = handle.db
      .query("SELECT COUNT(*) AS count FROM oidc_sessions")
      .get() as { count: number };
    const overflowCount = Math.max(0, countRow.count - keepCount);
    const overflowRows = overflowCount
      ? (handle.db
          .query(
            `SELECT session_id_hash FROM oidc_sessions
             WHERE session_id_hash != ?1
             ORDER BY updated_at ASC, created_at ASC, session_id_hash ASC
             LIMIT ?2`,
          )
          .all(sessionIdHash, overflowCount) as {
          session_id_hash: string;
        }[])
      : [];
    for (const row of overflowRows) {
      handle.db
        .query("DELETE FROM oidc_sessions WHERE session_id_hash = ?1")
        .run(row.session_id_hash);
    }
    const evicted = new Set<string>();
    for (const row of expiredRows) {
      if (row.session_id_hash !== sessionIdHash) {
        evicted.add(row.session_id_hash);
      }
    }
    for (const row of overflowRows) {
      evicted.add(row.session_id_hash);
    }
    return [...evicted];
  });
  const evictedHashes = tx.immediate();
  for (const hash of evictedHashes) {
    notifySessionDeleted(hash);
  }
  hardenSqliteSidecarsBestEffort(handle.dbPath);
}

export function getOidcSession(
  token: string,
  now = Date.now(),
): StoredOidcSession | null {
  const handle = openHandle();
  const sessionIdHash = hashOidcSessionToken(token);
  const row = handle.db
    .query(
      `SELECT session_id_hash, identity_json, access_token_enc, refresh_token_enc,
              access_token_expires_at, expires_at, last_verified_at, transient_error_count
       FROM oidc_sessions
       WHERE session_id_hash = ?1`,
    )
    .get(sessionIdHash) as SessionRow | null;
  if (!row) return null;
  if (row.expires_at <= now) {
    return null;
  }
  const decoded = decodeSessionRow(row, handle.key);
  if (!decoded) {
    return null;
  }
  return decoded;
}

export function touchOidcSessionVerified(
  token: string,
  verifiedAt = Date.now(),
): void {
  const handle = openHandle();
  const sessionIdHash = hashOidcSessionToken(token);
  handle.db
    .query(
      `UPDATE oidc_sessions
       SET last_verified_at = ?2,
           transient_error_count = 0,
           updated_at = ?2
       WHERE session_id_hash = ?1`,
    )
    .run(sessionIdHash, verifiedAt);
}

export function recordOidcSessionTransientError(
  token: string,
  now = Date.now(),
): void {
  const handle = openHandle();
  const sessionIdHash = hashOidcSessionToken(token);
  handle.db
    .query(
      `UPDATE oidc_sessions
       SET transient_error_count = transient_error_count + 1,
           updated_at = ?2
       WHERE session_id_hash = ?1`,
    )
    .run(sessionIdHash, now);
}

export function updateOidcSessionTokens(
  token: string,
  patch: StoredOidcTokenUpdate,
  now = Date.now(),
): StoredOidcSession | null {
  const handle = openHandle();
  const sessionIdHash = hashOidcSessionToken(token);
  const tx = handle.db.transaction((): StoredOidcSession | null => {
    const existingRow = handle.db
      .query(
        `SELECT session_id_hash, identity_json, access_token_enc, refresh_token_enc,
                access_token_expires_at, expires_at, last_verified_at, transient_error_count
         FROM oidc_sessions
         WHERE session_id_hash = ?1`,
      )
      .get(sessionIdHash) as SessionRow | null;
    if (!existingRow) return null;
    const existing = decodeSessionRow(existingRow, handle.key);
    if (!existing) {
      handle.db
        .query("DELETE FROM oidc_sessions WHERE session_id_hash = ?1")
        .run(sessionIdHash);
      return null;
    }
    const accessTokenRotated =
      patch.accessToken !== undefined &&
      patch.accessToken !== existing.accessToken;
    const keepVerifiedAt =
      patch.lastVerifiedAt !== undefined
        ? { lastVerifiedAt: patch.lastVerifiedAt }
        : !accessTokenRotated && existing.lastVerifiedAt !== undefined
          ? { lastVerifiedAt: existing.lastVerifiedAt }
          : {};
    const next: StoredOidcSession = {
      identity: patch.identity ?? existing.identity,
      accessToken: patch.accessToken ?? existing.accessToken,
      refreshToken: patch.refreshToken ?? existing.refreshToken,
      accessTokenExpiresAt:
        patch.accessTokenExpiresAt ?? existing.accessTokenExpiresAt,
      expiresAt: patch.expiresAt ?? existing.expiresAt,
      ...keepVerifiedAt,
      transientErrorCount:
        patch.transientErrorCount ?? existing.transientErrorCount ?? 0,
    };
    const accessTokenEnc = next.accessToken
      ? encryptSecret(
          handle.key,
          next.accessToken,
          `${sessionIdHash}:access_token`,
        )
      : null;
    const refreshTokenEnc = next.refreshToken
      ? encryptSecret(
          handle.key,
          next.refreshToken,
          `${sessionIdHash}:refresh_token`,
        )
      : null;
    const result = handle.db
      .query(
        `UPDATE oidc_sessions
         SET identity_json = ?2,
             access_token_enc = ?3,
             refresh_token_enc = ?4,
             access_token_expires_at = ?5,
             expires_at = ?6,
             last_verified_at = ?7,
             transient_error_count = ?8,
             updated_at = ?9
         WHERE session_id_hash = ?1`,
      )
      .run(
        sessionIdHash,
        JSON.stringify(next.identity),
        accessTokenEnc,
        refreshTokenEnc,
        typeof next.accessTokenExpiresAt === "number"
          ? next.accessTokenExpiresAt
          : null,
        next.expiresAt,
        typeof next.lastVerifiedAt === "number" ? next.lastVerifiedAt : null,
        typeof next.transientErrorCount === "number"
          ? Math.max(0, Math.floor(next.transientErrorCount))
          : 0,
        now,
      );
    return result.changes > 0 ? next : null;
  });
  const updated = tx.immediate();
  hardenSqliteSidecarsBestEffort(handle.dbPath);
  return updated;
}

export function deleteOidcSession(token: string): void {
  const handle = openHandle();
  const sessionIdHash = hashOidcSessionToken(token);
  const result = handle.db
    .query("DELETE FROM oidc_sessions WHERE session_id_hash = ?1")
    .run(sessionIdHash);
  if (result.changes > 0) notifySessionDeleted(sessionIdHash);
}
