import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resetHardenedStateForTests,
  setIcaclsRunnerForTests,
  setPlatformForTests,
} from "../src/lib/windows-secret-acl";
import {
  checkAccessTokenResourceLocally,
  idTokenHasMatchingResource,
  introspectionResourceValid,
  jwtResourceValid,
  userinfoResourceValid,
} from "../src/server/oidc/resource";
import {
  ensureHardenedDbFile,
  hardenSqliteSidecarsBestEffort,
  loadOrCreateSessionKey,
} from "../src/server/oidc-session-crypto";

function unsignedJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "ES256" })).toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

describe("OIDC resource URI boundary matching", () => {
  test("canonicalizes origin-only URLs with or without trailing slash", () => {
    const origin = "https://ocx.chefgroep.online";
    const originSlash = "https://ocx.chefgroep.online/";

    expect(userinfoResourceValid({ resource: originSlash }, origin, true)).toBe(
      true,
    );
    expect(userinfoResourceValid({ resource: origin }, originSlash, true)).toBe(
      true,
    );
    expect(
      idTokenHasMatchingResource(
        unsignedJwt({ resource: originSlash }),
        origin,
      ),
    ).toBe(true);
    expect(introspectionResourceValid({ resource: originSlash }, origin)).toBe(
      true,
    );
    expect(
      jwtResourceValid({ resource: originSlash }, origin, "client-1"),
    ).toBe(true);
    expect(
      checkAccessTokenResourceLocally(
        unsignedJwt({ resource: originSlash }),
        origin,
      ),
    ).toBe("verified");
  });

  test("does not collapse root resources across custom schemes into null", () => {
    const serviceA = "myapp://service-a";
    const serviceASlash = "myapp://service-a/";
    const serviceB = "myapp://service-b/";

    expect(
      userinfoResourceValid({ resource: serviceASlash }, serviceA, true),
    ).toBe(true);
    expect(userinfoResourceValid({ resource: serviceB }, serviceA, true)).toBe(
      false,
    );
    expect(
      jwtResourceValid({ resource: serviceB }, serviceASlash, "client-1"),
    ).toBe(false);
  });

  test("preserves exact path-segment and trailing-slash boundaries on path-based resources", () => {
    const base = "https://ocx.chefgroep.online/v1";
    const trailingSlash = "https://ocx.chefgroep.online/v1/";
    const siblingPrefix = "https://ocx.chefgroep.online/v10";
    const subPath = "https://ocx.chefgroep.online/v1/admin";
    const originOnly = "https://ocx.chefgroep.online";
    const doubleSlash = "https://ocx.chefgroep.online//";
    const hostSuffix = "https://ocx.chefgroep.online.evil.test/v1";
    const differentPort = "https://ocx.chefgroep.online:8443/v1";

    // Exact matches succeed
    expect(userinfoResourceValid({ resource: base }, base, true)).toBe(true);
    expect(
      userinfoResourceValid({ resource: trailingSlash }, trailingSlash, true),
    ).toBe(true);

    // Distinct path/prefix/origin variants fail closed across all validators
    for (const candidate of [
      trailingSlash,
      siblingPrefix,
      subPath,
      originOnly,
      doubleSlash,
      hostSuffix,
      differentPort,
    ]) {
      expect(userinfoResourceValid({ resource: candidate }, base, true)).toBe(
        false,
      );
      expect(
        idTokenHasMatchingResource(unsignedJwt({ resource: candidate }), base),
      ).toBe(false);
      expect(introspectionResourceValid({ resource: candidate }, base)).toBe(
        false,
      );
      expect(jwtResourceValid({ resource: candidate }, base, "client-1")).toBe(
        false,
      );
      expect(
        checkAccessTokenResourceLocally(
          unsignedJwt({ resource: candidate }),
          base,
        ),
      ).toBe("mismatch");
    }

    // Reverse direction: configured /v1/ must reject /v1
    expect(userinfoResourceValid({ resource: base }, trailingSlash, true)).toBe(
      false,
    );
    expect(
      jwtResourceValid({ resource: base }, trailingSlash, "client-1"),
    ).toBe(false);

    // Double slash on origin must not match origin-only resource
    expect(
      userinfoResourceValid({ resource: doubleSlash }, originOnly, true),
    ).toBe(false);

    // Non-URL fallback preserves trailing slash (fail-closed)
    expect(
      userinfoResourceValid({ resource: "urn:ocx:api/" }, "urn:ocx:api", true),
    ).toBe(false);

    // Userinfo falls back to aud when resource claim is omitted
    expect(userinfoResourceValid({ aud: base }, base, true)).toBe(true);
    expect(
      userinfoResourceValid({ aud: [siblingPrefix, base] }, base, true),
    ).toBe(true);
    expect(userinfoResourceValid({ aud: siblingPrefix }, base, true)).toBe(
      false,
    );
  });
});

