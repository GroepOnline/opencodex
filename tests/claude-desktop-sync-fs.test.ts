import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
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
});
