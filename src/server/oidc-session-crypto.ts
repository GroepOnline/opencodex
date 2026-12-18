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
import { hardenSecretDir, hardenSecretPath } from "../lib/windows-secret-acl";

const KEY_BYTES = 32;
const KEY_FILE_MAX_BYTES = 256;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const ENC_PREFIX = "v1:";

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

export function loadOrCreateSessionKey(keyPath: string): Buffer {
  try {
    return readExistingKey(keyPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return createKeyFile(keyPath);
  }
}

export function ensureHardenedDbFile(dbPath: string): void {
  if (!existsSync(dbPath)) {
    const fd = openSync(dbPath, "a", 0o600);
    closeSync(fd);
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
        hardenSecretPath(sidecar, { required: false });
      }
    } catch {
      /* best effort for transient WAL/SHM sidecars */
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
