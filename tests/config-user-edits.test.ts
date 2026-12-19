import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  armClaudeCodeBaseline,
  getConfigPath,
  loadConfig,
  reconcileLiveConfigFromDisk,
  saveConfig,
  saveConfigPreservingClaudeCode,
} from "../src/config";
import type { OcxConfig } from "../src/types";

/**
 * A user hand-edits `config.json` while the proxy runs. `saveConfig` serializes the
 * WHOLE object, so ANY later service-time save rewrites `claudeCode` from memory and
 * the edit vanishes with no visible cause (#488, devlog 260726_claude_auth_auto/040 H1).
 */

let home: string;
let previousHome: string | undefined;

function writeDiskConfig(patch: Record<string, unknown>): void {
  const current = JSON.parse(readFileSync(getConfigPath(), "utf8")) as Record<
    string,
    unknown
  >;
  writeFileSync(
    getConfigPath(),
    JSON.stringify({ ...current, ...patch }, null, 2) + "\n",
  );
}

function diskConfig(): Record<string, unknown> {
  return JSON.parse(readFileSync(getConfigPath(), "utf8")) as Record<
    string,
    unknown
  >;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-user-edits-"));
  process.env.OPENCODEX_HOME = home;
  saveConfig({
    port: 10100,
    defaultProvider: "test",
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k",
        allowPrivateNetwork: true,
      },
    },
    claudeCode: { authMode: "subscription" },
  } as unknown as OcxConfig);
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

test("a hand edit made while the service holds memory survives a guarded save", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });

  saveConfigPreservingClaudeCode(live);

  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe(
    "proxy",
  );
  expect(live.claudeCode?.authMode).toBe("proxy");
});

// THE case the per-writer design could not cover: the save that clobbers `claudeCode`
// does not touch `claudeCode` at all.
test("an unrelated save does not clobber the hand edit", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });

  live.disabledModels = ["test/one"];
  saveConfigPreservingClaudeCode(live);

  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe(
    "proxy",
  );
  expect(diskConfig().disabledModels).toEqual(["test/one"]);
});

test("an unrelated save does not resurrect an invalid persisted subagent effort", () => {
  writeDiskConfig({
    claudeCode: { authMode: "subscription", subagentEffort: "ultra" },
  });
  const live = loadConfig();
  armClaudeCodeBaseline(live);

  live.disabledModels = ["test/one"];
  saveConfigPreservingClaudeCode(live);

  expect(live.claudeCode).toEqual({ authMode: "subscription" });
  expect(diskConfig().claudeCode).toEqual({ authMode: "subscription" });
});

// R3-2: arming must be eager. A lazy "arm on first save" loses exactly this edit.
test("an edit made before the first save still survives", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live); // startup
  writeDiskConfig({ claudeCode: { authMode: "proxy" } }); // user edits, no save yet
  live.port = 10101;
  saveConfigPreservingClaudeCode(live); // the service's FIRST save

  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe(
    "proxy",
  );
});

// R3-2: the baseline is per instance, so an unrelated loadConfig() cannot refresh it.
test("an unrelated loadConfig does not refresh the armed baseline", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });

  const other = loadConfig(); // some CLI path elsewhere
  expect(other.claudeCode?.authMode).toBe("proxy");

  saveConfigPreservingClaudeCode(live);
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe(
    "proxy",
  );
});

// R4-1: the request path. A 429 mid-turn rotates a key and saves, with no user action.
test("a 429 key rotation does not clobber the hand edit", async () => {
  const { rotateKeyOn429 } = await import("../src/providers/key-failover");
  const live = loadConfig();
  live.providers.pool = {
    adapter: "openai-chat",
    baseUrl: "http://127.0.0.1:1/v1",
    allowPrivateNetwork: true,
    apiKey: "key-a",
    apiKeyPool: [
      { id: "a", key: "key-a" },
      { id: "b", key: "key-b" },
    ],
  } as never;
  saveConfig(live);
  armClaudeCodeBaseline(live);
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });

  const rotated = rotateKeyOn429(live, "pool", null, Date.now(), "key-a");
  expect(rotated?.apiKey).toBe("key-b");
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe(
    "proxy",
  );
});

