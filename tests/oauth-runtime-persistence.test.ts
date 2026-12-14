import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { testUnless } from "./helpers/conditional-test";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeOwnedConfigState } from "../src/lib/config-ownership";
import {
  ACCOUNT_RUNTIME_HEALTH_FILENAME,
  installRuntimeHealthPersistence,
  uninstallRuntimeHealthPersistence,
} from "../src/accounts/runtime-health";
import { clearPoolRotationState } from "../src/codex/pool-rotation";
import {
  clearAnthropicAccountCooldown,
  clearAnthropicAccountPoolState,
  getAnthropicAccountHealthSnapshot,
  rotateAnthropicAccountOn429,
} from "../src/oauth/anthropic-routing";
import {
  clearCursorAccountPoolState,
  getCursorAccountHealthSnapshot,
  rotateCursorAccountOnQuota,
} from "../src/oauth/cursor-routing";
import {
  clearGoogleAntigravityAccountPoolState,
  getGoogleAntigravityAccountHealthSnapshot,
  rotateGoogleAntigravityAccountOn429,
} from "../src/oauth/google-antigravity-routing";
import {
  getAccountSet,
  saveCredential,
  setActiveAccount,
} from "../src/oauth/store";
import type { OcxConfig } from "../src/types";

const originalHome = process.env.OPENCODEX_HOME;
let home = "";
let statePath = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-oauth-runtime-persistence-"));
  process.env.OPENCODEX_HOME = home;
  statePath = join(home, ACCOUNT_RUNTIME_HEALTH_FILENAME);
  clearAnthropicAccountPoolState();
  clearCursorAccountPoolState();
  clearGoogleAntigravityAccountPoolState();
  clearPoolRotationState();
});

