import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSlugAliasCollisions } from "../src/codex/catalog/aggregation";
import {
  nativeReasoningEfforts,
  UPSTREAM_NATIVE_ENTRIES,
} from "../src/codex/catalog/metadata";
import {
  catalogBackupPathFor,
  legacyCatalogBackupPath,
  readCatalogBackup,
} from "../src/codex/catalog/parsing";
import { fetchProviderModels } from "../src/codex/catalog/provider-fetch";
import { clearModelCache, setCached } from "../src/codex/model-cache";
import type { OcxProviderConfig } from "../src/types";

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
});
