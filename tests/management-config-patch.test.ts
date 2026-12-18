import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as modelCache from "../src/codex/model-cache";
import * as configModule from "../src/config";
import { saveConfig } from "../src/config";
import * as destinationPolicy from "../src/lib/destination-policy";
import { startServer } from "../src/server";
import {
  legacySafeConfigRevision,
  safeConfigRevision,
} from "../src/server/config-revision";
import * as startupHealthCache from "../src/server/startup-health-cache";
import { handleManagementAPI } from "../src/server/management-api";
import { requiresManagementConfigWriteSerialization } from "../src/server/management/write-lock";
import type { OcxConfig } from "../src/types";
import {
  managementFetch as fetch,
  ManagementRequest as Request,
} from "./helpers/management-auth";

setDefaultTimeout(30_000);

const previousOpencodexHome = process.env.OPENCODEX_HOME;
const previousApiToken = process.env.OPENCODEX_API_AUTH_TOKEN;

let testDir = "";

function makeConfig(): OcxConfig {
  return {
    port: 10100,
    hostname: "127.0.0.1",
    defaultProvider: "primary",
    codexAutoStart: true,
    claudeCode: {
      enabled: true,
      injectAgents: true,
    },
    providers: {
      primary: {
        adapter: "openai-chat",
        baseUrl: "https://api.example.test/v1",
        apiKey: "placeholder-primary-key",
        apiKeyPool: [
          { id: "k1", key: "placeholder-primary-key", label: "main" },
          { id: "k2", key: "placeholder-backup-key", label: "backup" },
        ],
        headers: { "X-Custom-Auth": "placeholder-header-secret" },
        defaultModel: "model-a",
        liveModels: true,
      },
      secondary: {
        adapter: "openai-chat",
        baseUrl: "https://secondary.example.test/v1",
        apiKey: "placeholder-secondary-key",
        defaultModel: "model-b",
        disabled: false,
      },
    },
  };
}

function readDiskConfig(): OcxConfig {
  return JSON.parse(
    readFileSync(join(testDir, "config.json"), "utf8"),
  ) as OcxConfig;
}