afterEach(() => {
  uninstallRuntimeHealthPersistence();
  clearAnthropicAccountPoolState();
  clearCursorAccountPoolState();
  clearGoogleAntigravityAccountPoolState();
  clearPoolRotationState();
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

function config(
  provider: "anthropic" | "cursor" | "google-antigravity",
): OcxConfig {
  return {
    port: 0,
    defaultProvider: provider,
    providers: {
      [provider]: {
        adapter: provider === "google-antigravity" ? "google" : provider,
        baseUrl: "https://example.test",
        authMode: "oauth",
        ...(provider === "google-antigravity"
          ? { googleMode: "cloud-code-assist" }
          : {}),
      },
    },
    anthropicAccountPool: { enabled: true },
    cursorAccountPool: { enabled: true },
    googleAntigravityAccountPool: { enabled: true },
  } as OcxConfig;
}

async function seedAccounts(
  provider: "anthropic" | "cursor" | "google-antigravity",
): Promise<string[]> {
  for (const suffix of ["a", "b"]) {
    await saveCredential(provider, {
      access: `access-${suffix}`,
      refresh: `refresh-${suffix}`,
      expires: Date.now() + 3_600_000,
      accountId: `account-${suffix}`,
      email: `${suffix}@example.test`,
      ...(provider === "google-antigravity"
        ? { projectId: `project-${suffix}` }
        : {}),
    });
  }
  const ids = getAccountSet(provider)!.accounts.map((account) => account.id);
  await setActiveAccount(provider, ids[0]!);
  return ids;
}

function simulateRestart(clearMemory: () => void): void {
  uninstallRuntimeHealthPersistence();
  clearMemory();
  installRuntimeHealthPersistence(statePath);
}

describe("OAuth runtime health persistence", () => {
  test("runtime health snapshot is registered for owned uninstall", () => {
    installRuntimeHealthPersistence(statePath);

    const result = removeOwnedConfigState(home);

    expect(result.status).toBe("removed");
    expect(existsSync(home)).toBe(false);
  });

  test("anthropic cooldown survives a process restart", async () => {
    const [firstId] = await seedAccounts("anthropic");
    installRuntimeHealthPersistence(statePath);
    rotateAnthropicAccountOn429(
      config("anthropic"),
      firstId!,
      "120",
      "session",
    );

    const before = getAnthropicAccountHealthSnapshot(firstId!);
    expect(before?.cooldownSource).toBe("retry-after");
    expect(existsSync(statePath)).toBe(true);

    simulateRestart(clearAnthropicAccountPoolState);

    const after = getAnthropicAccountHealthSnapshot(firstId!);
    expect(after?.cooldownUntil).toBe(before!.cooldownUntil!);
    expect(after?.cooldownSource).toBe("retry-after");
  });

  test("cursor cooldown survives a process restart", async () => {
    const [firstId] = await seedAccounts("cursor");
    installRuntimeHealthPersistence(statePath);
    rotateCursorAccountOnQuota(config("cursor"), firstId!, "120", "session");

    const before = getCursorAccountHealthSnapshot(firstId!);
    expect(before?.cooldownSource).toBe("retry-after");

    simulateRestart(clearCursorAccountPoolState);

    const after = getCursorAccountHealthSnapshot(firstId!);
    expect(after?.cooldownUntil).toBe(before!.cooldownUntil!);
    expect(after?.cooldownSource).toBe("retry-after");
  });

  test("google antigravity cooldown survives a process restart", async () => {
    const [firstId] = await seedAccounts("google-antigravity");
    installRuntimeHealthPersistence(statePath);
    rotateGoogleAntigravityAccountOn429(
      config("google-antigravity"),
      firstId!,
      "120",
      "session",
    );

    const before = getGoogleAntigravityAccountHealthSnapshot(firstId!);
    expect(before?.cooldownSource).toBe("retry-after");

    simulateRestart(clearGoogleAntigravityAccountPoolState);

    const after = getGoogleAntigravityAccountHealthSnapshot(firstId!);
    expect(after?.cooldownUntil).toBe(before!.cooldownUntil!);
    expect(after?.cooldownSource).toBe("retry-after");
  });

  test("manual cooldown clear is persisted", async () => {
    const [firstId] = await seedAccounts("anthropic");
    installRuntimeHealthPersistence(statePath);
    rotateAnthropicAccountOn429(
      config("anthropic"),
      firstId!,
      "120",
      "session",
    );
    expect(clearAnthropicAccountCooldown(firstId!)).toEqual({
      cleared: true,
      persistenceApplied: true,
    });

    simulateRestart(clearAnthropicAccountPoolState);

    expect(getAnthropicAccountHealthSnapshot(firstId!)).toBeNull();
  });

  test("manual cooldown clear reports persistence failure", async () => {
    const [firstId] = await seedAccounts("anthropic");
    const blocker = join(home, "runtime-health-blocker");
    writeFileSync(blocker, "not a directory");
    uninstallRuntimeHealthPersistence();
    installRuntimeHealthPersistence(
      join(blocker, ACCOUNT_RUNTIME_HEALTH_FILENAME),
    );
    rotateAnthropicAccountOn429(
      config("anthropic"),
      firstId!,
      "120",
      "session",
    );

    expect(clearAnthropicAccountCooldown(firstId!)).toEqual({
      cleared: true,
      persistenceApplied: false,
    });
  });

  testUnless(
    process.platform === "win32",
    "manual cooldown clear reports a dangling persistence parent symlink",
    async () => {
      const [firstId] = await seedAccounts("anthropic");
      const target = join(home, "runtime-health-target");
      const movedTarget = join(home, "runtime-health-target-moved");
      const parentLink = join(home, "runtime-health-parent-link");
      mkdirSync(target, { recursive: true });
      symlinkSync(target, parentLink, "dir");
      uninstallRuntimeHealthPersistence();
      installRuntimeHealthPersistence(
        join(parentLink, ACCOUNT_RUNTIME_HEALTH_FILENAME),
      );
      rotateAnthropicAccountOn429(
        config("anthropic"),
        firstId!,
        "120",
        "session",
      );
      renameSync(target, movedTarget);

      expect(clearAnthropicAccountCooldown(firstId!)).toEqual({
        cleared: true,
        persistenceApplied: false,
      });
    },
  );

  test("expired cooldowns are ignored on install", async () => {
    const [firstId] = await seedAccounts("anthropic");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        records: {
          [`anthropic\0${firstId}\0cooldown`]: {
            provider: "anthropic",
            accountId: firstId,
            kind: "cooldown",
            until: Date.now() - 1,
            cooldownSource: "retry-after",
            updatedAt: Date.now() - 2,
          },
        },
      }),
    );

    installRuntimeHealthPersistence(statePath);

    expect(getAnthropicAccountHealthSnapshot(firstId!)).toBeNull();
  });

  test("corrupt runtime health state is treated as absent", () => {
    writeFileSync(statePath, "not json");
    expect(() => installRuntimeHealthPersistence(statePath)).not.toThrow();
  });

  test("persisted runtime health contains no credential material", async () => {
    const [firstId] = await seedAccounts("cursor");
    installRuntimeHealthPersistence(statePath);
    rotateCursorAccountOnQuota(config("cursor"), firstId!, "120", "session");

    const raw = readFileSync(statePath, "utf8");
    expect(raw).toContain(firstId);
    expect(raw).not.toContain("access-a");
    expect(raw).not.toContain("refresh-a");
    expect(raw).not.toContain("a@example.test");
  });
});
