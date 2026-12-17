import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isContendedLockError,
  withFileLock,
  withFileLockAsync,
  type FileLockOptions,
} from "../src/lib/file-lock";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeLockOptions(
  overrides: Partial<FileLockOptions> = {},
): FileLockOptions {
  const dir = mkdtempSync(join(tmpdir(), "ocx-file-lock-test-"));
  tempDirs.push(dir);
  return {
    path: join(dir, "test.lock"),
    waitMs: 500,
    staleMs: 5_000,
    recordOwned: false,
    timeoutError: () => new Error("lock timed out"),
    ...overrides,
  };
}

function errnoError(code: string): NodeJS.ErrnoException {
  const error = new Error(
    `${code}: simulated lock error`,
  ) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe("file-lock Windows transient contention handling", () => {
  test("isContendedLockError classifies EEXIST on all platforms and EPERM/EACCES/EBUSY only on win32", () => {
    expect(isContendedLockError(errnoError("EEXIST"), "linux")).toBe("exists");
    expect(isContendedLockError(errnoError("EEXIST"), "win32")).toBe("exists");

    for (const code of ["EPERM", "EACCES", "EBUSY"] as const) {
      expect(isContendedLockError(errnoError(code), "win32")).toBe("transient");
      expect(isContendedLockError(errnoError(code), "linux")).toBe(false);
      expect(isContendedLockError(errnoError(code), "darwin")).toBe(false);
    }

    expect(isContendedLockError(errnoError("ENOENT"), "win32")).toBe(false);
    expect(isContendedLockError(errnoError("EISDIR"), "win32")).toBe(false);
  });

  for (const code of ["EPERM", "EACCES", "EBUSY"] as const) {
    test(`withFileLock retries transient Windows ${code} until lock acquisition succeeds`, () => {
      const options = makeLockOptions({ waitMs: 500 });
      let attempts = 0;

      const result = withFileLock(() => "acquired", options, {
        platform: "win32",
        openSyncFn: (...args) => {
          attempts++;
          if (attempts <= 2) throw errnoError(code);
          return openSync(...args);
        },
      });

      expect(result).toBe("acquired");
      expect(attempts).toBe(3);
      expect(existsSync(options.path)).toBe(false);
    });
  }

  test("withFileLockAsync retries transient Windows EPERM until lock acquisition succeeds", async () => {
    const options = makeLockOptions({ waitMs: 500 });
    let attempts = 0;

    const result = await withFileLockAsync(
      async () => "acquired-async",
      options,
      {
        platform: "win32",
        openSyncFn: (...args) => {
          attempts++;
          if (attempts <= 2) throw errnoError("EPERM");
          return openSync(...args);
        },
      },
    );

    expect(result).toBe("acquired-async");
    expect(attempts).toBe(3);
    expect(existsSync(options.path)).toBe(false);
  });

  test("withFileLock and withFileLockAsync throw timeoutError when Windows EPERM persists past waitMs", async () => {
    const syncOptions = makeLockOptions({ waitMs: 60 });
    let syncAttempts = 0;
    expect(() =>
      withFileLock(() => "never", syncOptions, {
        platform: "win32",
        openSyncFn: () => {
          syncAttempts++;
          throw errnoError("EPERM");
        },
      }),
    ).toThrow("lock timed out");
    expect(syncAttempts).toBeGreaterThanOrEqual(2);

    const asyncOptions = makeLockOptions({ waitMs: 60 });
    let asyncAttempts = 0;
    await expect(
      withFileLockAsync(async () => "never", asyncOptions, {
        platform: "win32",
        openSyncFn: () => {
          asyncAttempts++;
          throw errnoError("EPERM");
        },
      }),
    ).rejects.toThrow("lock timed out");
    expect(asyncAttempts).toBeGreaterThanOrEqual(2);
  });

  test("withFileLock and withFileLockAsync rethrow EPERM immediately on POSIX platforms", async () => {
    const syncOptions = makeLockOptions({ waitMs: 500 });
    let syncAttempts = 0;
    expect(() =>
      withFileLock(() => "never", syncOptions, {
        platform: "linux",
        openSyncFn: () => {
          syncAttempts++;
          throw errnoError("EPERM");
        },
      }),
    ).toThrow("EPERM: simulated lock error");
    expect(syncAttempts).toBe(1);

    const asyncOptions = makeLockOptions({ waitMs: 500 });
    let asyncAttempts = 0;
    await expect(
      withFileLockAsync(async () => "never", asyncOptions, {
        platform: "darwin",
        openSyncFn: () => {
          asyncAttempts++;
          throw errnoError("EPERM");
        },
      }),
    ).rejects.toThrow("EPERM: simulated lock error");
    expect(asyncAttempts).toBe(1);
  });

  test("withFileLock rethrows non-contended errors immediately on win32", () => {
    const options = makeLockOptions({ waitMs: 500 });
    let attempts = 0;
    expect(() =>
      withFileLock(() => "never", options, {
        platform: "win32",
        openSyncFn: () => {
          attempts++;
          throw errnoError("ENOENT");
        },
      }),
    ).toThrow("ENOENT: simulated lock error");
    expect(attempts).toBe(1);
  });
});