// Both sides changed: ours wins and the baseline rebases, so the NEXT edit starts fresh.
test("our own change wins a conflict and rebases the baseline", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });
  live.claudeCode = { authMode: "subscription", systemEnv: true };

  saveConfigPreservingClaudeCode(live);
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe(
    "subscription",
  );

  // Rebased: a fresh hand edit on top of OUR value is preserved by the next save.
  writeDiskConfig({ claudeCode: { authMode: "proxy", systemEnv: true } });
  live.port = 10102;
  saveConfigPreservingClaudeCode(live);
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe(
    "proxy",
  );
});

test("OAuth reconciliation keeps a pending live Claude subtree authoritative", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const persistedBaseline = loadConfig();
  live.claudeCode = { authMode: "subscription", systemEnv: true };
  live.disabledModels = ["pending/model"];
  writeDiskConfig({
    claudeCode: { authMode: "proxy" },
    contextCapValue: 240_000,
  });

  reconcileLiveConfigFromDisk(live, persistedBaseline);

  expect(live.claudeCode).toEqual({
    authMode: "subscription",
    systemEnv: true,
  });
  expect(live.disabledModels).toEqual(["pending/model"]);
  expect(live.contextCapValue).toBe(240_000);

  saveConfigPreservingClaudeCode(live);
  expect(diskConfig().claudeCode).toEqual({
    authMode: "subscription",
    systemEnv: true,
  });
  expect(diskConfig().disabledModels).toEqual(["pending/model"]);
  expect(diskConfig().contextCapValue).toBe(240_000);
});

test("OAuth reconciliation adopts a guarded Claude edit that predates its disk snapshot", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });
  const persistedBaseline = loadConfig();

  reconcileLiveConfigFromDisk(live, persistedBaseline);

  expect(live.claudeCode).toEqual({ authMode: "proxy" });
  saveConfigPreservingClaudeCode(live);
  expect(diskConfig().claudeCode).toEqual({ authMode: "proxy" });
});

// Structural compare, not JSON.stringify: key order must not fake an external edit.
test("a key-order-only difference is not treated as an external edit", () => {
  const live = loadConfig();
  live.claudeCode = { authMode: "subscription", systemEnv: true };
  saveConfig(live);
  armClaudeCodeBaseline(live);
  writeDiskConfig({
    claudeCode: { systemEnv: true, authMode: "subscription" },
  });

  live.claudeCode = { authMode: "proxy", systemEnv: true };
  saveConfigPreservingClaudeCode(live);
  // No spurious "their edit wins" branch: our real change lands.
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe(
    "proxy",
  );
});

test("an unreadable config file never fails the save", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeFileSync(getConfigPath(), "{ not json");

  live.claudeCode = { authMode: "proxy" };
  expect(() => saveConfigPreservingClaudeCode(live)).not.toThrow();
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe(
    "proxy",
  );
});

// An UNARMED config (a short-lived CLI load) behaves exactly like the old saveConfig.
test("an unarmed config saves without reconciliation", () => {
  const live = loadConfig();
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });

  live.claudeCode = { authMode: "subscription" };
  saveConfigPreservingClaudeCode(live);
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe(
    "subscription",
  );
});

test("disjoint disk provider additions and defaultProvider changes survive an unrelated live save", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeDiskConfig({
    defaultProvider: "handEdited",
    providers: {
      test: live.providers.test,
      handEdited: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:2/v1",
        apiKey: "sk-disk",
        allowPrivateNetwork: true,
      },
    },
  });

  live.disabledModels = ["test/one"];
  saveConfigPreservingClaudeCode(live);

  const savedProviders = diskConfig().providers as Record<
    string,
    Record<string, unknown>
  >;
  expect(Object.keys(savedProviders).sort()).toEqual(["handEdited", "test"]);
  expect(savedProviders.handEdited?.apiKey).toBe("sk-disk");
  expect(diskConfig().defaultProvider).toBe("handEdited");
  expect(live.providers.handEdited?.apiKey).toBe("sk-disk");
  expect(live.defaultProvider).toBe("handEdited");
  expect(diskConfig().disabledModels).toEqual(["test/one"]);
});

