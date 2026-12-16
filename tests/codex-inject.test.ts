import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyEol,
  buildOpenaiBaseUrlLine,
  buildProfileFile,
  buildProviderTableBlock,
  chooseCatalogPathForInjection,
  dominantEol,
  hasUserOwnedRootOpenaiBaseUrl,
  setRootModelCatalogPath,
  setRootOpenaiBaseUrl,
  shouldInjectApiAuthHeader,
  stripInjectedOpenaiBaseUrl,
  stripOpencodexConfig,
  stripRootContextWindowOverrides,
  stripRootModelCatalogPath,
} from "../src/codex/inject";
import {
  MANAGED_AGENTS_TABLE_MARKER,
  MANAGED_SUBAGENT_DEFAULT_MARKER,
} from "../src/codex/subagent-defaults";

describe("Codex config injection", () => {
  test("keeps the OpenCodex provider independent from ChatGPT account auth", () => {
    const block = buildProviderTableBlock(10100);

    expect(block).toContain("[model_providers.opencodex]");
    expect(block).toContain('wire_api = "responses"');
    expect(block).toContain("requires_openai_auth = false");
    expect(block).not.toContain("supports_websockets");
  });

  test("can suppress provider-level Responses WebSocket support for explicit opt-out", () => {
    const block = buildProviderTableBlock(10100, false);

    expect(block).not.toContain("supports_websockets");
  });

  test("can advertise provider-level Responses WebSocket support for explicit opt-in", () => {
    const block = buildProviderTableBlock(10100, true);

    expect(block).toContain("supports_websockets = true");
  });

  test("can inject Codex provider API auth header from environment for non-loopback proxy mode", () => {
    const block = buildProviderTableBlock(10100, false, true);

    expect(block).toContain(
      'env_http_headers = { "x-opencodex-api-key" = "OPENCODEX_API_AUTH_TOKEN" }',
    );
    expect(block).not.toContain("CF-Access-Client-Id");
    expect(block).not.toContain("CF-Access-Client-Secret");
  });

  test("non-loopback LAN bind injects API key only, not CF Access service token headers", () => {
    const block = buildProviderTableBlock(10100, false, true, "192.168.1.20");

    expect(block).toContain(
      'env_http_headers = { "x-opencodex-api-key" = "OPENCODEX_API_AUTH_TOKEN" }',
    );
    expect(block).not.toContain("CF-Access-Client-Id");
    expect(block).not.toContain("CF-Access-Client-Secret");
  });

  test("hostname alone does not grant CF Access service-token trust", () => {
    const previousAllowed = process.env.CF_ACCESS_ALLOWED_HOSTS;
    const previousHost = process.env.CF_ACCESS_HOST;
    try {
      delete process.env.CF_ACCESS_ALLOWED_HOSTS;
      delete process.env.CF_ACCESS_HOST;
      const block = buildProviderTableBlock(
        10100,
        false,
        true,
        "ocx.chefgroep.online",
      );

      expect(block).toContain(
        'env_http_headers = { "x-opencodex-api-key" = "OPENCODEX_API_AUTH_TOKEN" }',
      );
      expect(block).not.toContain("CF-Access-Client-Id");
      expect(block).not.toContain("CF-Access-Client-Secret");
    } finally {
      if (previousAllowed === undefined)
        delete process.env.CF_ACCESS_ALLOWED_HOSTS;
      else process.env.CF_ACCESS_ALLOWED_HOSTS = previousAllowed;
      if (previousHost === undefined) delete process.env.CF_ACCESS_HOST;
      else process.env.CF_ACCESS_HOST = previousHost;
    }
  });

  test("explicitly configured CF Access-trusted host injects API key plus CF Access service token headers", () => {
    const previous = process.env.CF_ACCESS_ALLOWED_HOSTS;
    try {
      process.env.CF_ACCESS_ALLOWED_HOSTS = "ocx.chefgroep.online";
      const block = buildProviderTableBlock(
        10100,
        false,
        true,
        "ocx.chefgroep.online",
      );

      expect(block).toContain(
        'env_http_headers = { "x-opencodex-api-key" = "OPENCODEX_API_AUTH_TOKEN", "CF-Access-Client-Id" = "CF_ACCESS_CLIENT_ID", "CF-Access-Client-Secret" = "CF_ACCESS_CLIENT_SECRET" }',
      );
    } finally {
      if (previous === undefined) delete process.env.CF_ACCESS_ALLOWED_HOSTS;
      else process.env.CF_ACCESS_ALLOWED_HOSTS = previous;
    }
  });

  test("CF Access trusted host entries accept URL-style and trailing-dot host spelling", () => {
    const previous = process.env.CF_ACCESS_ALLOWED_HOSTS;
    try {
      process.env.CF_ACCESS_ALLOWED_HOSTS =
        "https://ocx.chefgroep.online/, fallback.chefgroep.online.";
      const block = buildProviderTableBlock(
        10100,
        false,
        true,
        "ocx.chefgroep.online",
      );
      const fallbackBlock = buildProviderTableBlock(
        10100,
        false,
        true,
        "fallback.chefgroep.online",
      );

      for (const value of [block, fallbackBlock]) {
        expect(value).toContain(
          '"CF-Access-Client-Id" = "CF_ACCESS_CLIENT_ID"',
        );
      }
    } finally {
      if (previous === undefined) delete process.env.CF_ACCESS_ALLOWED_HOSTS;
      else process.env.CF_ACCESS_ALLOWED_HOSTS = previous;
    }
  });

  test("CF Access URL-style entries with an explicit port only trust that port", () => {
    const previous = process.env.CF_ACCESS_ALLOWED_HOSTS;
    try {
      process.env.CF_ACCESS_ALLOWED_HOSTS =
        "https://ocx.chefgroep.online:443, https://ocx.chefgroep.online:8443";

      const wrongPort = buildProviderTableBlock(
        10100,
        false,
        true,
        "ocx.chefgroep.online",
      );
      const rightPort = buildProviderTableBlock(
        8443,
        false,
        true,
        "ocx.chefgroep.online",
      );

      expect(wrongPort).not.toContain("CF-Access-Client-Id");
      expect(wrongPort).not.toContain("CF-Access-Client-Secret");
      for (const block of [
        rightPort,
        buildProviderTableBlock(443, false, true, "ocx.chefgroep.online"),
      ]) {
        expect(block).toContain(
          '"CF-Access-Client-Id" = "CF_ACCESS_CLIENT_ID"',
        );
        expect(block).toContain(
          '"CF-Access-Client-Secret" = "CF_ACCESS_CLIENT_SECRET"',
        );
      }
    } finally {
      if (previous === undefined) delete process.env.CF_ACCESS_ALLOWED_HOSTS;
      else process.env.CF_ACCESS_ALLOWED_HOSTS = previous;
    }
  });

  test("CF Access URL-style explicit ports survive backslash delimiters", () => {
    const previous = process.env.CF_ACCESS_ALLOWED_HOSTS;
    try {
      process.env.CF_ACCESS_ALLOWED_HOSTS =
        "https://ocx.chefgroep.online:443\\edge, https://ocx.chefgroep.online:8443\\edge";

      const wrongPort = buildProviderTableBlock(
        10100,
        false,
        true,
        "ocx.chefgroep.online",
      );
      const rightPort = buildProviderTableBlock(
        8443,
        false,
        true,
        "ocx.chefgroep.online",
      );

      expect(wrongPort).not.toContain("CF-Access-Client-Id");
      expect(wrongPort).not.toContain("CF-Access-Client-Secret");
      for (const block of [
        rightPort,
        buildProviderTableBlock(443, false, true, "ocx.chefgroep.online"),
      ]) {
        expect(block).toContain(
          '"CF-Access-Client-Id" = "CF_ACCESS_CLIENT_ID"',
        );
        expect(block).toContain(
          '"CF-Access-Client-Secret" = "CF_ACCESS_CLIENT_SECRET"',
        );
      }
    } finally {
      if (previous === undefined) delete process.env.CF_ACCESS_ALLOWED_HOSTS;
      else process.env.CF_ACCESS_ALLOWED_HOSTS = previous;
    }
  });

  test("CF Access URL-style explicit ports survive WHATWG whitespace stripping", () => {
    const previous = process.env.CF_ACCESS_ALLOWED_HOSTS;
    try {
      for (const allowedHost of [
        "https://ocx.chefgroep.online:8\t443/edge",
        "https://ocx.chefgroep.online:8443\n\\edge",
        "https://ocx.chefgroep.online:8443\x1b",
        "\x01https://ocx.chefgroep.online:8443/edge",
      ]) {
        process.env.CF_ACCESS_ALLOWED_HOSTS = allowedHost;
        const wrongPort = buildProviderTableBlock(
          10100,
          false,
          true,
          "ocx.chefgroep.online",
        );
        const rightPort = buildProviderTableBlock(
          8443,
          false,
          true,
          "ocx.chefgroep.online",
        );
        expect(wrongPort).not.toContain("CF-Access-Client-Id");
        expect(wrongPort).not.toContain("CF-Access-Client-Secret");
        expect(rightPort).toContain(
          '"CF-Access-Client-Id" = "CF_ACCESS_CLIENT_ID"',
        );
        expect(rightPort).toContain(
          '"CF-Access-Client-Secret" = "CF_ACCESS_CLIENT_SECRET"',
        );
      }
    } finally {
      if (previous === undefined) delete process.env.CF_ACCESS_ALLOWED_HOSTS;
      else process.env.CF_ACCESS_ALLOWED_HOSTS = previous;
    }
  });

  test("shouldInjectApiAuthHeader follows OPENCODEX_BIND_HOST when config.hostname is unset", () => {
    const previousBindHost = process.env.OPENCODEX_BIND_HOST;
    try {
      process.env.OPENCODEX_BIND_HOST = "0.0.0.0";
      expect(shouldInjectApiAuthHeader({})).toBe(true);
      expect(shouldInjectApiAuthHeader(undefined)).toBe(true);

      process.env.OPENCODEX_BIND_HOST = "127.0.0.1";
      expect(shouldInjectApiAuthHeader({})).toBe(false);
    } finally {
      if (previousBindHost === undefined)
        delete process.env.OPENCODEX_BIND_HOST;
      else process.env.OPENCODEX_BIND_HOST = previousBindHost;
    }
  });

  test("injected base_url matches the actual bind: literal 127.0.0.1 for loopback/wildcard (Windows resolves localhost to ::1 first)", () => {
    expect(buildProviderTableBlock(10100, false, false, undefined)).toContain(
      'base_url = "http://127.0.0.1:10100/v1"',
    );
    expect(buildProviderTableBlock(10100, false, false, "localhost")).toContain(
      'base_url = "http://127.0.0.1:10100/v1"',
    );
    expect(buildProviderTableBlock(10100, false, false, "0.0.0.0")).toContain(
      'base_url = "http://127.0.0.1:10100/v1"',
    );
    expect(buildProviderTableBlock(10100, false, false, "::")).toContain(
      'base_url = "http://127.0.0.1:10100/v1"',
    );
    expect(buildProviderTableBlock(10100, false, false, "::1")).toContain(
      'base_url = "http://[::1]:10100/v1"',
    );
    expect(buildProviderTableBlock(10100, false, false, "[::1]")).toContain(
      'base_url = "http://[::1]:10100/v1"',
    );
    expect(
      buildProviderTableBlock(10100, false, false, "192.168.1.20"),
    ).toContain('base_url = "http://192.168.1.20:10100/v1"');
    expect(
      buildProviderTableBlock(10100, false, false, "2001:db8::5"),
    ).toContain('base_url = "http://[2001:db8::5]:10100/v1"');
  });

  test("strips stale root context-window overrides on injection so the catalog drives model context (gpt-5.5 regression)", () => {
    const cleaned = stripRootContextWindowOverrides(
      [
        'model_provider = "opencodex"',
        "model_context_window = 1000000",
        "model_auto_compact_token_limit = 900000",
        'model = "gpt-5.5"',
        "",
        "[model_providers.opencodex]",
        "# a nested table key must survive",
        "model_context_window = 272000",
        "",
      ].join("\n"),
    );

    // Root-level overrides (before the first table header) are removed.
    expect(cleaned).not.toMatch(/^model_context_window = 1000000$/m);
    expect(cleaned).not.toMatch(/^model_auto_compact_token_limit = 900000$/m);
    // Non-context-window root keys are untouched.
    expect(cleaned).toContain('model_provider = "opencodex"');
    expect(cleaned).toContain('model = "gpt-5.5"');
    // Table-nested keys (after the first [table]) are preserved.
    expect(cleaned).toContain("model_context_window = 272000");
  });

  test("preserves user root context-window overrides when restoring native Codex", () => {
    const stripped = stripOpencodexConfig(
      [
        'model = "gpt-5.5"',
        "model_context_window = 1000000",
        "model_auto_compact_token_limit = 900000",
        'model_catalog_json = "/tmp/opencodex-catalog.json"',
        'model_provider = "opencodex"',
        "",
        "[features]",
        "fast_mode = true",
        "",
      ].join("\n"),
    );

    expect(stripped).toContain('model = "gpt-5.5"');
    expect(stripped).toContain("model_context_window = 1000000");
    expect(stripped).toContain("model_auto_compact_token_limit = 900000");
    expect(stripped).not.toContain("model_provider");
    expect(stripped).not.toContain("model_catalog_json");
  });

  test("removes root routed model names when restoring native Codex", () => {
    const stripped = stripOpencodexConfig(
      [
        'model_provider = "opencodex"',
        'model = "opencode-go/minimax-m3"',
        'model_verbosity = "high"',
        "",
        "[features]",
        "fast_mode = true",
        "",
      ].join("\n"),
    );

    expect(stripped).not.toContain('model = "opencode-go/minimax-m3"');
    expect(stripped).toContain('model_verbosity = "high"');
  });

  test("preserves non-opencodex routed model names during fallback restore", () => {
    const stripped = stripOpencodexConfig(
      [
        'model_provider = "proxy"',
        'model = "openrouter/foo"',
        "",
        "[model_providers.proxy]",
        'name = "Existing Proxy"',
        'base_url = "https://proxy.example.test/v1"',
        'wire_api = "responses"',
        "",
      ].join("\n"),
    );

    expect(stripped).toContain('model_provider = "proxy"');
    expect(stripped).toContain('model = "openrouter/foo"');
    expect(stripped).toContain("[model_providers.proxy]");
  });

  test("loopback fallback file uses the Design B root override (no provider table)", () => {
    const profile = buildProfileFile(10100, null);

    expect(profile).toContain('openai_base_url = "http://127.0.0.1:10100/v1"');
    expect(profile).not.toContain('model_provider = "opencodex"');
    expect(profile).not.toContain("[model_providers.opencodex]");
    expect(profile).not.toContain("model_catalog_json");
    expect(profile).toContain("fast_mode = true");
  });

  test("non-loopback fallback profile keeps the legacy provider-table shape with the injected host", () => {
    const profile = buildProfileFile(10100, null, false, true, "192.168.1.20");

    expect(profile).toContain("proxy at 192.168.1.20:10100");
    expect(profile).toContain('base_url = "http://192.168.1.20:10100/v1"');
    expect(profile).toContain('model_provider = "opencodex"');
    expect(profile).toContain("[model_providers.opencodex]");
  });

  test("non-loopback fallback profile mirrors websocket and API auth provider options", () => {
    const profile = buildProfileFile(
      10100,
      "/tmp/opencodex-catalog.json",
      true,
      true,
    );

    expect(profile).toContain(
      'model_catalog_json = "/tmp/opencodex-catalog.json"',
    );
    expect(profile).toContain("supports_websockets = true");
    expect(profile).toContain(
      'env_http_headers = { "x-opencodex-api-key" = "OPENCODEX_API_AUTH_TOKEN" }',
    );
    expect(profile).not.toContain("CF-Access-Client-Id");
  });

  test("non-loopback fallback profile for an explicitly trusted CF Access host includes all auth headers", () => {
    const previous = process.env.CF_ACCESS_ALLOWED_HOSTS;
    try {
      process.env.CF_ACCESS_ALLOWED_HOSTS = "ocx.chefgroep.online";
      const profile = buildProfileFile(
        10100,
        "/tmp/opencodex-catalog.json",
        true,
        true,
        "ocx.chefgroep.online",
      );

      expect(profile).toContain(
        'env_http_headers = { "x-opencodex-api-key" = "OPENCODEX_API_AUTH_TOKEN", "CF-Access-Client-Id" = "CF_ACCESS_CLIENT_ID", "CF-Access-Client-Secret" = "CF_ACCESS_CLIENT_SECRET" }',
      );
    } finally {
      if (previous === undefined) delete process.env.CF_ACCESS_ALLOWED_HOSTS;
      else process.env.CF_ACCESS_ALLOWED_HOSTS = previous;
    }
  });

  test("treats an unmarked root openai_base_url as an external ownership boundary", () => {
    expect(
      hasUserOwnedRootOpenaiBaseUrl(
        'openai_base_url = "https://my-own-gateway.example/v1"\n',
      ),
    ).toBe(true);

    const managed = setRootOpenaiBaseUrl(
      'model = "gpt-6.1-sol"\n',
      10100,
    ).content;
    expect(hasUserOwnedRootOpenaiBaseUrl(managed)).toBe(false);
  });

  test("honors an explicit unavailable catalog decision", () => {
    const path = chooseCatalogPathForInjection(
      'model_catalog_json = "/tmp/opencodex-catalog.json"\n',
      null,
    );

    expect(path).toBeNull();
  });

  test("falls back to native metadata when the managed catalog omits the selected native model", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-native-coverage-"));
    const catalogPath = join(dir, "opencodex-catalog.json");
    try {
      writeFileSync(
        catalogPath,
        JSON.stringify({
          models: [{ slug: "gpt-5.6-sol", context_window: 372000 }],
        }),
      );

      const config = [
        'model = "gpt-6.1-sol"',
        'model_catalog_json = "/stale/native-plus-ocx.json"',
        "",
      ].join("\n");
      expect(chooseCatalogPathForInjection(config, catalogPath)).toBeNull();

      writeFileSync(
        catalogPath,
        JSON.stringify({
          models: [
            {
              slug: "gpt-6.1-sol",
              context_window: 400000,
              supports_search_tool: true,
              tool_mode: "code_mode_only",
            },
          ],
        }),
      );
      expect(chooseCatalogPathForInjection(config, catalogPath)).toBe(
        catalogPath,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not misclassify a bare third-party selector as a native coverage guard", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-bare-routed-"));
    const catalogPath = join(dir, "opencodex-catalog.json");
    try {
      writeFileSync(catalogPath, JSON.stringify({ models: [] }));
      expect(
        chooseCatalogPathForInjection(
          'model = "glm-5.2-fast-preview"\n',
          catalogPath,
        ),
      ).toBe(catalogPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("managed routing replaces a pre-existing merged catalog with the canonical OCX catalog", () => {
    const original = [
      'model = "gpt-6.1-sol"',
      'model_catalog_json = "/home/joep/.codex/model-catalogs/native-plus-ocx.json"',
      "",
      "[features]",
      "fast_mode = true",
      "",
    ].join("\n");

    const injected = setRootModelCatalogPath(
      original,
      "/home/joep/.codex/opencodex-catalog.json",
    );

    expect(injected).toContain(
      'model_catalog_json = "/home/joep/.codex/opencodex-catalog.json"',
    );
    expect(injected).not.toContain("native-plus-ocx.json");
    expect(injected.match(/model_catalog_json/g)?.length).toBe(1);
    expect(injected).toContain('model = "gpt-6.1-sol"');
  });

  test("managed routing removes any root catalog override when the OCX catalog is unavailable", () => {
    const original = [
      'model = "gpt-6.1-sol"',
      'model_catalog_json = "/home/joep/.codex/model-catalogs/native-plus-ocx.json"',
      "",
      "[profiles.work]",
      'model_catalog_json = "/tmp/profile-only.json"',
      "",
    ].join("\n");

    const injected = stripRootModelCatalogPath(original);

    expect(injected).not.toContain("native-plus-ocx.json");
    expect(injected).toContain('model_catalog_json = "/tmp/profile-only.json"');
    expect(injected).toContain('model = "gpt-6.1-sol"');
  });

  test("strips injected TOML sections without swallowing later indented tables", () => {
    const stripped = stripOpencodexConfig(
      [
        'model_provider = "opencodex"',
        "",
        "# Auto-injected by opencodex",
        " [model_providers.opencodex]",
        'name = "OpenCodex Proxy"',
        'base_url = "http://localhost:10100/v1"',
        " [plugins.safe]",
        "enabled = true",
        "",
        " [profiles.opencodex]",
        'model_provider = "opencodex"',
        " [profiles.work]",
        'model = "gpt-5.5"',
        "",
      ].join("\n"),
    );

    expect(stripped).toContain("[plugins.safe]");
    expect(stripped).toContain("enabled = true");
    expect(stripped).toContain("[profiles.work]");
    expect(stripped).toContain('model = "gpt-5.5"');
    expect(stripped).not.toContain("[model_providers.opencodex]");
    expect(stripped).not.toContain("[profiles.opencodex]");
  });

  test("strip removes only marker-owned native subagent defaults", () => {
    const stripped = stripOpencodexConfig(
      [
        MANAGED_AGENTS_TABLE_MARKER,
        "[agents]",
        MANAGED_SUBAGENT_DEFAULT_MARKER,
        'default_subagent_model = "gpt-5.6-sol"',
        MANAGED_SUBAGENT_DEFAULT_MARKER,
        'default_subagent_reasoning_effort = "high"',
        "max_threads = 8",
        "",
      ].join("\n"),
    );

    expect(stripped).toContain("[agents]");
    expect(stripped).toContain("max_threads = 8");
    expect(stripped).not.toContain(MANAGED_AGENTS_TABLE_MARKER);
    expect(stripped).not.toContain(MANAGED_SUBAGENT_DEFAULT_MARKER);
    expect(stripped).not.toContain("default_subagent_model");
    expect(stripped).not.toContain("default_subagent_reasoning_effort");
  });
});

describe("Design B openai_base_url injection", () => {
  test("buildOpenaiBaseUrlLine matches the actual bind host", () => {
    expect(buildOpenaiBaseUrlLine(10100)).toBe(
      'openai_base_url = "http://127.0.0.1:10100/v1"',
    );
    expect(buildOpenaiBaseUrlLine(10100, "localhost")).toBe(
      'openai_base_url = "http://127.0.0.1:10100/v1"',
    );
    expect(buildOpenaiBaseUrlLine(10100, "::1")).toBe(
      'openai_base_url = "http://[::1]:10100/v1"',
    );
  });

  test("inserts marker + root key before the first table header", () => {
    const { content, keptUserBaseUrl } = setRootOpenaiBaseUrl(
      ['model = "gpt-5.5"', "", "[features]", "fast_mode = true", ""].join(
        "\n",
      ),
      10100,
    );

    expect(keptUserBaseUrl).toBe(false);
    const lines = content.split("\n");
    const markerIdx = lines.findIndex((l) =>
      l.includes("Auto-injected by opencodex"),
    );
    const keyIdx = lines.findIndex((l) => l.startsWith("openai_base_url"));
    const tableIdx = lines.findIndex((l) => l.trim() === "[features]");
    expect(markerIdx).toBeGreaterThanOrEqual(0);
    expect(keyIdx).toBe(markerIdx + 1);
    expect(keyIdx).toBeLessThan(tableIdx);
  });

  test("re-inject is idempotent and rewrites the marker-owned line on port change", () => {
    const first = setRootOpenaiBaseUrl(
      'model = "gpt-5.5"\n\n[features]\nfast_mode = true\n',
      10100,
    ).content;
    const second = setRootOpenaiBaseUrl(first, 10190).content;

    expect(second.match(/openai_base_url/g)?.length).toBe(1);
    expect(second.match(/Auto-injected by opencodex/g)?.length).toBe(1);
    expect(second).toContain('openai_base_url = "http://127.0.0.1:10190/v1"');
  });

  test("keeps a user's own root openai_base_url and injects nothing", () => {
    const original = [
      'openai_base_url = "https://my-own-gateway.example/v1"',
      "",
      "[features]",
      "fast_mode = true",
      "",
    ].join("\n");
    const { content, keptUserBaseUrl } = setRootOpenaiBaseUrl(original, 10100);

    expect(keptUserBaseUrl).toBe(true);
    expect(content).toBe(original);
  });

  test("strip removes only the marker-owned pair; a user's own line survives", () => {
    const injected = setRootOpenaiBaseUrl(
      'model = "gpt-5.5"\n\n[features]\nfast_mode = true\n',
      10100,
    ).content;
    const stripped = stripInjectedOpenaiBaseUrl(injected);
    expect(stripped).not.toContain("openai_base_url");
    expect(stripped).not.toContain("Auto-injected by opencodex");

    const userOwned =
      'openai_base_url = "https://my-own-gateway.example/v1"\n\n[features]\n';
    expect(stripInjectedOpenaiBaseUrl(userOwned)).toBe(userOwned);
  });

  test("stripOpencodexConfig removes the Design B form including routed root models", () => {
    const injected = setRootOpenaiBaseUrl(
      [
        'model = "opencode-go/minimax-m3"',
        'model_verbosity = "high"',
        'model_catalog_json = "/tmp/opencodex-catalog.json"',
        "",
        "[features]",
        "fast_mode = true",
        "",
      ].join("\n"),
      10100,
    ).content;
    const stripped = stripOpencodexConfig(injected);

    expect(stripped).not.toContain("openai_base_url");
    expect(stripped).not.toContain('model = "opencode-go/minimax-m3"'); // routed id useless without proxy
    expect(stripped).toContain('model_verbosity = "high"');
    expect(stripped).not.toContain("model_catalog_json");
    expect(stripped).toContain("[features]");
  });

  test("upgrade path: legacy table + root re-tag coexisting with Design B form all strip cleanly", () => {
    const legacy = [
      'model_provider = "opencodex"',
      "# Auto-injected by opencodex",
      'openai_base_url = "http://127.0.0.1:10100/v1"',
      'model = "gpt-5.5"',
      "",
      "# Auto-injected by opencodex",
      "[model_providers.opencodex]",
      'name = "OpenCodex Proxy"',
      'base_url = "http://127.0.0.1:10100/v1"',
      "",
    ].join("\n");
    const stripped = stripOpencodexConfig(legacy);

    expect(stripped).not.toContain("opencodex");
    expect(stripped).not.toContain("openai_base_url");
    expect(stripped).toContain('model = "gpt-5.5"');
  });

  test("legacy marker directly before the provider table survives the root strip order (removeOcxSection keeps its anchor)", () => {
    // No Design B form present — stripInjectedOpenaiBaseUrl must not eat the legacy EOF marker
    // in a way that leaves the [model_providers.opencodex] table behind.
    const legacyOnly = [
      'model_provider = "opencodex"',
      'model = "gpt-5.5"',
      "",
      "# Auto-injected by opencodex",
      "[model_providers.opencodex]",
      'name = "OpenCodex Proxy"',
      'base_url = "http://127.0.0.1:10100/v1"',
      'wire_api = "responses"',
      "",
    ].join("\n");
    const stripped = stripOpencodexConfig(legacyOnly);

    expect(stripped).not.toContain("opencodex");
    expect(stripped).not.toContain("[model_providers.opencodex]");
    expect(stripped).toContain('model = "gpt-5.5"');
  });
});

describe("EOL boundary helpers (Windows CRLF configs)", () => {
  test("dominantEol picks LF for LF-only and empty content", () => {
    expect(dominantEol("")).toBe("\n");
    expect(dominantEol("a = 1\nb = 2\n")).toBe("\n");
  });

  test("dominantEol picks CRLF for CRLF-only content", () => {
    expect(dominantEol("a = 1\r\nb = 2\r\n")).toBe("\r\n");
  });

  test("dominantEol follows the majority in mixed content", () => {
    expect(dominantEol("a = 1\r\nb = 2\r\nc = 3\n")).toBe("\r\n");
    expect(dominantEol("a = 1\r\nb = 2\nc = 3\n")).toBe("\n");
  });

  test("applyEol round-trips CRLF -> LF -> CRLF without doubling CRs", () => {
    const crlf = "a = 1\r\n\r\n[t]\r\nk = 2\r\n";
    const lf = applyEol(crlf, "\n");
    expect(lf).toBe("a = 1\n\n[t]\nk = 2\n");
    expect(applyEol(lf, "\r\n")).toBe(crlf);
    // Idempotent on already-normalized input.
    expect(applyEol(crlf, "\r\n")).toBe(crlf);
  });
});