async function patchConfig(
  cfg: OcxConfig,
  body: unknown,
  refreshCodexCatalog: () => Promise<void> = async () => undefined,
): Promise<Response> {
  const url = new URL("http://127.0.0.1:10100/api/config");
  const req = new Request(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await handleManagementAPI(req, url, cfg, {
    refreshCodexCatalog,
  });
  if (!res) throw new Error("PATCH /api/config was not handled");
  return res;
}

async function patchProvider(
  cfg: OcxConfig,
  name: string,
  body: unknown,
  refreshCodexCatalog: () => Promise<void> = async () => undefined,
): Promise<Response> {
  const url = new URL(
    `http://127.0.0.1:10100/api/providers?name=${encodeURIComponent(name)}`,
  );
  const req = new Request(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await handleManagementAPI(req, url, cfg, {
    refreshCodexCatalog,
  });
  if (!res) throw new Error("PATCH /api/providers was not handled");
  return res;
}

describe("PATCH /api/config", () => {
  let resolvedSpy: ReturnType<
    typeof spyOn<typeof destinationPolicy, "providerDestinationResolvedError">
  >;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "ocx-config-patch-test-"));
    process.env.OPENCODEX_HOME = testDir;
    delete process.env.OPENCODEX_API_AUTH_TOKEN;
    resolvedSpy = spyOn(
      destinationPolicy,
      "providerDestinationResolvedError",
    ).mockResolvedValue(null);
  });

  afterEach(() => {
    resolvedSpy.mockRestore();
    if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousOpencodexHome;
    if (previousApiToken === undefined)
      delete process.env.OPENCODEX_API_AUTH_TOKEN;
    else process.env.OPENCODEX_API_AUTH_TOKEN = previousApiToken;
    if (testDir) {
      rmSync(testDir, { recursive: true, force: true });
      testDir = "";
    }
  });

  test("does not hold the management write queue across codex account warmup", () => {
    const url = new URL("http://127.0.0.1:10100/api/codex-auth/accounts");
    const req = new Request(url, { method: "POST" });
    expect(requiresManagementConfigWriteSerialization(req, url)).toBe(false);
  });

  test("does not serialize external codex quota and reset-credit operations", () => {
    const pauseUrl = new URL(
      "http://127.0.0.1:10100/api/codex-auth/accounts/pause-exhausted",
    );
    const pauseReq = new Request(pauseUrl, { method: "PUT" });
    expect(requiresManagementConfigWriteSerialization(pauseReq, pauseUrl)).toBe(
      false,
    );

    const consumeUrl = new URL(
      "http://127.0.0.1:10100/api/codex-auth/reset-credits/consume",
    );
    const consumeReq = new Request(consumeUrl, { method: "POST" });
    expect(
      requiresManagementConfigWriteSerialization(consumeReq, consumeUrl),
    ).toBe(false);
  });

  test("keeps PUT /api/config disabled with HTTP 405", async () => {
    saveConfig(makeConfig());
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/config", server.url), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ defaultProvider: "secondary" }),
      });
      expect(res.status).toBe(405);
    } finally {
      server.stop(true);
    }
  });

  test("rejects non-object and invalid JSON payloads with HTTP 400", async () => {
    saveConfig(makeConfig());
    const server = startServer(0);
    try {
      for (const raw of ["null", "[]", '"hello"', "42", "{not-json"]) {
        const res = await fetch(new URL("/api/config", server.url), {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: raw,
        });
        expect(res.status).toBe(400);
      }
    } finally {
      server.stop(true);
    }
  });

  test("updates non-secret fields and preserves existing apiKey, apiKeyPool, headers, and claudeCode", async () => {
    const cfg = makeConfig();
    saveConfig(cfg);
    let refreshed = 0;
    const clearCacheSpy = spyOn(modelCache, "clearModelCache");
    try {
      const url = new URL("http://127.0.0.1:10100/api/config");
      const req = new Request(url, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          defaultProvider: "secondary",
          codexAutoStart: false,
          providers: {
            primary: {
              defaultModel: "model-a-v2",
              liveModels: false,
              noReasoningModels: ["model-a-v2"],
            },
          },
        }),
      });
      const res = await handleManagementAPI(req, url, cfg, {
        refreshCodexCatalog: async () => {
          refreshed += 1;
        },
      });
      expect(res).not.toBeNull();
      expect(res!.status).toBe(200);
      const dto = (await res!.json()) as {
        defaultProvider: string;
        codexAutoStart: boolean;
        providers: Record<
          string,
          { defaultModel?: string; hasApiKey?: boolean; hasHeaders?: boolean }
        >;
      };
      expect(dto.defaultProvider).toBe("secondary");
      expect(dto.codexAutoStart).toBe(false);
      expect(dto.providers.primary?.defaultModel).toBe("model-a-v2");
      expect(dto.providers.primary?.hasApiKey).toBe(true);
      expect(dto.providers.primary?.hasHeaders).toBe(true);

      // Verify in-memory secrets remain intact.
      expect(cfg.providers.primary?.apiKey).toBe("placeholder-primary-key");
      expect(cfg.providers.primary?.apiKeyPool).toHaveLength(2);
      expect(cfg.providers.primary?.headers).toEqual({
        "X-Custom-Auth": "placeholder-header-secret",
      });
      expect(cfg.claudeCode).toEqual({ enabled: true, injectAgents: true });

      // Verify disk persistence preserved secrets and applied edits.
      const onDisk = readDiskConfig();
      expect(onDisk.defaultProvider).toBe("secondary");
      expect(onDisk.codexAutoStart).toBe(false);
      expect(onDisk.providers.primary?.defaultModel).toBe("model-a-v2");
      expect(onDisk.providers.primary?.apiKey).toBe("placeholder-primary-key");
      expect(onDisk.providers.primary?.apiKeyPool).toHaveLength(2);
      expect(onDisk.providers.primary?.headers).toEqual({
        "X-Custom-Auth": "placeholder-header-secret",
      });
      expect(onDisk.claudeCode).toEqual({ enabled: true, injectAgents: true });

      expect(clearCacheSpy).toHaveBeenCalledWith("primary");
      expect(refreshed).toBe(1);
    } finally {
      clearCacheSpy.mockRestore();
    }
  });

  test("round-trips GET /api/config through a minimal merge patch", async () => {
    const cfg = makeConfig();
    cfg.providers.openai = {
      adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward",
      codexAccountMode: "pool",
    };
    cfg.providerCooldowns = {
      secondary: {
        until: Date.now() + 60_000,
        reason: "weekly cap",
        disabledProvider: false,
      },
    };
    saveConfig(cfg);
    const server = startServer(0);
    try {
      const dto = (await fetch(new URL("/api/config", server.url)).then((r) =>
        r.json(),
      )) as Record<string, unknown>;
      expect(dto.providers).toBeDefined();
      const patch = {
        providers: { primary: { defaultModel: "model-roundtrip" } },
      };

      const patchRes = await fetch(new URL("/api/config", server.url), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      expect(patchRes.status).toBe(200);
      const onDisk = readDiskConfig();
      expect(onDisk.port).toBe(10100);
      expect(onDisk.providers.primary?.defaultModel).toBe("model-roundtrip");
      expect(onDisk.providers.primary?.apiKey).toBe("placeholder-primary-key");
      expect(onDisk.providers.openai?.authMode).toBe("forward");
      expect(onDisk.providers.openai?.codexAccountMode).toBe("pool");
      expect(onDisk.providers.openai?.note).toBeUndefined();
      expect(onDisk.providerCooldowns?.secondary?.reason).toBe("weekly cap");
    } finally {
      server.stop(true);
    }
  });

  test("enforces optimistic config revisions for editor PATCHes", async () => {
    saveConfig(makeConfig());
    const server = startServer(0);
    try {
      const firstDto = (await fetch(new URL("/api/config", server.url)).then(
        (r) => r.json(),
      )) as { configRevision?: string };
      expect(typeof firstDto.configRevision).toBe("string");

      const saveRes = await fetch(new URL("/api/config", server.url), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providers: { primary: { defaultModel: "model-revisioned" } },
          baseConfigRevision: firstDto.configRevision,
        }),
      });
      expect(saveRes.status).toBe(200);
      const savedDto = (await saveRes.json()) as { configRevision?: string };
      expect(typeof savedDto.configRevision).toBe("string");
      expect(savedDto.configRevision).not.toBe(firstDto.configRevision);

      const staleRes = await fetch(new URL("/api/config", server.url), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providers: { primary: { defaultModel: "model-stale" } },
          baseConfigRevision: firstDto.configRevision,
        }),
      });
      expect(staleRes.status).toBe(409);
      const onDisk = readDiskConfig();
      expect(onDisk.providers.primary?.defaultModel).toBe("model-revisioned");

      const readonlyRes = await fetch(new URL("/api/config", server.url), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configRevision: savedDto.configRevision }),
      });
      expect(readonlyRes.status).toBe(400);
    } finally {
      server.stop(true);
    }
  });

  test("accepts a legacy pre-canonicalization revision for the same unchanged config", async () => {
    const cfg = makeConfig();
    const legacyRevision = legacySafeConfigRevision(cfg);
    const currentRevision = safeConfigRevision(cfg);
    expect(legacyRevision).not.toBe(currentRevision);

    const res = await patchConfig(cfg, {
      providers: { primary: { defaultModel: "model-legacy-revision" } },
      baseConfigRevision: legacyRevision,
    });
    expect(res.status).toBe(200);
    expect(cfg.providers.primary?.defaultModel).toBe("model-legacy-revision");
  });

  test("does not let an unrelated legacy fallback block safe provider edits", async () => {
    const cfg = makeConfig();
    cfg.providers.legacy = {
      adapter: "openai-chat",
      baseUrl: "https://legacy.example.test/v1",
      apiKey: "placeholder-legacy-key",
      defaultModel: "legacy-model",
      fallback: [{ provider: "missing-target", model: "missing-model" }],
    };
    saveConfig(cfg);
    const res = await patchConfig(cfg, {
      providers: { primary: { defaultModel: "model-safe-edit" } },
    });
    expect(res.status).toBe(200);
    expect(readDiskConfig().providers.primary?.defaultModel).toBe(
      "model-safe-edit",
    );

    const invalidEditRes = await patchConfig(cfg, {
      providers: {
        primary: {
          fallback: [{ provider: "missing-target", model: "x" }],
        },
      },
    });
    expect(invalidEditRes.status).toBe(400);
  });

  test("rejects secret keys (apiKey, apiKeyPool, headers, claudeCode) with HTTP 400", async () => {
    saveConfig(makeConfig());
    const server = startServer(0);
    try {
      const cases = [
        { claudeCode: { enabled: false } },
        { providers: { primary: { apiKey: "new-key" } } },
        { providers: { primary: { apiKeyPool: [] } } },
        {
          providers: { primary: { headers: { Authorization: "Bearer x" } } },
        },
        { providers: { primary: { claudeCode: {} } } },
      ];
      for (const payload of cases) {
        const res = await fetch(new URL("/api/config", server.url), {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        expect(res.status).toBe(400);
      }
      const onDisk = readDiskConfig();
      expect(onDisk.providers.primary?.apiKey).toBe("placeholder-primary-key");
      expect(onDisk.claudeCode?.enabled).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("rejects SSRF URLs (metadata IP, private network, DNS-resolved private IP) with HTTP 400", async () => {
    saveConfig(makeConfig());
    const server = startServer(0);
    try {
      // Metadata IP is blocked even if allowPrivateNetwork is true.
      const metaRes = await fetch(new URL("/api/config", server.url), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providers: {
            primary: {
              baseUrl: "http://169.254.169.254/latest/meta-data",
              allowPrivateNetwork: true,
            },
          },
        }),
      });
      expect(metaRes.status).toBe(400);

      // Private IP without allowPrivateNetwork is blocked.
      const privateRes = await fetch(new URL("/api/config", server.url), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providers: {
            primary: {
              baseUrl: "http://10.0.0.5/v1",
            },
          },
        }),
      });
      expect(privateRes.status).toBe(400);

      // DNS-resolved SSRF failure is rejected with HTTP 400.
      resolvedSpy.mockResolvedValueOnce(
        "provider primary baseUrl resolves to a blocked private address",
      );
      const dnsRes = await fetch(new URL("/api/config", server.url), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providers: {
            primary: {
              baseUrl: "https://internal-alias.example.test/v1",
            },
          },
        }),
      });
      expect(dnsRes.status).toBe(400);
      expect(readDiskConfig().providers.primary?.baseUrl).toBe(
        "https://api.example.test/v1",
      );
    } finally {
      server.stop(true);
    }
  });

  test("rejects disabling defaultProvider or setting defaultProvider to unknown or disabled provider", async () => {
    const cfg = makeConfig();
    cfg.providers.secondary!.disabled = true;
    saveConfig(cfg);
    const server = startServer(0);
    try {
      const disableDefaultRes = await fetch(
        new URL("/api/config", server.url),
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            providers: {
              primary: { disabled: true },
            },
          }),
        },
      );
      expect(disableDefaultRes.status).toBe(400);

      const unknownRes = await fetch(new URL("/api/config", server.url), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ defaultProvider: "does-not-exist" }),
      });
      expect(unknownRes.status).toBe(400);

      const disabledTargetRes = await fetch(
        new URL("/api/config", server.url),
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ defaultProvider: "secondary" }),
        },
      );
      expect(disabledTargetRes.status).toBe(400);

      const atomicSwitchRes = await fetch(new URL("/api/config", server.url), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          defaultProvider: "secondary",
          providers: {
            primary: { disabled: true },
            secondary: { disabled: false },
          },
        }),
      });
      expect(atomicSwitchRes.status).toBe(200);
      const onDisk = readDiskConfig();
      expect(onDisk.defaultProvider).toBe("secondary");
      expect(onDisk.providers.primary?.disabled).toBe(true);
      expect(onDisk.providers.secondary?.disabled).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("validates the complete merged provider map before mutating in-memory or disk config", async () => {
    const cfg = makeConfig();
    saveConfig(cfg);
    const url = new URL("http://127.0.0.1:10100/api/config");
    const req = new Request(url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        codexAutoStart: false,
        providers: {
          primary: { defaultModel: "should-not-persist" },
          secondary: {
            fallback: [{ provider: "secondary", model: "model-b" }],
          },
        },
      }),
    });
    const res = await handleManagementAPI(req, url, cfg);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);

    // In-memory and disk config must remain completely untouched.
    expect(cfg.codexAutoStart).toBe(true);
    expect(cfg.providers.primary?.defaultModel).toBe("model-a");
    expect(cfg.providers.secondary?.fallback).toBeUndefined();
    const onDisk = readDiskConfig();
    expect(onDisk.codexAutoStart).toBe(true);
    expect(onDisk.providers.primary?.defaultModel).toBe("model-a");
    expect(onDisk.providers.secondary?.fallback).toBeUndefined();
  });

  test("rejects invalid provider names and namespace collisions", async () => {
    const cfg = makeConfig();
    cfg.codexAccountNamespaces = { work: "acc-1" };
    saveConfig(cfg);
    const server = startServer(0);
    try {
      const invalidNameRes = await fetch(new URL("/api/config", server.url), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: '{"providers":{"__proto__":{"defaultModel":"x"}}}',
      });
      expect(invalidNameRes.status).toBe(400);

      const collisionRes = await fetch(new URL("/api/config", server.url), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providers: {
            work: {
              adapter: "openai-chat",
              baseUrl: "https://work.example.test/v1",
            },
          },
        }),
      });
      expect(collisionRes.status).toBe(409);
    } finally {
      server.stop(true);
    }
  });

  test("rejects a provider patch when a namespace collision appears during validation", async () => {
    const cfg = makeConfig();
    resolvedSpy.mockImplementation(async () => {
      cfg.codexAccountNamespaces = { work: "acc-1" };
      return null;
    });
    const res = await patchConfig(cfg, {
      providers: {
        work: {
          adapter: "openai-chat",
          baseUrl: "https://work.example.test/v1",
        },
      },
    });
    expect(res.status).toBe(409);
    expect(cfg.providers.work).toBeUndefined();
  });

  test("rejects prototype-polluting model override keys", async () => {
    const cfg = makeConfig();
    saveConfig(cfg);
    const res = await patchConfig(cfg, {
      providers: {
        primary: {
          modelContextWindows: JSON.parse('{"__proto__":131072}'),
          modelReasoningEfforts: JSON.parse('{"__proto__":["high"]}'),
        },
      },
    });
    expect(res.status).toBe(400);
    expect(cfg.providers.primary?.modelContextWindows).toBeUndefined();
    expect(cfg.providers.primary?.modelReasoningEfforts).toBeUndefined();
  });

  test("restores the live config when persistence fails", async () => {
    const cfg = makeConfig();
    cfg.providers.tertiary = {
      adapter: "openai-chat",
      baseUrl: "https://tertiary.example.test/v1",
      defaultModel: "model-c",
    };
    cfg.providerCooldowns = {
      tertiary: {
        until: Date.now() + 60_000,
        reason: "weekly cap",
        disabledProvider: true,
      },
    };
    cfg.providerContextCaps = { tertiary: 350000 };
    saveConfig(cfg);
    const saveSpy = spyOn(
      configModule,
      "saveConfigPreservingClaudeCode",
    ).mockImplementation(() => {
      throw new Error("simulated disk failure");
    });
    try {
      await expect(
        patchConfig(cfg, {
          defaultProvider: "secondary",
          codexAutoStart: false,
          providers: {
            primary: { defaultModel: "model-after-failure" },
            tertiary: null,
          },
        }),
      ).rejects.toThrow("simulated disk failure");
      expect(cfg.defaultProvider).toBe("primary");
      expect(cfg.codexAutoStart).toBe(true);
      expect(cfg.providers.primary?.defaultModel).toBe("model-a");
      expect(cfg.providers.tertiary).toBeDefined();
      expect(cfg.providerCooldowns?.tertiary?.disabledProvider).toBe(true);
      expect(cfg.providerContextCaps?.tertiary).toBe(350000);
    } finally {
      saveSpy.mockRestore();
    }
  });

  test("preserves credentials rotated while async validation is running", async () => {
    const cfg = makeConfig();
    saveConfig(cfg);
    resolvedSpy.mockImplementation(async () => {
      cfg.providers.primary!.apiKeyPool = [
        cfg.providers.primary!.apiKeyPool![1]!,
      ];
      cfg.providers.primary!.apiKey = "placeholder-backup-key";
      return null;
    });
    const res = await patchConfig(cfg, {
      providers: {
        primary: { defaultModel: "model-a-v2" },
      },
    });
    expect(res.status).toBe(200);
    expect(cfg.providers.primary?.defaultModel).toBe("model-a-v2");
    expect(cfg.providers.primary?.apiKey).toBe("placeholder-backup-key");
    expect(cfg.providers.primary?.apiKeyPool).toEqual([
      { id: "k2", key: "placeholder-backup-key", label: "backup" },
    ]);
  });

  test("fails closed when provider non-secret fields change during validation", async () => {
    const cfg = makeConfig();
    saveConfig(cfg);
    resolvedSpy.mockImplementation(async () => {
      cfg.providers.primary!.disabled = true;
      return null;
    });
    const res = await patchConfig(cfg, {
      providers: {
        primary: { defaultModel: "model-a-v2" },
      },
    });
    expect(res.status).toBe(409);
    expect(cfg.providers.primary?.disabled).toBe(true);
    expect(cfg.providers.primary?.defaultModel).toBe("model-a");
  });

  test("deleting codexAutoStart restores the enabled default and invalidates startup health", async () => {
    const cfg = makeConfig();
    cfg.codexAutoStart = false;
    const invalidateSpy = spyOn(
      startupHealthCache,
      "invalidateStartupHealthCache",
    );
    try {
      const res = await patchConfig(cfg, { codexAutoStart: null });
      expect(res.status).toBe(200);
      expect((await res.json()).codexAutoStart).toBe(true);
      expect(Object.hasOwn(cfg, "codexAutoStart")).toBe(false);
      const onDisk = readDiskConfig();
      expect(Object.hasOwn(onDisk, "codexAutoStart")).toBe(false);
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  test("fails closed when requested codexAutoStart changes race a newer setting", async () => {
    const cfg = makeConfig();
    delete cfg.codexAutoStart;
    saveConfig(cfg);
    resolvedSpy.mockImplementation(async () => {
      cfg.codexAutoStart = true;
      return null;
    });
    const res = await patchConfig(cfg, {
      codexAutoStart: false,
      providers: {
        primary: { defaultModel: "model-a-v2" },
      },
    });
    expect(res.status).toBe(409);
    expect(cfg.codexAutoStart).toBe(true);
    expect(cfg.providers.primary?.defaultModel).toBe("model-a");
  });

  test("serializes concurrent config patches across async validation", async () => {
    const cfg = makeConfig();
    saveConfig(cfg);
    let activeValidations = 0;
    let maxActiveValidations = 0;
    resolvedSpy.mockImplementation(async () => {
      activeValidations += 1;
      maxActiveValidations = Math.max(maxActiveValidations, activeValidations);
      await new Promise((resolve) => setTimeout(resolve, 10));
      activeValidations -= 1;
      return null;
    });
    const [first, second] = await Promise.all([
      patchConfig(cfg, {
        providers: { primary: { defaultModel: "model-a-v2" } },
      }),
      patchConfig(cfg, {
        providers: { secondary: { defaultModel: "model-b-v2" } },
      }),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(maxActiveValidations).toBe(1);
    expect(cfg.providers.primary?.defaultModel).toBe("model-a-v2");
    expect(cfg.providers.secondary?.defaultModel).toBe("model-b-v2");
  });

  test("serializes provider field patches with config patches", async () => {
    const cfg = makeConfig();
    saveConfig(cfg);
    let releaseFirstValidation!: () => void;
    const firstValidation = new Promise<void>((resolve) => {
      releaseFirstValidation = resolve;
    });
    let validationCount = 0;
    const validationEvents: string[] = [];
    resolvedSpy.mockImplementation(async () => {
      validationCount += 1;
      const validation = validationCount;
      validationEvents.push(`validation-${validation}:start`);
      if (validation === 1) await firstValidation;
      validationEvents.push(`validation-${validation}:end`);
      return null;
    });

    const providerPatch = patchProvider(cfg, "primary", {
      note: "provider-note",
    });
    for (
      let index = 0;
      index < 10 && !validationEvents.includes("validation-1:start");
      index += 1
    ) {
      await Promise.resolve();
    }
    expect(validationEvents).toEqual(["validation-1:start"]);

    const configPatch = patchConfig(cfg, {
      providers: { primary: { defaultModel: "model-config-patch" } },
    });
    for (let index = 0; index < 10; index += 1) {
      await Promise.resolve();
    }
    expect(validationEvents).toEqual(["validation-1:start"]);
    releaseFirstValidation();
    const [providerRes, configRes] = await Promise.all([
      providerPatch,
      configPatch,
    ]);

    expect(validationEvents).toEqual([
      "validation-1:start",
      "validation-1:end",
      "validation-2:start",
      "validation-2:end",
    ]);
    expect(providerRes.status).toBe(200);
    expect(configRes.status).toBe(200);
    expect(cfg.providers.primary?.note).toBe("provider-note");
    expect(cfg.providers.primary?.defaultModel).toBe("model-config-patch");
  });

  test("releases cooldown disable ownership when disabled changes", async () => {
    const cfg = makeConfig();
    cfg.providers.secondary!.disabled = true;
    cfg.providerCooldowns = {
      secondary: {
        until: Date.now() + 60_000,
        reason: "weekly cap",
        disabledProvider: true,
      },
    };
    saveConfig(cfg);
    const url = new URL("http://127.0.0.1:10100/api/config");
    const req = new Request(url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providers: {
          secondary: { disabled: false },
        },
      }),
    });
    const res = await handleManagementAPI(req, url, cfg);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    expect(cfg.providers.secondary?.disabled).toBe(false);
    expect(cfg.providerCooldowns?.secondary?.disabledProvider).toBe(false);
  });
  test("rejects read-only echoed config fields instead of silently ignoring edits", async () => {
    const cfg = makeConfig();
    saveConfig(cfg);
    const res = await patchConfig(cfg, {
      port: 20200,
      providers: {
        primary: { hasApiKey: false },
      },
    });
    expect(res.status).toBe(400);
    expect(cfg.port).toBe(10100);
    expect(cfg.providers.primary?.apiKey).toBe("placeholder-primary-key");
  });

  test("deletes an omitted provider through explicit merge-patch null semantics", async () => {
    const cfg = makeConfig();
    saveConfig(cfg);
    const res = await patchConfig(cfg, {
      providers: {
        secondary: null,
      },
    });
    expect(res.status).toBe(200);
    expect(Object.hasOwn(cfg.providers, "secondary")).toBe(false);
    expect(Object.hasOwn(readDiskConfig().providers, "secondary")).toBe(false);
  });

  test("deleting a provider clears its provider cap cooldown", async () => {
    const cfg = makeConfig();
    cfg.providerCooldowns = {
      secondary: {
        until: Date.now() + 60_000,
        reason: "weekly cap",
        disabledProvider: true,
      },
    };
    const res = await patchConfig(cfg, { providers: { secondary: null } });
    expect(res.status).toBe(200);
    expect(cfg.providers.secondary).toBeUndefined();
    expect(cfg.providerCooldowns?.secondary).toBeUndefined();
    const onDisk = readDiskConfig();
    expect(onDisk.providerCooldowns?.secondary).toBeUndefined();
  });

  test("rejects deleting a provider still referenced by a combo", async () => {
    const cfg = makeConfig();
    cfg.combos = {
      secondarycombo: {
        targets: [{ provider: "secondary", model: "model-b" }],
        strategy: "failover",
      },
    };
    const res = await patchConfig(cfg, { providers: { secondary: null } });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("combos depend");
    expect(cfg.providers.secondary).toBeDefined();
  });

  test("rejects a provider deletion when a dependent combo appears during validation", async () => {
    const cfg = makeConfig();
    resolvedSpy.mockImplementation(async () => {
      cfg.combos = {
        secondarycombo: {
          targets: [{ provider: "secondary", model: "model-b" }],
          strategy: "failover",
        },
      };
      return null;
    });
    const res = await patchConfig(cfg, {
      providers: {
        primary: { defaultModel: "model-a-v2" },
        secondary: null,
      },
    });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("combos depend");
    expect(cfg.providers.secondary).toBeDefined();
    expect(cfg.providers.primary?.defaultModel).toBe("model-a");
  });

  test("deleting a provider clears its provider context cap", async () => {
    const cfg = makeConfig();
    cfg.providerContextCaps = { secondary: 350000 };
    const res = await patchConfig(cfg, { providers: { secondary: null } });
    expect(res.status).toBe(200);
    expect(cfg.providerContextCaps?.secondary).toBeUndefined();
    const onDisk = readDiskConfig();
    expect(onDisk.providerContextCaps?.secondary).toBeUndefined();
  });

  test("rejects deleting a provider still referenced by fallback", async () => {
    const cfg = makeConfig();
    cfg.providers.primary!.fallback = [
      { provider: "secondary", model: "model-b" },
    ];
    saveConfig(cfg);
    const res = await patchConfig(cfg, {
      providers: {
        secondary: null,
      },
    });
    expect(res.status).toBe(400);
    expect(Object.hasOwn(cfg.providers, "secondary")).toBe(true);
  });

  test("merges nested model override maps without dropping untouched entries", async () => {
    const cfg = makeConfig();
    cfg.providers.primary.modelContextWindows = {
      "model-a": 1000,
      "model-b": 2000,
    };
    cfg.providers.primary.modelReasoningEfforts = {
      "model-a": ["low"],
      "model-b": ["high"],
    };
    const res = await patchConfig(cfg, {
      providers: {
        primary: {
          modelContextWindows: { "model-a": 1500 },
          modelReasoningEfforts: { "model-a": ["medium"] },
        },
      },
    });
    expect(res.status).toBe(200);
    expect(cfg.providers.primary.modelContextWindows).toEqual({
      "model-a": 1500,
      "model-b": 2000,
    });
    expect(cfg.providers.primary.modelReasoningEfforts).toEqual({
      "model-a": ["medium"],
      "model-b": ["high"],
    });
  });

  test("deletes nested model override entries through merge-patch null semantics", async () => {
    const cfg = makeConfig();
    cfg.providers.primary.modelContextWindows = {
      "model-a": 1000,
      "model-b": 2000,
    };
    const res = await patchConfig(cfg, {
      providers: {
        primary: { modelContextWindows: { "model-a": null } },
      },
    });
    expect(res.status).toBe(200);
    expect(cfg.providers.primary.modelContextWindows).toEqual({
      "model-b": 2000,
    });
  });

  test("merges OpenRouter routing subfields and null-deletes them individually", async () => {
    const cfg = makeConfig();
    cfg.providers.primary.baseUrl = "https://openrouter.ai/api/v1";
    cfg.providers.primary.openRouterRouting = {
      order: ["a", "b"],
      only: ["a"],
      allowFallbacks: false,
    };
    const mergeRes = await patchConfig(cfg, {
      providers: {
        primary: { openRouterRouting: { allowFallbacks: true } },
      },
    });
    expect(mergeRes.status).toBe(200);
    expect(cfg.providers.primary.openRouterRouting).toEqual({
      order: ["a", "b"],
      only: ["a"],
      allowFallbacks: true,
    });
    const deleteRes = await patchConfig(cfg, {
      providers: {
        primary: { openRouterRouting: { order: null, only: null } },
      },
    });
    expect(deleteRes.status).toBe(200);
    expect(cfg.providers.primary.openRouterRouting).toEqual({
      allowFallbacks: true,
    });
  });

  test("clears optional provider fields through merge-patch null semantics", async () => {
    const cfg = makeConfig();
    saveConfig(cfg);
    const res = await patchConfig(cfg, {
      providers: {
        primary: {
          defaultModel: null,
          liveModels: null,
        },
      },
    });
    expect(res.status).toBe(200);
    expect(cfg.providers.primary?.defaultModel).toBeUndefined();
    expect(cfg.providers.primary?.liveModels).toBeUndefined();
    expect(cfg.providers.primary?.apiKey).toBe("placeholder-primary-key");
  });

  test("rejects malformed OpenRouter routing shapes", async () => {
    const cfg = makeConfig();
    saveConfig(cfg);
    const res = await patchConfig(cfg, {
      providers: {
        primary: {
          openRouterRouting: { order: "not-an-array" },
          modelOpenRouterRouting: JSON.parse(
            '{"__proto__":{"order":["evil"]}}',
          ),
        },
      },
    });
    expect(res.status).toBe(400);
    expect(cfg.providers.primary?.openRouterRouting).toBeUndefined();
    expect(cfg.providers.primary?.modelOpenRouterRouting).toBeUndefined();
  });

  test("rejects codexAccountMode edits through generic config patch", async () => {
    const cfg = makeConfig();
    cfg.providers.openai = {
      adapter: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      authMode: "forward",
      codexAccountMode: "pool",
    };
    saveConfig(cfg);
    const res = await patchConfig(cfg, {
      providers: {
        openai: { codexAccountMode: "direct" },
      },
    });
    expect(res.status).toBe(400);
    expect(cfg.providers.openai?.codexAccountMode).toBe("pool");
  });
});
