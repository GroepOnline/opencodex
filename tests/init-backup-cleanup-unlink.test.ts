import { afterEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupOpenAiTierBackupAfterInit } from "../src/cli/init";

describe("cleanupOpenAiTierBackupAfterInit unlink failure", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  test("reports when the original rollback backup cannot be removed", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-init-backup-unlink-"));
    dirs.push(dir);
    const configPath = join(dir, "config.json");
    const backup = `${configPath}.pre-openai-tiers-v2.bak`;
    const v1 = JSON.stringify({
      openaiProviderTierVersion: 1,
      port: 10100,
      defaultProvider: "openai",
      providers: {},
    });
    writeFileSync(backup, v1);

    const originalWrite = process.stderr.write;
    const stderr: string[] = [];
    process.stderr.write = ((chunk: string) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      cleanupOpenAiTierBackupAfterInit(configPath, {
        copyFile: copyFileSync,
        unlink: () => {
          throw Object.assign(new Error("unlink denied"), { code: "EPERM" });
        },
      });
    } finally {
      process.stderr.write = originalWrite;
    }

    expect(stderr.join("")).toContain("could not be removed");
    expect(existsSync(backup)).toBe(true);
    const preserved = readdirSync(dir).filter((name) =>
      name.includes("pre-openai-tiers-v1-rollback"),
    );
    expect(preserved).toHaveLength(1);
  });

  test("treats an already-removed original backup as successful cleanup", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-init-backup-enoent-"));
    dirs.push(dir);
    const configPath = join(dir, "config.json");
    const backup = `${configPath}.pre-openai-tiers-v2.bak`;
    const v1 = JSON.stringify({
      openaiProviderTierVersion: 1,
      port: 10100,
      defaultProvider: "openai",
      providers: {},
    });
    writeFileSync(backup, v1);

    const originalWrite = process.stderr.write;
    const stderr: string[] = [];
    process.stderr.write = ((chunk: string) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      cleanupOpenAiTierBackupAfterInit(configPath, {
        copyFile: copyFileSync,
        unlink: () => {
          throw Object.assign(new Error("already removed"), { code: "ENOENT" });
        },
      });
    } finally {
      process.stderr.write = originalWrite;
    }

    const output = stderr.join("");
    expect(output).toContain(
      "Kept your pre-migration config rollback snapshot",
    );
    expect(output).not.toContain("could not be removed");
    expect(
      readdirSync(dir).filter((name) =>
        name.includes("pre-openai-tiers-v1-rollback"),
      ),
    ).toHaveLength(1);
  });
});
