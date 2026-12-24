import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DesktopSyncError,
  assertLibraryDirectory,
  pruneSyncBackups,
  readObject,
  writeProtectedFile,
} from "../src/claude/desktop-sync-fs";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocx-desktop-sync-fs-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("claude desktop-sync-fs", () => {
  test("assertLibraryDirectory throws DesktopSyncError on ENOTDIR when an ancestor is a regular file", () => {
    const dir = makeTempDir();
    const blockerFile = join(dir, "not-a-dir");
    writeFileSync(blockerFile, "x");
    const nestedPath = join(blockerFile, "library");

    expect(() => assertLibraryDirectory(nestedPath)).toThrow(DesktopSyncError);
  });

  test("readObject throws DesktopSyncError on empty or malformed JSON", () => {
    const dir = makeTempDir();
    const emptyPath = join(dir, "empty.json");
    const malformedPath = join(dir, "malformed.json");
    writeFileSync(emptyPath, "");
    writeFileSync(malformedPath, "{not-json");

    expect(() => readObject(emptyPath)).toThrow(DesktopSyncError);
    expect(() => readObject(malformedPath)).toThrow(DesktopSyncError);
  });

  test("pruneSyncBackups keeps the newest three snapshots and removes older ones", () => {
    const dir = makeTempDir();
    const target = join(dir, "_meta.json");
    writeFileSync(target, "{}");

    const nowSec = Math.floor(Date.now() / 1000);
    const created: string[] = [];
    for (let i = 0; i < 5; i++) {
      const bak = join(dir, `_meta.json.before-sync-${i}.bak`);
      writeFileSync(bak, `backup-${i}`);
      const mtime = new Date((nowSec - (5 - i) * 10) * 1000);
      utimesSync(bak, mtime, mtime);
      created.push(bak);
    }

    pruneSyncBackups(target, created[4]);

    expect(existsSync(created[0])).toBe(false);
    expect(existsSync(created[1])).toBe(false);
    expect(existsSync(created[2])).toBe(true);
    expect(existsSync(created[3])).toBe(true);
    expect(existsSync(created[4])).toBe(true);
  });

  test("pruneSyncBackups derives the backup prefix from the basename for relative paths", () => {
    const dir = makeTempDir();
    const target = join(dir, "_meta.json");
    writeFileSync(target, "{}");
    const backups: string[] = [];
    const nowSec = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 4; i++) {
      const backup = join(dir, `_meta.json.before-sync-relative-${i}.bak`);
      writeFileSync(backup, `backup-${i}`);
      const mtime = new Date((nowSec - (4 - i) * 10) * 1000);
      utimesSync(backup, mtime, mtime);
      backups.push(backup);
    }

    const previous = process.cwd();
    process.chdir(dir);
    try {
      pruneSyncBackups("_meta.json", "");
    } finally {
      process.chdir(previous);
    }

    expect(existsSync(backups[0]!)).toBe(false);
    expect(existsSync(backups[1]!)).toBe(true);
    expect(existsSync(backups[2]!)).toBe(true);
    expect(existsSync(backups[3]!)).toBe(true);
  });

  test("pruneSyncBackups counts an older kept snapshot toward the retention limit", () => {
    const dir = makeTempDir();
    const target = join(dir, "_meta.json");
    writeFileSync(target, "{}");

    const nowSec = Math.floor(Date.now() / 1000);
    const created: string[] = [];
    for (let i = 0; i < 5; i++) {
      const bak = join(dir, `_meta.json.before-sync-${i}.bak`);
      writeFileSync(bak, `backup-${i}`);
      const mtime = new Date((nowSec - (5 - i) * 10) * 1000);
      utimesSync(bak, mtime, mtime);
      created.push(bak);
    }

    pruneSyncBackups(target, created[0]);

    expect(existsSync(created[0])).toBe(true);
    expect(existsSync(created[1])).toBe(false);
    expect(existsSync(created[2])).toBe(false);
    expect(existsSync(created[3])).toBe(true);
    expect(existsSync(created[4])).toBe(true);
  });

  test("writeProtectedFile removes the file when close fails after a complete write", () => {
    const dir = makeTempDir();
    const target = join(dir, "close-failure-secret.json");
    let closeCalls = 0;

    expect(() =>
      writeProtectedFile(target, "secret", () => undefined, {
        close: () => {
          closeCalls += 1;
          throw new Error("close failed");
        },
      }),
    ).toThrow("close failed");
    expect(existsSync(target)).toBe(false);
    expect(closeCalls).toBe(1);
  });

  test("pruneSyncBackups unlinks hard-linked backups without truncating the shared inode", () => {
    const dir = makeTempDir();
    const target = join(dir, "_meta.json");
    const victim = join(dir, "victim.json");
    writeFileSync(target, "{}");
    writeFileSync(victim, "victim-secret");

    const nowSec = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 3; i++) {
      const bak = join(dir, `_meta.json.before-sync-new-${i}.bak`);
      writeFileSync(bak, `new-backup-${i}`);
      const mtime = new Date((nowSec - i) * 1000);
      utimesSync(bak, mtime, mtime);
    }
    const hardlinked = join(dir, "_meta.json.before-sync-old.bak");
    linkSync(victim, hardlinked);
    const oldTime = new Date((nowSec - 60) * 1000);
    utimesSync(hardlinked, oldTime, oldTime);

    pruneSyncBackups(target, "");

    expect(existsSync(hardlinked)).toBe(false);
    expect(readFileSync(victim, "utf8")).toBe("victim-secret");
  });
});
