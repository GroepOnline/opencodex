import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSlugAliasCollisions } from "../src/codex/catalog/aggregation";
import {
  clampedDefaultEffort,
  clampEntryToCodexSupportedEfforts,
} from "../src/codex/catalog/effort";
import {
  nativeReasoningEfforts,
  UPSTREAM_NATIVE_ENTRIES,
} from "../src/codex/catalog/metadata";
import {
  catalogBackupPathFor,
  legacyCatalogBackupPath,
  readCatalogBackup,
} from "../src/codex/catalog/parsing";
import {
  fetchProviderModels,
  gatherRoutedModels,
} from "../src/codex/catalog/provider-fetch";
import { clearModelCache, setCached } from "../src/codex/model-cache";
import { handleResponsesCompact } from "../src/server/responses";
import type { OcxConfig, OcxProviderConfig } from "../src/types";
import { withStubbedProviderFetch } from "./helpers/catalog-provider-fetch";

describe("codex catalog PR #514 regressions", () => {
  const prevCodexHome = process.env.CODEX_HOME;
  const prevConfigDir = process.env.OCX_CONFIG_DIR;
  const tempDirs: string[] = [];

  afterEach(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevConfigDir === undefined) delete process.env.OCX_CONFIG_DIR;
    else process.env.OCX_CONFIG_DIR = prevConfigDir;
    clearModelCache();
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  test("UPSTREAM_NATIVE_ENTRIES retains supported non-gpt-5.6 native slugs from the snapshot", () => {
    for (const slug of ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini"]) {
      expect(UPSTREAM_NATIVE_ENTRIES.has(slug)).toBe(true);
    }
  });

  test("nativeReasoningEfforts appends max and ultra for gpt-5.6 slugs even when upstream levels are absent", () => {
    const fallback56 = nativeReasoningEfforts("gpt-5.6-unlisted-preview");
    expect(fallback56).toContain("max");
    expect(fallback56).toContain("ultra");

    const fallbackOlder = nativeReasoningEfforts("gpt-5.3-codex-spark");
    expect(fallbackOlder).not.toContain("max");
    expect(fallbackOlder).not.toContain("ultra");
  });

  test("Cursor fresh-cache path applies contextCap consistently with generic providers", async () => {
    const providerName = "cursor-cap-regression";
    const prov: OcxProviderConfig = {
      adapter: "cursor",
      baseUrl: "https://api2.cursor.sh",
      apiKey: "test-cursor-key",
      models: ["claude-sonnet-4.6"],
    };
    setCached(providerName, [
      {
        id: "claude-sonnet-4.6",
        provider: providerName,
        contextWindow: 1_000_000,
      },
    ]);

    const models = await fetchProviderModels(
      providerName,
      prov,
      60_000,
      350_000,
    );
    expect(models).toHaveLength(1);
    expect(models[0]?.contextWindow).toBe(350_000);
  });

  test("readCatalogBackup does not leak global legacy backup into custom CODEX_HOME", () => {
    const cfgDir = mkdtempSync(join(tmpdir(), "ocx-cfg-"));
    const customHome = mkdtempSync(join(tmpdir(), "ocx-codex-home-"));
    tempDirs.push(cfgDir, customHome);

    process.env.OCX_CONFIG_DIR = cfgDir;
    process.env.CODEX_HOME = customHome;

    writeFileSync(
      legacyCatalogBackupPath(),
      JSON.stringify({ models: [{ slug: "legacy-only", priority: 1 }] }),
      "utf8",
    );

    const customCatalogPath = join(customHome, "opencodex-catalog.json");
    expect(readCatalogBackup(customCatalogPath)).toBeNull();

    writeFileSync(
      catalogBackupPathFor(customCatalogPath),
      JSON.stringify({ models: [{ slug: "custom-home-only", priority: 2 }] }),
      "utf8",
    );
    const scoped = readCatalogBackup(customCatalogPath);
    expect(scoped?.models?.map((m) => m.slug)).toEqual(["custom-home-only"]);
  });

  test("resolveSlugAliasCollisions warning accurately reports kept and skipped ids when both contain slashes", () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const skipped = resolveSlugAliasCollisions([
        { id: "org/model-a", provider: "p1", alias: "p1/shared" },
        { id: "other/model-b", provider: "p1", alias: "p1/shared" },
      ]);
      expect(skipped.size).toBe(1);
    } finally {
      console.warn = origWarn;
    }

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('keeping "org/model-a"');
    expect(warnings[0]).toContain('skipping "other/model-b"');
    expect(warnings[0]).not.toContain("plain-hyphen");
  });

  test("clampedDefaultEffort returns undefined when no levels survive and clampEntry omits unsupported default", () => {
    expect(clampedDefaultEffort("ultra", [])).toBeUndefined();

    const entry: Record<string, unknown> = {
      slug: "demo/model",
      supported_reasoning_levels: [],
      default_reasoning_level: "ultra",
    };
    clampEntryToCodexSupportedEfforts(entry, new Set(["high"]));
    expect(entry.default_reasoning_level).toBeUndefined();
  });

  test("fetchProviderModels picks the newest dated variant deterministically for a configured alias", async () => {
    const providerName = "dated-order-regression";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "claude-haiku-4-5-20250101", context_window: 100_000 },
            { id: "claude-haiku-4-5-20251001", context_window: 200_000 },
            { id: "claude-haiku-4-5-20250615", context_window: 150_000 },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    try {
      const models = await gatherRoutedModels(
        withStubbedProviderFetch({
          port: 0,
          defaultProvider: providerName,
          providers: {
            [providerName]: {
              adapter: "openai-chat",
              baseUrl: "https://example.invalid",
              authMode: "key",
              apiKey: "test-key",
              models: ["claude-haiku-4-5"],
            },
          },
        }),
      );
      const alias = models.find((m) => m.id === "claude-haiku-4-5");
      expect(alias).toBeDefined();
      expect(alias?.contextWindow).toBe(200_000);
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache(providerName);
    }
  });

  test("handleResponsesCompact preserves an unrelated 405 without synthetic fallback", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return Response.json(
        { error: { message: "account quota policy rejected request" } },
        { status: 405 },
      );
    }) as unknown as typeof fetch;
    try {
      const config = {
        defaultProvider: "openai-apikey",
        providers: {
          "openai-apikey": {
            adapter: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            authMode: "key",
            apiKey: "sk-provider-key",
            models: ["gpt-5.6-sol"],
          },
        },
      } as unknown as OcxConfig;
      const req = new Request("http://localhost/v1/responses/compact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai-apikey/gpt-5.6-sol",
          input: [
            {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "earlier turn" }],
            },
          ],
        }),
      });
      const res = await handleResponsesCompact(req, config, {
        model: "",
        provider: "",
      });
      expect(res.status).toBe(405);
      expect(await res.json()).toMatchObject({
        error: { message: "account quota policy rejected request" },
      });
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("handleResponsesCompact falls back to synthetic compaction on 405 Method Not Allowed", async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      calls.push(url);
      if (url.endsWith("/responses/compact")) {
        return new Response("405 Method Not Allowed", { status: 405 });
      }
      return Response.json({
        id: "resp_1",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [
              { type: "output_text", text: "method-not-allowed fallback" },
            ],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      });
    }) as typeof fetch;
    try {
      const config = {
        defaultProvider: "openai-apikey",
        providers: {
          "openai-apikey": {
            adapter: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            authMode: "key",
            apiKey: "sk-provider-key",
            models: ["gpt-5.6-sol"],
          },
        },
      } as unknown as OcxConfig;
      const req = new Request("http://localhost/v1/responses/compact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai-apikey/gpt-5.6-sol",
          input: [
            {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "earlier turn" }],
            },
          ],
        }),
      });
      const res = await handleResponsesCompact(req, config, {
        model: "",
        provider: "",
      });
      expect(res.status).toBe(200);
      expect(calls).toEqual([
        "https://api.openai.com/v1/responses/compact",
        "https://api.openai.com/v1/responses",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("handleResponsesCompact returns generic 404 message on routeModel failure without leaking internal error", async () => {
    const stderrChunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
      );
      return true;
    }) as typeof process.stderr.write;
    try {
      const config = {
        defaultProvider: "openai-apikey",
        providers: {},
      } as unknown as OcxConfig;
      const req = new Request("http://localhost/v1/responses/compact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "nonexistent-provider/secret-internal-model",
          input: [],
        }),
      });
      const res = await handleResponsesCompact(req, config, {
        model: "",
        provider: "",
      });
      expect(res.status).toBe(404);
      const body = (await res.json()) as {
        error?: { type?: string; message?: string };
      };
      expect(body.error?.type).toBe("invalid_request_error");
      expect(body.error?.message).toBe("Requested model is not available");
      expect(stderrChunks.join("")).toContain(
        "responses/compact model routing failed:",
      );
    } finally {
      process.stderr.write = origWrite;
    }
  });

  test("handleResponsesCompact returns generic 502 message on synthetic compaction error without leaking upstream json.error", async () => {
    const originalFetch = globalThis.fetch;
    const stderrChunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
      );
      return true;
    }) as typeof process.stderr.write;
    globalThis.fetch = (async () => {
      return Response.json({
        id: "resp_err",
        status: "failed",
        error: { message: "internal upstream stack trace token=sk-secret123" },
        output: [],
      });
    }) as unknown as typeof fetch;
    try {
      const config = {
        defaultProvider: "gw",
        providers: {
          gw: {
            adapter: "openai-responses",
            baseUrl: "https://gateway.example/v1",
            authMode: "key",
            apiKey: "test-key",
          },
        },
      } as unknown as OcxConfig;
      const req = new Request("http://localhost/v1/responses/compact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gw/some-model",
          input: [
            {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "earlier turn" }],
            },
          ],
        }),
      });
      const res = await handleResponsesCompact(req, config, {
        model: "",
        provider: "",
      });
      expect(res.status).toBe(502);
      const body = (await res.json()) as {
        error?: { type?: string; message?: string };
      };
      expect(body.error?.type).toBe("server_error");
      expect(body.error?.message).toBe("Upstream compaction request failed");
      expect(JSON.stringify(body)).not.toContain("internal upstream stack");
      expect(stderrChunks.join("")).toContain(
        "synthetic compaction turn failed:",
      );
      expect(stderrChunks.join("")).not.toContain("sk-secret123");
    } finally {
      process.stderr.write = origWrite;
      globalThis.fetch = originalFetch;
    }
  });
});