describe("OIDC session crypto hardening", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    setPlatformForTests(null);
    setIcaclsRunnerForTests(null);
    resetHardenedStateForTests();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "ocx-oidc-crypto-"));
    tempDirs.push(dir);
    return dir;
  }

  test("loadOrCreateSessionKey cleans up stale orphaned .oidc-key.tmp files while preserving fresh ones", () => {
    const dir = makeTempDir();
    const keyPath = join(dir, "oidc-session-key");
    const staleTmp = join(dir, ".stale-orphan.oidc-key.tmp");
    const freshTmp = join(dir, ".fresh-active.oidc-key.tmp");
    writeFileSync(staleTmp, "stale-key-material\n", { mode: 0o600 });
    writeFileSync(freshTmp, "fresh-key-material\n", { mode: 0o600 });

    const nowMs = Date.now();
    const oldTime = new Date(nowMs - 120_000);
    utimesSync(staleTmp, oldTime, oldTime);

    const key = loadOrCreateSessionKey(keyPath, { nowMs });
    expect(key.length).toBe(32);
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(freshTmp)).toBe(true);
  });

  test("loadOrCreateSessionKey falls back to exclusive create when linkSync is unsupported and later reads do not republish", () => {
    const dir = makeTempDir();
    const keyPath = join(dir, "oidc-session-key");

    const key = loadOrCreateSessionKey(keyPath, {
      linkFn: () => {
        const err = new Error(
          "hard links not supported",
        ) as NodeJS.ErrnoException;
        err.code = "ENOTSUP";
        throw err;
      },
    });
    expect(key.length).toBe(32);
    expect(existsSync(keyPath)).toBe(true);
    const persisted = readFileSync(keyPath, "utf8").trim();
    expect(Buffer.from(persisted, "base64url").equals(key)).toBe(true);

    // Subsequent call reads the same key without attempting another publication.
    let secondLinkCalls = 0;
    const secondRead = loadOrCreateSessionKey(keyPath, {
      linkFn: () => {
        secondLinkCalls += 1;
        const err = new Error(
          "hard links not supported",
        ) as NodeJS.ErrnoException;
        err.code = "EOPNOTSUPP";
        throw err;
      },
    });
    expect(secondRead.equals(key)).toBe(true);
    expect(secondLinkCalls).toBe(0);
  });

  test("hard-link fallback publishes a complete temporary key atomically", () => {
    const dir = makeTempDir();
    const keyPath = join(dir, "oidc-session-key");
    let observedTempBytes = "";

    const key = loadOrCreateSessionKey(keyPath, {
      linkFn: () => {
        const err = new Error(
          "hard links not supported",
        ) as NodeJS.ErrnoException;
        err.code = "ENOTSUP";
        throw err;
      },
      renameFn: (temporary, destination) => {
        expect(existsSync(destination)).toBe(false);
        observedTempBytes = readFileSync(temporary, "utf8");
        expect(Buffer.from(observedTempBytes.trim(), "base64url").length).toBe(
          32,
        );
        renameSync(temporary, destination);
      },
    });

    expect(observedTempBytes).not.toBe("");
    expect(
      Buffer.from(readFileSync(keyPath, "utf8").trim(), "base64url").equals(
        key,
      ),
    ).toBe(true);
    expect(existsSync(`${keyPath}.publish-lock`)).toBe(false);
  });

  test("hard-link publication happens inside the shared publish lock", () => {
    const dir = makeTempDir();
    const keyPath = join(dir, "oidc-session-key");
    let lockVisibleDuringPublish = false;

    const key = loadOrCreateSessionKey(keyPath, {
      linkFn: (temporary, destination) => {
        lockVisibleDuringPublish = existsSync(`${destination}.publish-lock`);
        linkSync(temporary, destination);
      },
    });

    expect(key.length).toBe(32);
    expect(lockVisibleDuringPublish).toBe(true);
    expect(existsSync(`${keyPath}.publish-lock`)).toBe(false);
  });

  test("fallback never overwrites a key published concurrently by a link-capable process", () => {
    const dir = makeTempDir();
    const keyPath = join(dir, "oidc-session-key");
    const foreignKey = Buffer.alloc(32, 7);
    let renameAttempts = 0;

    const key = loadOrCreateSessionKey(keyPath, {
      linkFn: () => {
        writeFileSync(keyPath, `${foreignKey.toString("base64url")}\n`, {
          mode: 0o600,
        });
        const err = new Error(
          "hard links not supported",
        ) as NodeJS.ErrnoException;
        err.code = "ENOTSUP";
        throw err;
      },
      renameFn: () => {
        renameAttempts += 1;
        throw new Error("rename must not overwrite the concurrent key");
      },
    });

    expect(key.equals(foreignKey)).toBe(true);
    expect(renameAttempts).toBe(0);
    expect(
      Buffer.from(readFileSync(keyPath, "utf8").trim(), "base64url").equals(
        foreignKey,
      ),
    ).toBe(true);
  });

  test("post-publish hardening failure keeps the published key for subsequent readers", () => {
    const dir = makeTempDir();
    const keyPath = join(dir, "oidc-session-key");
    const previousUser = process.env.USERNAME;
    const previousDomain = process.env.USERDOMAIN;
    process.env.USERNAME = "testuser";
    delete process.env.USERDOMAIN;
    setPlatformForTests("win32");
    setIcaclsRunnerForTests((args) => {
      if (args[0] === keyPath) {
        return { success: false, exitCode: 5, timedOut: false, stdout: "" };
      }
      return { success: true, exitCode: 0, timedOut: false, stdout: "" };
    });

    try {
      expect(() => loadOrCreateSessionKey(keyPath)).toThrow();
      expect(existsSync(keyPath)).toBe(true);
      const persisted = readFileSync(keyPath, "utf8").trim();
      expect(Buffer.from(persisted, "base64url").length).toBe(32);

      setIcaclsRunnerForTests(() => ({
        success: true,
        exitCode: 0,
        timedOut: false,
        stdout: "",
      }));
      const reread = loadOrCreateSessionKey(keyPath);
      expect(reread.equals(Buffer.from(persisted, "base64url"))).toBe(true);
    } finally {
      if (previousUser === undefined) delete process.env.USERNAME;
      else process.env.USERNAME = previousUser;
      if (previousDomain === undefined) delete process.env.USERDOMAIN;
      else process.env.USERDOMAIN = previousDomain;
    }
  });

  test("hard-link fallback leaves no partial key or publish lock after a rename failure", () => {
    const dir = makeTempDir();
    const keyPath = join(dir, "oidc-session-key");

    expect(() =>
      loadOrCreateSessionKey(keyPath, {
        linkFn: () => {
          const err = new Error(
            "hard links not supported",
          ) as NodeJS.ErrnoException;
          err.code = "EOPNOTSUPP";
          throw err;
        },
        renameFn: () => {
          const err = new Error("rename failed") as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        },
      }),
    ).toThrow("rename failed");
    expect(existsSync(keyPath)).toBe(false);
    expect(existsSync(`${keyPath}.publish-lock`)).toBe(false);
    expect(
      readdirSync(dir).filter((entry) => entry.endsWith(".oidc-key.tmp")),
    ).toEqual([]);
  });

  test("hardenSqliteSidecarsBestEffort writes sanitized warning when sidecar ACL hardening fails", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "oidc-sessions.sqlite");
    const walPath = `${dbPath}-wal`;
    writeFileSync(walPath, "wal-bytes", { mode: 0o600 });

    const prevUser = process.env.USERNAME;
    process.env.USERNAME = "testuser";
    setPlatformForTests("win32");
    setIcaclsRunnerForTests(() => ({
      success: false,
      exitCode: 5,
      timedOut: false,
      stdout: "",
    }));

    const writes: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      writes.push(
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
      );
      return true;
    }) as typeof process.stderr.write;

    try {
      hardenSqliteSidecarsBestEffort(dbPath);
    } finally {
      process.stderr.write = origWrite;
      if (prevUser === undefined) delete process.env.USERNAME;
      else process.env.USERNAME = prevUser;
    }

    expect(writes.length).toBeGreaterThan(0);
    const combined = writes.join("");
    expect(combined).toContain("-wal sidecar ACL hardening did not complete");
    expect(combined).not.toContain(dir);
  });

  test("ensureHardenedDbFile rejects a dangling symlink without creating its target", () => {
    const dir = makeTempDir();
    const outsideDir = makeTempDir();
    const outsideTarget = join(outsideDir, "escaped-target.sqlite");
    const dbPath = join(dir, "oidc-sessions.sqlite");
    symlinkSync(outsideTarget, dbPath);

    expect(() => ensureHardenedDbFile(dbPath)).toThrow(/not a regular file/);
    expect(existsSync(outsideTarget)).toBe(false);
  });

  test("loadOrCreateSessionKey reports stale .publish-lock remediation on lock timeout", () => {
    const dir = makeTempDir();
    const keyPath = join(dir, "oidc-session-key");
    mkdirSync(`${keyPath}.publish-lock`, { mode: 0o700 });

    expect(() =>
      loadOrCreateSessionKey(keyPath, { lockTimeoutMs: 25 }),
    ).toThrow(/\.publish-lock/);
  });
});