test("live provider deletion wins over stale disk copy while preserving disjoint disk additions", () => {
  const initial = loadConfig();
  initial.providers.removable = {
    adapter: "openai-chat",
    baseUrl: "http://127.0.0.1:3/v1",
    apiKey: "sk-rem",
    allowPrivateNetwork: true,
  };
  saveConfig(initial);

  const live = loadConfig();
  armClaudeCodeBaseline(live);

  // External disk write adds `fromDisk` while still carrying `removable`
  writeDiskConfig({
    providers: {
      test: live.providers.test,
      removable: live.providers.removable,
      fromDisk: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:4/v1",
        apiKey: "sk-disk",
        allowPrivateNetwork: true,
      },
    },
  });

  // Live management deletes `removable`
  delete live.providers.removable;
  saveConfigPreservingClaudeCode(live);

  const savedProviders = diskConfig().providers as Record<string, unknown>;
  expect(Object.keys(savedProviders).sort()).toEqual(["fromDisk", "test"]);
  expect(live.providers.removable).toBeUndefined();
  expect(live.providers.fromDisk).toBeDefined();
});

test("live provider and defaultProvider edits win same-key conflicts and rebase the baseline", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);

  writeDiskConfig({
    defaultProvider: "diskOnly",
    providers: {
      test: {
        ...live.providers.test,
        apiKey: "disk-key",
      },
      diskOnly: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:5/v1",
        apiKey: "sk-disk-only",
        allowPrivateNetwork: true,
      },
    },
  });

  // Live edits `test.apiKey` and adds/selects `liveOnly`
  live.providers.test!.apiKey = "live-key";
  live.providers.liveOnly = {
    adapter: "openai-chat",
    baseUrl: "http://127.0.0.1:6/v1",
    apiKey: "sk-live-only",
    allowPrivateNetwork: true,
  };
  live.defaultProvider = "liveOnly";
  saveConfigPreservingClaudeCode(live);

  const savedProviders = diskConfig().providers as Record<
    string,
    Record<string, unknown>
  >;
  expect(savedProviders.test?.apiKey).toBe("live-key");
  expect(savedProviders.diskOnly?.apiKey).toBe("sk-disk-only");
  expect(savedProviders.liveOnly?.apiKey).toBe("sk-live-only");
  expect(diskConfig().defaultProvider).toBe("liveOnly");

  // Rebased: a subsequent disk edit to `test.apiKey` now survives an unrelated live save
  writeDiskConfig({
    providers: {
      ...savedProviders,
      test: {
        ...savedProviders.test,
        apiKey: "disk-key-v2",
      },
    },
  });
  live.disabledModels = ["liveOnly/m1"];
  saveConfigPreservingClaudeCode(live);
  expect(
    (diskConfig().providers as Record<string, Record<string, unknown>>).test
      ?.apiKey,
  ).toBe("disk-key-v2");
});

test("dangling disk defaultProvider pointing to a live-deleted provider is not adopted", () => {
  const initial = loadConfig();
  initial.providers.ephemeral = {
    adapter: "openai-chat",
    baseUrl: "http://127.0.0.1:7/v1",
    apiKey: "sk-eph",
    allowPrivateNetwork: true,
  };
  saveConfig(initial);

  const live = loadConfig();
  armClaudeCodeBaseline(live);

  writeDiskConfig({ defaultProvider: "ephemeral" });
  delete live.providers.ephemeral;
  saveConfigPreservingClaudeCode(live);

  expect(live.defaultProvider).toBe("test");
  expect(diskConfig().defaultProvider).toBe("test");
  expect(live.providers.test).toBeDefined();
  expect(
    (diskConfig().providers as Record<string, unknown>).test,
  ).toBeDefined();
});

