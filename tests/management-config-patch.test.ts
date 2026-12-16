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
import { handleManagementAPI } from "../src/server/management-api";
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

  test("round-trips GET /api/config safeConfigDTO with read-only fields and canonical openai", async () => {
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
      const providers = dto.providers as Record<
        string,
        Record<string, unknown>
      >;
      providers.primary!.defaultModel = "model-roundtrip";

      const patchRes = await fetch(new URL("/api/config", server.url), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(dto),
      });
      expect(patchRes.status).toBe(200);
      const onDisk = readDiskConfig();
      expect(onDisk.providers.primary?.defaultModel).toBe("model-roundtrip");
      expect(onDisk.providers.primary?.apiKey).toBe("placeholder-primary-key");
      expect(onDisk.providers.openai?.note).toBeUndefined();
    } finally {
      server.stop(true);
    }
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
          },
        }),
      ).rejects.toThrow("simulated disk failure");
      expect(cfg.defaultProvider).toBe("primary");
      expect(cfg.codexAutoStart).toBe(true);
      expect(cfg.providers.primary?.defaultModel).toBe("model-a");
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
});
