import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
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
import { basename, dirname, join, resolve } from "node:path";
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

export type ProtectedFileWriteDeps = {
  close?: typeof closeSync;
};

function cleanupFailedProtectedWrite(
  fd: number,
  path: string,
  closeWasAttempted = false,
): void {
  if (!closeWasAttempted) {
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
  }
  try {
    unlinkSync(path);
  } catch {
    /* preserve the failure boundary without hiding the original error */
  }
}

export function writeProtectedFile(
  path: string,
  content: string | Buffer,
  harden: (path: string) => void,
  deps?: ProtectedFileWriteDeps,
): void {
  const fd = openSync(path, "wx", 0o600);
  const closeFile = deps?.close ?? closeSync;
  try {
    harden(path);
    writeFileSync(fd, content);
  } catch (error) {
    cleanupFailedProtectedWrite(fd, path);
    throw error;
  }
  try {
    closeFile(fd);
  } catch (error) {
    cleanupFailedProtectedWrite(fd, path, true);
    throw error;
  }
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

/**
 * Open and inspect the backup before truncating it. `O_NOFOLLOW` rejects a symlink
 * swapped in after the initial lstat where the platform supports it, and the inode/ctime
 * comparison prevents a swapped entry from being scrubbed or unlinked. Hard-linked
 * files are only unlinked, never truncated, because truncation would erase every link.
 */
function scrubAndUnlinkBackup(path: string, expected: Stats): void {
  let fd: number | null = null;
  let shouldUnlink = false;
  let postScrubStat: Stats | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    const sameFile =
      stat.dev === expected.dev &&
      stat.ino === expected.ino &&
      stat.ctimeMs === expected.ctimeMs;
    shouldUnlink = sameFile;
    if (sameFile && stat.isFile() && stat.nlink === 1) {
      ftruncateSync(fd, 0);
    }
    if (sameFile) {
      postScrubStat = fstatSync(fd);
    }
  } catch {
    /* If the file could not be opened, preserve the previous best-effort removal behavior. */
    shouldUnlink = fd === null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* best effort close */
      }
    }
  }
  if (!shouldUnlink) return;
  try {
    if (postScrubStat !== null) {
      const current = lstatSync(path);
      if (
        current.dev !== postScrubStat.dev ||
        current.ino !== postScrubStat.ino ||
        current.ctimeMs !== postScrubStat.ctimeMs
      ) {
        return;
      }
    }
    unlinkSync(path);
  } catch {
    /* retention is best effort and must never fail a sync */
  }
}

/** Keep the newest KEEP_SYNC_BACKUPS snapshots of one file; scrub before unlinking since they hold secrets. */
export function pruneSyncBackups(path: string, keep: string): void {
  try {
    const dir = dirname(path);
    const prefix = `${basename(path)}.before-sync-`;
    const backups: { path: string; stat: Stats }[] = [];
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith(".bak")) continue;
      const candidatePath = join(dir, name);
      try {
        const stat = lstatSync(candidatePath);
        if (stat.isFile() && !stat.isSymbolicLink()) {
          backups.push({ path: candidatePath, stat });
        }
      } catch {
        /* snapshot vanished concurrently; continue pruning remaining backups */
      }
    }
    backups.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    const keepExists = backups.some((backup) => backup.path === keep);
    const nonKeepBudget = Math.max(0, KEEP_SYNC_BACKUPS - (keepExists ? 1 : 0));
    let retainedNonKeep = 0;
    for (const old of backups) {
      if (old.path === keep) continue;
      if (retainedNonKeep < nonKeepBudget) {
        retainedNonKeep += 1;
        continue;
      }
      scrubAndUnlinkBackup(old.path, old.stat);
    }
  } catch {
    /* retention is best effort and must never fail a sync */
  }
}
