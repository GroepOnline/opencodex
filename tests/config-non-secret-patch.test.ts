import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as configModule from "../src/config";
import { loadConfig, saveConfig } from "../src/config";
import * as destinationPolicy from "../src/lib/destination-policy";
import { handleManagementAPI } from "../src/server/management-api";
import type { OcxConfig } from "../src/types";
import { ManagementRequest as Request } from "./helpers/management-auth";

const previousOpencodexHome = process.env.OPENCODEX_HOME;
let testHome = "";

function baseConfig(): OcxConfig {
  return {
    port: 10100,
    hostname: "127.0.0.1",
    defaultProvider: "anthropic",
    codexAccountNamespaces: {
      "team-alpha": "@main",
    },
    providers: {
      anthropic: {
        adapter: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "sk-ant-secret-key-123",
        apiKeyPool: [
          { id: "k1", key: "sk-ant-secret-key-123", label: "primary" },
          { id: "k2", key: "sk-ant-backup-key-456", label: "backup" },
        ],
        headers: { "X-Secret-Header": "super-secret" },
        credentialRef: "chefvault://anthropic/prod",
        defaultModel: "claude-3-5-sonnet-20241022",
        models: ["claude-3-5-sonnet-20241022"],
        disabled: false,
      },
      deepseek: {
        adapter: "openai-chat",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-ds-secret-key-789",
        headers: { "X-DeepSeek-Org": "org-secret" },
        defaultModel: "deepseek-chat",
        models: ["deepseek-chat"],
        disabled: false,
      },
    },
  };
}

async function callMgmt(
  config: OcxConfig,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const req = new Request(`http://127.0.0.1:10100${path}`, {
    method,
    headers:
      body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body:
      typeof body === "string"
        ? body
        : body !== undefined
          ? JSON.stringify(body)
          : undefined,
  });
  const res = await handleManagementAPI(req, new URL(req.url), config, {
    refreshCodexCatalog: async () => undefined,
  });
  if (!res) throw new Error(`unhandled route: ${method} ${path}`);
  return res;
}

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "ocx-non-secret-patch-"));
  process.env.OPENCODEX_HOME = testHome;
});

afterEach(() => {
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
  if (testHome) rmSync(testHome, { recursive: true, force: true });
});