test("a non-object providers hand edit is backed up before the live save overwrites it", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);

  writeDiskConfig({ providers: ["not", "an", "object"] });
  live.disabledModels = ["test/two"];
  saveConfigPreservingClaudeCode(live);

  const backups = readdirSync(home).filter((name) =>
    name.startsWith("config.json.invalid-"),
  );
  expect(backups).toHaveLength(1);
  const backup = JSON.parse(
    readFileSync(join(home, backups[0]!), "utf8"),
  ) as Record<string, unknown>;
  expect(backup.providers).toEqual(["not", "an", "object"]);
  expect(
    Object.keys(diskConfig().providers as Record<string, unknown>),
  ).toEqual(["test"]);
});

test("malformed on-disk providers are ignored without failing the live save", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);

  writeDiskConfig({
    providers: {
      broken: { adapter: "", baseUrl: 123 },
    },
  });

  live.disabledModels = ["test/two"];
  expect(() => saveConfigPreservingClaudeCode(live)).not.toThrow();
  expect(
    Object.keys(diskConfig().providers as Record<string, unknown>),
  ).toEqual(["test"]);
  expect(diskConfig().disabledModels).toEqual(["test/two"]);
});

test("one malformed provider does not discard valid provider hand edits", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);

  writeDiskConfig({
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k",
        allowPrivateNetwork: true,
      },
      broken: { adapter: "", baseUrl: 123 },
      handedit: {
        adapter: "openai-chat",
        baseUrl: "https://handedit.example.test/v1",
        apiKey: "sk-handedit",
      },
    },
  });

  live.disabledModels = ["test/two"];
  expect(() => saveConfigPreservingClaudeCode(live)).not.toThrow();

  const providers = diskConfig().providers as Record<string, unknown>;
  expect(providers.handedit).toMatchObject({
    adapter: "openai-chat",
    baseUrl: "https://handedit.example.test/v1",
  });
  expect(providers.broken).toBeUndefined();
});

test("a hand-edited provider colliding with a Codex account namespace is quarantined before save", () => {
  const live = loadConfig();
  live.codexAccountNamespaces = { side: "acc-1" };
  armClaudeCodeBaseline(live);

  writeDiskConfig({
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k",
        allowPrivateNetwork: true,
      },
      side: {
        adapter: "openai-chat",
        baseUrl: "https://side.example.test/v1",
        apiKey: "sk-side",
      },
    },
  });

  live.disabledModels = ["test/two"];
  expect(() => saveConfigPreservingClaudeCode(live)).not.toThrow();

  const providers = diskConfig().providers as Record<string, unknown>;
  expect(providers.side).toBeUndefined();
  expect(providers.test).toBeDefined();
  expect(diskConfig().codexAccountNamespaces).toEqual({ side: "acc-1" });
  expect(() => loadConfig()).not.toThrow();
});

test("semantically invalid provider hand edits are quarantined before save", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);

  writeDiskConfig({
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k",
        allowPrivateNetwork: true,
      },
      localbad: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:4319/v1",
        apiKey: "sk-localbad",
      },
    },
  });

  live.disabledModels = ["test/two"];
  expect(() => saveConfigPreservingClaudeCode(live)).not.toThrow();

  const providers = diskConfig().providers as Record<string, unknown>;
  expect(providers.localbad).toBeUndefined();
  expect(() => loadConfig()).not.toThrow();

  const configDir = dirname(getConfigPath());
  const backups = readdirSync(configDir).filter((name) =>
    name.startsWith("config.json.invalid-"),
  );
  expect(backups).toHaveLength(1);
  const backup = JSON.parse(
    readFileSync(join(configDir, backups[0]!), "utf8"),
  ) as { providers?: Record<string, unknown> };
  expect(backup.providers?.localbad).toMatchObject({
    adapter: "openai-chat",
    baseUrl: "http://127.0.0.1:4319/v1",
    apiKey: "sk-localbad",
  });
});
