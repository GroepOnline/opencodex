import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { renameAtomicFile } from "../config";
import { hardenSecretPath } from "../lib/windows-secret-acl";

export const MAX_LIBRARY_BYTES = 4 * 1024 * 1024;
/** Pre-sync snapshots hold gateway credentials: keep a short rollback window, not an archive. */
const KEEP_SYNC_BACKUPS = 3;

export class DesktopSyncError extends Error {}

export function isRecordObject(
  value: unknown,
): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function assertLibraryDirectory(path: string): void {
  for (let current = resolve(path); ; current = dirname(current)) {
    try {
      const stat = lstatSync(current);
      if (
        process.platform === "darwin" &&
        current === "/var" &&
        stat.isSymbolicLink() &&
        realpathSync(current) === "/private/var"
      )
        continue;
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new DesktopSyncError(
          "Claude Desktop sync refuses a non-directory or symbolic-link library path",
        );
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR") {
        throw new DesktopSyncError(
          "Claude Desktop sync refuses a non-directory or symbolic-link library path",
        );
      }
      if (code !== "ENOENT") throw error;
    }
    if (dirname(current) === current) break;
  }
}

export function assertRegularFile(path: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.size > MAX_LIBRARY_BYTES
  ) {
    throw new DesktopSyncError(
      "Claude Desktop sync refuses a non-regular or oversized configuration file",
    );
  }
}

export function readObject(path: string): Record<string, unknown> {
  assertRegularFile(path);
  if (!existsSync(path)) return {};
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new DesktopSyncError(
      "Claude Desktop sync configuration is not valid JSON",
    );
  }
  if (!isRecordObject(value))
    throw new DesktopSyncError(
      "Claude Desktop sync configuration has an invalid shape",
    );
  return value;
}

export function protectFile(path: string): void {
  chmodSync(path, 0o600);
  if (!hardenSecretPath(path, { required: true }).ok) {
    throw new DesktopSyncError(
      "Claude Desktop sync could not protect a configuration file",
    );
  }
}

export function writeProtectedFile(
  path: string,
  content: string | Buffer,
  harden: (path: string) => void,
): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    harden(path);
    writeFileSync(fd, content);
  } catch (error) {
    try {
      ftruncateSync(fd, 0);
    } catch {
      /* removal is attempted after closing the handle */
    }
    try {
      closeSync(fd);
    } catch {
      /* best effort close before unlinking */
    }
    try {
      unlinkSync(path);
    } catch {
      /* hardening failed before any secret bytes were written */
    }
    throw error;
  }
  closeSync(fd);
}

export function writeProtectedAtomic(
  path: string,
  content: string | Buffer,
  harden: (path: string) => void,
): void {
  const temp = `${path}.ocx.${process.pid}.${randomUUID()}.tmp`;
  writeProtectedFile(temp, content, harden);
  try {
    renameAtomicFile(temp, path);
  } catch (error) {
    try {
      truncateSync(temp, 0);
    } catch {
      /* the temporary file was protected before writing */
    }
    try {
      unlinkSync(temp);
    } catch {
      /* preserve protected residual rather than replacing the destination */
    }
    throw error;
  }
}

/** Keep the newest KEEP_SYNC_BACKUPS snapshots of one file; scrub before unlinking since they hold secrets. */
export function pruneSyncBackups(path: string, keep: string): void {
  try {
    const dir = dirname(path);
    const prefix = `${path.slice(dir.length + 1)}.before-sync-`;
    const backups: { path: string; mtimeMs: number }[] = [];
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith(".bak")) continue;
      const candidatePath = join(dir, name);
      try {
        const stat = lstatSync(candidatePath);
        if (stat.isFile() && !stat.isSymbolicLink()) {
          backups.push({ path: candidatePath, mtimeMs: stat.mtimeMs });
        }
      } catch {
        /* snapshot vanished concurrently; continue pruning remaining backups */
      }
    }
    backups.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of backups.slice(KEEP_SYNC_BACKUPS)) {
      if (old.path === keep) continue;
      try {
        truncateSync(old.path, 0);
      } catch {
        /* best effort scrub */
      }
      try {
        unlinkSync(old.path);
      } catch {
        /* retention is best effort and must never fail a sync */
      }
    }
  } catch {
    /* retention is best effort and must never fail a sync */
  }
}
