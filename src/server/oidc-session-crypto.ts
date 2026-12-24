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
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { hardenSecretDir, hardenSecretPath } from "../lib/windows-secret-acl";

const KEY_BYTES = 32;
const KEY_FILE_MAX_BYTES = 256;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const ENC_PREFIX = "v1:";
const ORPHAN_KEY_TMP_MAX_AGE_MS = 60_000;
const ORPHAN_KEY_TMP_RE = /^\..+\.oidc-key\.tmp$/;
const KEY_PUBLISH_LOCK_TIMEOUT_MS = 5_000;
const LINK_FALLBACK_CODES = new Set([
  "ENOTSUP",
  "EOPNOTSUPP",
  "EPERM",
  "ENOSYS",
  "EXDEV",
]);

export type LoadOrCreateKeyOptions = {
  linkFn?: (existingPath: string, newPath: string) => void;
  renameFn?: (existingPath: string, newPath: string) => void;
  nowMs?: number;
  lockTimeoutMs?: number;
};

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

function removeDirBestEffort(path: string): void {
  try {
    rmdirSync(path);
  } catch {
    /* best effort */
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Hard-link publication is atomic and exclusive. Where links are unsupported,
 * this lock directory preserves the same invariant around an atomic rename:
 * one publisher completes a fully written temporary key before it becomes visible.
 * Every publisher uses the lock, including hard-link capable ones, so mixed
 * filesystems/processes cannot overwrite each other's published key. The lock is
 * never broken while held: after a crash startup fails closed instead of racing a
 * publisher that is still alive.
 */
function acquireKeyPublishLock(
  path: string,
  timeoutMs = KEY_PUBLISH_LOCK_TIMEOUT_MS,
): () => void {
  const lockPath = `${path}.publish-lock`;
  const startedMs = Date.now();
  for (;;) {
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      return () => removeDirBestEffort(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() - startedMs >= timeoutMs) {
        throw new Error(
          "OIDC session key publish lock timed out (.publish-lock still present; verify no other OpenCodex process is starting, then remove the stale .publish-lock directory next to the OIDC session key file)",
        );
      }
      sleepSync(10);
    }
  }
}

export function assertSafeSecretDirectory(path: string): void {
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

function cleanupOrphanedKeyTempFiles(directory: string, nowMs: number): void {
  try {
    for (const entry of readdirSync(directory)) {
      if (!ORPHAN_KEY_TMP_RE.test(entry)) continue;
      const candidate = join(directory, entry);
      try {
        const stat = lstatSync(candidate);
        if (
          stat.isFile() &&
          !stat.isSymbolicLink() &&
          nowMs - stat.mtimeMs >= ORPHAN_KEY_TMP_MAX_AGE_MS
        ) {
          unlinkSync(candidate);
        }
      } catch {
        /* best effort per orphaned temp file */
      }
    }
  } catch {
    /* best effort directory scan */
  }
}

function createKeyFile(path: string, options?: LoadOrCreateKeyOptions): Buffer {
  const directory = dirname(path);
  const nowMs = options?.nowMs ?? Date.now();
  cleanupOrphanedKeyTempFiles(directory, nowMs);
  const key = randomBytes(KEY_BYTES);
  const temporary = join(directory, `.${randomUUID()}.oidc-key.tmp`);
  const publishLink = options?.linkFn ?? linkSync;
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

    const releasePublishLock = acquireKeyPublishLock(
      path,
      options?.lockTimeoutMs,
    );
    try {
      try {
        return readExistingKey(path);
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code !== "ENOENT") {
          throw readError;
        }
      }

      try {
        publishLink(temporary, path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (code === "EEXIST") {
          return readExistingKey(path);
        }
        if (!LINK_FALLBACK_CODES.has(code)) {
          throw error;
        }
        try {
          return readExistingKey(path);
        } catch (readError) {
          if ((readError as NodeJS.ErrnoException).code !== "ENOENT") {
            throw readError;
          }
        }
        (options?.renameFn ?? renameSync)(temporary, path);
      }

      const finalHardened = hardenSecretPath(path, { required: true });
      if (!finalHardened.ok) {
        throw new Error("OIDC session key ACL hardening did not complete");
      }
      return key;
    } finally {
      releasePublishLock();
    }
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

export function loadOrCreateSessionKey(
  keyPath: string,
  options?: LoadOrCreateKeyOptions,
): Buffer {
  cleanupOrphanedKeyTempFiles(dirname(keyPath), options?.nowMs ?? Date.now());
  try {
    return readExistingKey(keyPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return createKeyFile(keyPath, options);
  }
}

export function ensureHardenedDbFile(dbPath: string): void {
  try {
    lstatSync(dbPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      const fd = openSync(dbPath, "wx", 0o600);
      closeSync(fd);
    } catch (openError) {
      if ((openError as NodeJS.ErrnoException).code !== "EEXIST") {
        throw openError;
      }
    }
  }
  hardenExistingRegularFile(dbPath, "OIDC session database");
}

export function hardenSqliteSidecarsBestEffort(dbPath: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${dbPath}${suffix}`;
    try {
      if (!existsSync(sidecar)) continue;
      const stat = lstatSync(sidecar);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        chmodSync(sidecar, 0o600);
        const hardened = hardenSecretPath(sidecar, { required: false });
        if (!hardened.ok) {
          process.stderr.write(
            `[oidc] SQLite ${suffix} sidecar ACL hardening did not complete${hardened.diagnostics ? `: ${hardened.diagnostics}` : ""}\n`,
          );
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      const code =
        error instanceof Error && "code" in error
          ? String((error as NodeJS.ErrnoException).code)
          : "unknown";
      process.stderr.write(
        `[oidc] SQLite ${suffix} sidecar permission hardening failed (${code})\n`,
      );
    }
  }
}

export function encryptSecret(
  key: Buffer,
  plaintext: string,
  aad: string,
): string {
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

export function decryptSecret(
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
