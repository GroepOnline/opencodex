import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

function lockedVersion(lockText: string, name: string): string {
  const match = lockText.match(new RegExp(`"${name}": \\["${name}@([^"]+)`));
  if (!match) throw new Error(`${name} missing from lockfile`);
  return match[1];
}

function atLeast(version: string, floor: string): boolean {
  const parts = version.split(".").map(Number);
  const min = floor.split(".").map(Number);
  for (let index = 0; index < min.length; index += 1) {
    if ((parts[index] ?? 0) !== min[index])
      return (parts[index] ?? 0) > min[index];
  }
  return true;
}

describe("dependency security floors", () => {
  test("root lockfile resolves cross-spawn outside the vulnerable range", () => {
    expect(
      atLeast(
        lockedVersion(readFileSync("bun.lock", "utf8"), "cross-spawn"),
        "7.1.1",
      ),
    ).toBe(true);
  });

  test("gui lockfile resolves cross-spawn outside the vulnerable range", () => {
    expect(
      atLeast(
        lockedVersion(readFileSync("gui/bun.lock", "utf8"), "cross-spawn"),
        "7.1.1",
      ),
    ).toBe(true);
  });

  test("gui lockfile resolves dompurify outside the vulnerable range", () => {
    expect(
      atLeast(
        lockedVersion(readFileSync("gui/bun.lock", "utf8"), "dompurify"),
        "3.5.0",
      ),
    ).toBe(true);
  });

  test("gui lockfile resolves vite outside the vulnerable range", () => {
    expect(
      atLeast(
        lockedVersion(readFileSync("gui/bun.lock", "utf8"), "vite"),
        "8.3.7",
      ),
    ).toBe(true);
  });
});