describe("PATCH /api/config/non-secret", () => {
  test("rejects prototype-polluting model override keys instead of silently dropping them", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);

    const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
      providers: {
        anthropic: {
          modelContextWindows: JSON.parse('{"__proto__":131072}'),
        },
      },
    });

    expect(res.status).toBe(400);
    expect(cfg.providers.anthropic.modelContextWindows).toBeUndefined();
  });

  test("keeps PUT /api/config disabled with HTTP 405", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);

    const res = await callMgmt(cfg, "PUT", "/api/config", {
      defaultProvider: "deepseek",
    });
    expect(res.status).toBe(405);
    expect(cfg.defaultProvider).toBe("anthropic");
  });

  test("merges valid non-secret edits, updates live config, persists to disk, and preserves all secrets", async () => {
    const ssrfSpy = spyOn(
      destinationPolicy,
      "providerDestinationResolvedError",
    ).mockResolvedValue(null);
    try {
      const cfg = baseConfig();
      saveConfig(cfg);

      // Simulate round-tripping GET /api/config DTO with bulk edits
      const getRes = await callMgmt(cfg, "GET", "/api/config");
      expect(getRes.status).toBe(200);
      const dto = (await getRes.json()) as Record<string, unknown>;
      const providers = dto.providers as Record<
        string,
        Record<string, unknown>
      >;

      dto.defaultProvider = "deepseek";
      providers.anthropic.disabled = true;
      providers.anthropic.models = [
        "claude-3-5-sonnet-20241022",
        "claude-3-7-sonnet",
      ];
      providers.deepseek.fallback = [
        { provider: "anthropic", model: "claude-3-7-sonnet" },
      ];

      const patchRes = await callMgmt(
        cfg,
        "PATCH",
        "/api/config/non-secret",
        dto,
      );
      expect(patchRes.status).toBe(200);
      const payload = (await patchRes.json()) as {
        ok: boolean;
        config: { defaultProvider: string };
      };
      expect(payload.ok).toBe(true);
      expect(payload.config.defaultProvider).toBe("deepseek");

      // Live in-memory config updated immediately
      expect(cfg.defaultProvider).toBe("deepseek");
      expect(cfg.providers.anthropic.disabled).toBe(true);
      expect(cfg.providers.anthropic.models).toEqual([
        "claude-3-5-sonnet-20241022",
        "claude-3-7-sonnet",
      ]);
      expect(cfg.providers.deepseek.fallback).toEqual([
        { provider: "anthropic", model: "claude-3-7-sonnet" },
      ]);

      // All secrets preserved in memory
      expect(cfg.providers.anthropic.apiKey).toBe("sk-ant-secret-key-123");
      expect(cfg.providers.anthropic.apiKeyPool).toHaveLength(2);
      expect(cfg.providers.anthropic.headers).toEqual({
        "X-Secret-Header": "super-secret",
      });
      expect(cfg.providers.anthropic.credentialRef).toBe(
        "chefvault://anthropic/prod",
      );
      expect(cfg.providers.deepseek.apiKey).toBe("sk-ds-secret-key-789");
      expect(cfg.providers.deepseek.headers).toEqual({
        "X-DeepSeek-Org": "org-secret",
      });

      // Persisted to disk with secrets intact
      const persisted = loadConfig();
      expect(persisted.defaultProvider).toBe("deepseek");
      expect(persisted.providers.anthropic.disabled).toBe(true);
      expect(persisted.providers.anthropic.apiKey).toBe(
        "sk-ant-secret-key-123",
      );
      expect(persisted.providers.anthropic.apiKeyPool).toHaveLength(2);
      expect(persisted.providers.anthropic.headers).toEqual({
        "X-Secret-Header": "super-secret",
      });
      expect(persisted.providers.anthropic.credentialRef).toBe(
        "chefvault://anthropic/prod",
      );
      const rawDisk = readFileSync(join(testHome, "config.json"), "utf8");
      expect(rawDisk).toContain("sk-ant-secret-key-123");
      expect(rawDisk).toContain("chefvault://anthropic/prod");
    } finally {
      ssrfSpy.mockRestore();
    }
  });

  test("rejects secret fields (apiKey, apiKeyPool, headers, modified credentialRef) with HTTP 400 and structured code", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);

    for (const [key, value] of [
      ["apiKey", "sk-injected"],
      ["apiKeyPool", [{ id: "bad", key: "sk-injected" }]],
      ["headers", { Authorization: "Bearer evil" }],
      ["credentialRef", "chefvault://evil/secret"],
    ] as const) {
      const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
        providers: {
          anthropic: { [key]: value },
        },
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as {
        code?: string;
        key?: string;
        field?: string;
      };
      expect(body.code).toBe("secret_field_forbidden");
      expect(body.key).toBe(key);
      expect(body.field).toBe(`providers.anthropic.${key}`);
    }

    // Secrets untouched
    expect(cfg.providers.anthropic.apiKey).toBe("sk-ant-secret-key-123");
    expect(cfg.providers.anthropic.credentialRef).toBe(
      "chefvault://anthropic/prod",
    );
  });

  test("rejects unknown top-level and provider fields with HTTP 400 unknown_field", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);

    const topRes = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
      unexpectedFlag: true,
    });
    expect(topRes.status).toBe(400);
    const topBody = (await topRes.json()) as { code?: string; field?: string };
    expect(topBody.code).toBe("unknown_field");
    expect(topBody.field).toBe("unexpectedFlag");

    const provRes = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
      providers: {
        anthropic: { bogusOption: 123 },
      },
    });
    expect(provRes.status).toBe(400);
    const provBody = (await provRes.json()) as {
      code?: string;
      field?: string;
    };
    expect(provBody.code).toBe("unknown_field");
    expect(provBody.field).toBe("providers.anthropic.bogusOption");
  });

  test("enforces SSRF checks when modifying baseUrl or adding a provider", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);

    // Literal metadata/private IP rejected synchronously by providerManagementConfigError
    const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
      providers: {
        deepseek: {
          baseUrl: "http://169.254.169.254/latest/meta-data",
        },
      },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect([
      "invalid_provider_config",
      "invalid_provider_destination",
    ]).toContain(body.code);
    expect(cfg.providers.deepseek.baseUrl).toBe("https://api.deepseek.com/v1");

    // DNS-resolved SSRF failure rejected via providerDestinationResolvedError
    const ssrfSpy = spyOn(
      destinationPolicy,
      "providerDestinationResolvedError",
    ).mockResolvedValue(
      "provider deepseek resolves to blocked private address",
    );
    try {
      const dnsRes = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
        providers: {
          deepseek: {
            baseUrl: "https://internal-ssrf.example.test/v1",
          },
        },
      });
      expect(dnsRes.status).toBe(400);
      const dnsBody = (await dnsRes.json()) as {
        code?: string;
        error?: string;
      };
      expect(dnsBody.code).toBe("invalid_provider_destination");
      expect(dnsBody.error).toContain("blocked private address");
      expect(cfg.providers.deepseek.baseUrl).toBe(
        "https://api.deepseek.com/v1",
      );
    } finally {
      ssrfSpy.mockRestore();
    }
  });

  test("enforces namespace collision checks when adding a provider key", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);

    const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
      providers: {
        "team-alpha": {
          adapter: "openai-chat",
          baseUrl: "https://api.example.com/v1",
        },
      },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("namespace_collision");
    expect(cfg.providers["team-alpha"]).toBeUndefined();
  });

  test("rejects disabling the active defaultProvider without changing defaultProvider", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);

    const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
      providers: {
        anthropic: { disabled: true },
      },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("invalid_default_provider");
    expect(cfg.providers.anthropic.disabled).toBe(false);
  });

  test("normalizes modelReasoningEfforts entries before persisting them", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);

    const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
      providers: {
        anthropic: {
          modelReasoningEfforts: {
            " claude-3-5-sonnet-20241022 ": [" low ", "low", " high "],
          },
          modelContextWindows: {
            " claude-3-5-sonnet-20241022 ": 200000,
          },
        },
      },
    });
    expect(res.status).toBe(200);
    expect(
      cfg.providers.anthropic.modelReasoningEfforts?.[
        "claude-3-5-sonnet-20241022"
      ],
    ).toEqual(["low", "high"]);
    expect(cfg.providers.anthropic.modelContextWindows).toEqual({
      "claude-3-5-sonnet-20241022": 200000,
    });
  });

  test("restores the live config when persistence fails", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);
    const saveSpy = spyOn(
      configModule,
      "saveConfigPreservingClaudeCode",
    ).mockImplementation(() => {
      throw new Error("simulated disk failure");
    });
    try {
      await expect(
        callMgmt(cfg, "PATCH", "/api/config/non-secret", {
          defaultProvider: "deepseek",
          providers: {
            anthropic: { disabled: true },
          },
        }),
      ).rejects.toThrow("simulated disk failure");
      expect(cfg.defaultProvider).toBe("anthropic");
      expect(cfg.providers.anthropic.disabled).toBe(false);
    } finally {
      saveSpy.mockRestore();
    }
  });

  test("does not overwrite an unchanged defaultProvider that changed during validation", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);
    const ssrfSpy = spyOn(
      destinationPolicy,
      "providerDestinationResolvedError",
    ).mockImplementation(async () => {
      cfg.defaultProvider = "deepseek";
      return null;
    });
    try {
      const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
        providers: {
          anthropic: {
            models: ["claude-3-5-sonnet-20241022", "claude-3-7-sonnet"],
          },
        },
      });
      expect(res.status).toBe(200);
      expect(cfg.defaultProvider).toBe("deepseek");
    } finally {
      ssrfSpy.mockRestore();
    }
  });

  test("preserves provider credentials rotated while async validation is running", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);
    const ssrfSpy = spyOn(
      destinationPolicy,
      "providerDestinationResolvedError",
    ).mockImplementation(async () => {
      cfg.providers.anthropic.apiKeyPool = [
        cfg.providers.anthropic.apiKeyPool![1]!,
      ];
      cfg.providers.anthropic.apiKey = "sk-ant-backup-key-456";
      return null;
    });
    try {
      const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
        providers: {
          anthropic: {
            models: ["claude-3-5-sonnet-20241022", "claude-3-7-sonnet"],
          },
        },
      });
      expect(res.status).toBe(200);
      expect(cfg.providers.anthropic.apiKey).toBe("sk-ant-backup-key-456");
      expect(cfg.providers.anthropic.apiKeyPool).toEqual([
        { id: "k2", key: "sk-ant-backup-key-456", label: "backup" },
      ]);
    } finally {
      ssrfSpy.mockRestore();
    }
  });

  test("does not resurrect a provider deleted while async validation is running", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);
    const ssrfSpy = spyOn(
      destinationPolicy,
      "providerDestinationResolvedError",
    ).mockImplementation(async () => {
      delete cfg.providers.anthropic;
      return null;
    });
    try {
      const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
        providers: {
          anthropic: {
            models: ["claude-3-5-sonnet-20241022", "claude-3-7-sonnet"],
          },
        },
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code?: string };
      expect(body.code).toBe("concurrent_provider_conflict");
      expect(cfg.providers.anthropic).toBeUndefined();
    } finally {
      ssrfSpy.mockRestore();
    }
  });

  test("fails closed when provider non-secret fields change during validation", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);
    const ssrfSpy = spyOn(
      destinationPolicy,
      "providerDestinationResolvedError",
    ).mockImplementation(async () => {
      cfg.providers.anthropic.disabled = true;
      return null;
    });
    try {
      const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
        providers: {
          anthropic: {
            models: ["claude-3-5-sonnet-20241022", "claude-3-7-sonnet"],
          },
        },
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code?: string };
      expect(body.code).toBe("concurrent_provider_conflict");
      expect(cfg.providers.anthropic.disabled).toBe(true);
      expect(cfg.providers.anthropic.models).toEqual([
        "claude-3-5-sonnet-20241022",
      ]);
    } finally {
      ssrfSpy.mockRestore();
    }
  });

  test("fails closed when a requested defaultProvider change races another default update", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);
    const ssrfSpy = spyOn(
      destinationPolicy,
      "providerDestinationResolvedError",
    ).mockImplementation(async () => {
      cfg.defaultProvider = "deepseek";
      return null;
    });
    try {
      const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
        defaultProvider: "anthropic",
        providers: {
          anthropic: {
            models: ["claude-3-5-sonnet-20241022", "claude-3-7-sonnet"],
          },
        },
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code?: string };
      expect(body.code).toBe("concurrent_provider_conflict");
      expect(cfg.defaultProvider).toBe("deepseek");
    } finally {
      ssrfSpy.mockRestore();
    }
  });

  test("fails closed when a requested defaultProvider target is deleted during validation", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);
    const ssrfSpy = spyOn(
      destinationPolicy,
      "providerDestinationResolvedError",
    ).mockImplementation(async () => {
      delete cfg.providers.deepseek;
      return null;
    });
    try {
      const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
        defaultProvider: "deepseek",
        providers: {
          anthropic: {
            models: ["claude-3-5-sonnet-20241022", "claude-3-7-sonnet"],
          },
        },
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code?: string };
      expect(body.code).toBe("concurrent_provider_conflict");
      expect(cfg.defaultProvider).toBe("anthropic");
      expect(cfg.providers.deepseek).toBeUndefined();
    } finally {
      ssrfSpy.mockRestore();
    }
  });

  test("fails closed when a requested defaultProvider target is disabled during validation", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);
    const ssrfSpy = spyOn(
      destinationPolicy,
      "providerDestinationResolvedError",
    ).mockImplementation(async () => {
      cfg.providers.deepseek.disabled = true;
      return null;
    });
    try {
      const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
        defaultProvider: "deepseek",
        providers: {
          anthropic: {
            models: ["claude-3-5-sonnet-20241022", "claude-3-7-sonnet"],
          },
        },
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code?: string };
      expect(body.code).toBe("concurrent_provider_conflict");
      expect(cfg.defaultProvider).toBe("anthropic");
      expect(cfg.providers.deepseek.disabled).toBe(true);
    } finally {
      ssrfSpy.mockRestore();
    }
  });

  test("fails closed when a fallback provider target is deleted during validation", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);
    const ssrfSpy = spyOn(
      destinationPolicy,
      "providerDestinationResolvedError",
    ).mockImplementation(async () => {
      delete cfg.providers.deepseek;
      return null;
    });
    try {
      const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
        providers: {
          anthropic: {
            models: ["claude-3-5-sonnet-20241022", "claude-3-7-sonnet"],
            fallback: [{ provider: "deepseek", model: "deepseek-chat" }],
          },
        },
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code?: string };
      expect(body.code).toBe("concurrent_provider_conflict");
      expect(cfg.providers.deepseek).toBeUndefined();
      expect(cfg.providers.anthropic.fallback).toBeUndefined();
    } finally {
      ssrfSpy.mockRestore();
    }
  });

  test("serializes concurrent non-secret patches across async validation", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);
    let activeValidations = 0;
    let maxActiveValidations = 0;
    const ssrfSpy = spyOn(
      destinationPolicy,
      "providerDestinationResolvedError",
    ).mockImplementation(async () => {
      activeValidations += 1;
      maxActiveValidations = Math.max(maxActiveValidations, activeValidations);
      await new Promise((resolve) => setTimeout(resolve, 10));
      activeValidations -= 1;
      return null;
    });
    try {
      const [first, second] = await Promise.all([
        callMgmt(cfg, "PATCH", "/api/config/non-secret", {
          providers: {
            anthropic: {
              models: ["claude-3-5-sonnet-20241022", "claude-3-7-sonnet"],
            },
          },
        }),
        callMgmt(cfg, "PATCH", "/api/config/non-secret", {
          providers: {
            deepseek: {
              models: ["deepseek-chat", "deepseek-reasoner"],
            },
          },
        }),
      ]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(maxActiveValidations).toBe(1);
    } finally {
      ssrfSpy.mockRestore();
    }
  });

  test("validates config and destination before re-enabling a disabled provider", async () => {
    const cfg = baseConfig();
    cfg.providers.deepseek.disabled = true;
    cfg.providers.deepseek.baseUrl = "http://169.254.169.254/latest/meta-data";
    saveConfig(cfg);

    const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
      providers: {
        deepseek: { disabled: false },
      },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect([
      "invalid_provider_config",
      "invalid_provider_destination",
    ]).toContain(body.code);
    expect(cfg.providers.deepseek.disabled).toBe(true);
  });

  test("allows an unrelated patch when the stored default provider is already invalid", async () => {
    const cfg = baseConfig();
    cfg.defaultProvider = "missing-provider";
    saveConfig(cfg);

    const res = await callMgmt(cfg, "PATCH", "/api/config/non-secret", {
      providers: {
        anthropic: {
          models: ["claude-3-5-sonnet-20241022", "claude-3-7-sonnet"],
        },
      },
    });
    expect(res.status).toBe(200);
    expect(cfg.providers.anthropic.models).toEqual([
      "claude-3-5-sonnet-20241022",
      "claude-3-7-sonnet",
    ]);
    expect(cfg.defaultProvider).toBe("missing-provider");
  });

  test("rejects malformed JSON body with HTTP 400 invalid_json", async () => {
    const cfg = baseConfig();
    saveConfig(cfg);

    const res = await callMgmt(
      cfg,
      "PATCH",
      "/api/config/non-secret",
      "{not valid json",
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("invalid_json");
  });
});
