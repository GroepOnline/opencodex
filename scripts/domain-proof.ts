/**
 * OpenCodex domain-proof verifier (Bun TypeScript, zero Python).
 *
 * Enforces strict API-surface/contract verification and self-tests of generated
 * outputs for shared interfaces, package exports, CLI entrypoints, and
 * generated model metadata.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface DomainProofResult {
  isOk: boolean;
  checks: string[];
  errors: string[];
}

const REQUIRED_RUNTIME_EXPORTS = [
  "startServer",
  "parseRequest",
  "bridgeToResponsesSSE",
  "buildResponseJSON",
  "formatErrorResponse",
  "createAnthropicAdapter",
  "createAzureAdapter",
  "createCursorAdapter",
  "createGoogleAdapter",
  "createOpenAIChatAdapter",
  "createResponsesPassthroughAdapter",
  "loadConfig",
  "saveConfig",
] as const;

const REQUIRED_TYPE_EXPORTS = [
  "ProviderAdapter",
  "OcxConfig",
  "OcxContext",
  "OcxMessage",
  "OcxParsedRequest",
  "OcxProviderConfig",
  "OcxRequestOptions",
  "OcxTool",
  "AdapterEvent",
] as const;

interface PackageJsonContract {
  name?: string;
  version?: string;
  main?: string;
  exports?: {
    "."?: {
      bun?: string;
      default?: string;
    };
    "./package.json"?: string;
  };
  bin?: Record<string, string>;
}

async function verifyPackageAndApiSurface(
  repoRoot: string,
  checks: string[],
  errors: string[],
): Promise<PackageJsonContract | null> {
  const pkgPath = join(repoRoot, "package.json");
  if (!existsSync(pkgPath)) {
    errors.push("package.json not found");
    return null;
  }

  let pkg: PackageJsonContract;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as PackageJsonContract;
  } catch (error) {
    errors.push(
      `package.json parse failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }

  const requiredFiles: Array<[string, string | undefined]> = [
    ["package.json main", pkg.main],
    ["package.json exports['.'].bun", pkg.exports?.["."]?.bun],
    ["package.json exports['.'].default", pkg.exports?.["."]?.default],
    ["package.json bin.ocx", pkg.bin?.ocx],
    ["package.json bin.opencodex", pkg.bin?.opencodex],
  ];
  for (const [label, relPath] of requiredFiles) {
    if (!relPath || !existsSync(resolve(repoRoot, relPath))) {
      errors.push(`${label} missing or unresolved: ${String(relPath)}`);
    }
  }

  const indexSourcePath = join(repoRoot, "src/index.ts");
  if (!existsSync(indexSourcePath)) {
    errors.push("src/index.ts missing");
    return pkg;
  }

  const indexSource = readFileSync(indexSourcePath, "utf8");
  for (const typeName of REQUIRED_TYPE_EXPORTS) {
    const typePattern = new RegExp(`\\b${typeName}\\b`);
    if (!typePattern.test(indexSource)) {
      errors.push(
        `src/index.ts missing shared interface/type export: ${typeName}`,
      );
    }
  }

  try {
    const apiModule = (await import(
      pathToFileURL(indexSourcePath).href
    )) as Record<string, unknown>;
    for (const exportName of REQUIRED_RUNTIME_EXPORTS) {
      if (typeof apiModule[exportName] !== "function") {
        errors.push(
          `src/index.ts runtime export '${exportName}' must be a function`,
        );
      }
    }
  } catch (error) {
    errors.push(
      `failed to import src/index.ts: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const pkgMainPath = join(repoRoot, "bin/package-main.mjs");
  if (existsSync(pkgMainPath)) {
    try {
      const pkgMain = (await import(pathToFileURL(pkgMainPath).href)) as {
        packageName?: unknown;
        cliCommand?: unknown;
        loadBunApi?: () => Promise<Record<string, unknown>>;
      };
      if (pkgMain.packageName !== pkg.name) {
        errors.push(
          `bin/package-main.mjs packageName mismatch: expected ${String(pkg.name)}, got ${String(pkgMain.packageName)}`,
        );
      }
      if (pkgMain.cliCommand !== "ocx") {
        errors.push(
          `bin/package-main.mjs cliCommand mismatch: expected 'ocx', got ${String(pkgMain.cliCommand)}`,
        );
      }
      if (typeof pkgMain.loadBunApi !== "function") {
        errors.push("bin/package-main.mjs missing loadBunApi() function");
      } else {
        const loadedApi = await pkgMain.loadBunApi();
        for (const exportName of REQUIRED_RUNTIME_EXPORTS) {
          if (typeof loadedApi[exportName] !== "function") {
            errors.push(
              `loadBunApi() missing required runtime export '${exportName}'`,
            );
          }
        }
      }
    } catch (error) {
      errors.push(
        `bin/package-main.mjs self-test failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  checks.push("api-surface-contract");
  return pkg;
}

function verifyCliContract(
  repoRoot: string,
  pkg: PackageJsonContract | null,
  checks: string[],
  errors: string[],
): void {
  const cliEntry = join(repoRoot, "src/cli/index.ts");
  if (!existsSync(cliEntry)) {
    errors.push("src/cli/index.ts missing");
    return;
  }

  const versionRun = spawnSync(process.execPath, [cliEntry, "--version"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (versionRun.error || versionRun.status !== 0) {
    errors.push(
      `CLI --version failed: ${versionRun.error?.message ?? (versionRun.stderr || `exit ${versionRun.status}`)}`,
    );
  } else {
    const versionOut = (versionRun.stdout ?? "").trim();
    const expectedPrefix = pkg?.version
      ? `opencodex ${pkg.version}`
      : "opencodex ";
    if (!versionOut.startsWith(expectedPrefix)) {
      errors.push(
        `CLI --version contract mismatch: expected prefix '${expectedPrefix}', got '${versionOut}'`,
      );
    }
    if ((versionRun.stderr ?? "").trim().length > 0) {
      errors.push(
        `CLI --version emitted unexpected stderr: ${(versionRun.stderr ?? "").trim()}`,
      );
    }
  }

  const helpRun = spawnSync(process.execPath, [cliEntry, "help", "start"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (helpRun.error || helpRun.status !== 0) {
    errors.push(
      `CLI help start failed: ${helpRun.error?.message ?? (helpRun.stderr || `exit ${helpRun.status}`)}`,
    );
  } else {
    const helpOut = helpRun.stdout ?? "";
    if (!helpOut.includes("Usage: ocx start")) {
      errors.push("CLI 'help start' output missing 'Usage: ocx start'");
    }
  }

  const binPath = join(repoRoot, "bin/ocx.mjs");
  if (existsSync(binPath)) {
    const updateHelp = spawnSync(
      process.execPath,
      [binPath, "update", "--help"],
      {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    if (updateHelp.error || updateHelp.status !== 0) {
      errors.push(
        `bin/ocx.mjs update --help failed: ${updateHelp.error?.message ?? (updateHelp.stderr || `exit ${updateHelp.status}`)}`,
      );
    } else if (!(updateHelp.stdout ?? "").includes("Usage: ocx update")) {
      errors.push(
        "bin/ocx.mjs update --help output missing 'Usage: ocx update'",
      );
    }
  }

  checks.push("cli-contract-self-test");
}

async function verifyGeneratedMetadataSelfTest(
  repoRoot: string,
  checks: string[],
  errors: string[],
): Promise<void> {
  const generatedPath = join(
    repoRoot,
    "src/generated/jawcode-model-metadata.ts",
  );
  const derivePath = join(repoRoot, "src/providers/derive.ts");
  if (!existsSync(generatedPath)) {
    errors.push("src/generated/jawcode-model-metadata.ts missing");
    return;
  }

  const generatedSource = readFileSync(generatedPath, "utf8");
  if (
    !generatedSource.includes(
      "Generated by scripts/generate-jawcode-metadata.ts",
    )
  ) {
    errors.push(
      "src/generated/jawcode-model-metadata.ts missing generator header banner",
    );
  }

  try {
    const generated = (await import(pathToFileURL(generatedPath).href)) as {
      resolveJawcodeProvider?: (provider: string) => string | undefined;
      listJawcodeModelMetadata?: (provider: string) => Array<{
        provider: string;
        id: string;
        contextWindow?: number;
        cost?: {
          input: number;
          output: number;
          cacheRead: number;
          cacheWrite: number;
        };
      }>;
      getJawcodeModelMetadata?: (
        provider: string,
        modelId: string,
      ) => { provider: string; id: string } | undefined;
      getJawcodeModelMetadataCaseInsensitive?: (
        provider: string,
        modelId: string,
      ) => { provider: string; id: string } | undefined;
      findJawcodeCostByModelId?: (
        modelId: string,
      ) =>
        | { provider: string; cost: { input: number; output: number } }
        | undefined;
    };

    if (
      typeof generated.resolveJawcodeProvider !== "function" ||
      typeof generated.listJawcodeModelMetadata !== "function" ||
      typeof generated.getJawcodeModelMetadata !== "function" ||
      typeof generated.getJawcodeModelMetadataCaseInsensitive !== "function" ||
      typeof generated.findJawcodeCostByModelId !== "function"
    ) {
      errors.push(
        "src/generated/jawcode-model-metadata.ts missing required exported lookup functions",
      );
      return;
    }

    // Verify generated PROVIDER_ALIASES matches live provider registry derivation.
    if (existsSync(derivePath)) {
      const derive = (await import(pathToFileURL(derivePath).href)) as {
        deriveJawcodeAliases?: () => Record<string, string>;
      };
      if (typeof derive.deriveJawcodeAliases === "function") {
        const expectedAliases = derive.deriveJawcodeAliases();
        for (const [alias, target] of Object.entries(expectedAliases)) {
          const actual = generated.resolveJawcodeProvider(alias);
          if (actual !== target) {
            errors.push(
              `generated jawcode alias drift for '${alias}': expected '${target}', got '${String(actual)}' (re-run bun run generate:jawcode-metadata)`,
            );
          }
        }
      }
    }

    // Self-test generated rows for structural integrity, lookup parity, and exclusions.
    const anthropicModels = generated.listJawcodeModelMetadata("anthropic");
    if (anthropicModels.length === 0) {
      errors.push(
        "generated jawcode metadata returned 0 models for 'anthropic'",
      );
    } else {
      const sample = anthropicModels[0]!;
      const exact = generated.getJawcodeModelMetadata("anthropic", sample.id);
      const ci = generated.getJawcodeModelMetadataCaseInsensitive(
        "anthropic",
        sample.id.toUpperCase(),
      );
      if (!exact || exact.id !== sample.id) {
        errors.push(
          `generated jawcode exact lookup failed for anthropic/${sample.id}`,
        );
      }
      if (!ci || ci.id !== sample.id) {
        errors.push(
          `generated jawcode case-insensitive lookup failed for anthropic/${sample.id}`,
        );
      }
      const pricedModel = anthropicModels.find(
        (m) => m.cost && (m.cost.input > 0 || m.cost.output > 0),
      );
      if (!pricedModel) {
        errors.push(
          "generated jawcode metadata has no priced models for 'anthropic'",
        );
      } else {
        const costMatch = generated.findJawcodeCostByModelId(pricedModel.id);
        if (!costMatch) {
          errors.push(
            `generated jawcode cost lookup failed for priced model '${pricedModel.id}'`,
          );
        }
      }
    }

    if (generated.getJawcodeModelMetadata("opencode-go", "hy3-preview")) {
      errors.push(
        "excluded model 'opencode-go/hy3-preview' resurrected in generated jawcode metadata",
      );
    }
  } catch (error) {
    errors.push(
      `generated jawcode metadata self-test failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  checks.push("generated-output-self-test");
}

function verifyStitchProtocolPrompt(
  repoRoot: string,
  checks: string[],
  errors: string[],
): void {
  const promptPath = join(repoRoot, ".stitch/system-prompt.md");
  if (!existsSync(promptPath)) {
    errors.push(".stitch/system-prompt.md missing");
    return;
  }
  const content = readFileSync(promptPath, "utf8");
  const requiredFragments = [
    "git diff --name-only $(git merge-base origin/main HEAD)...HEAD",
    "git status --porcelain",
    "verify:gate",
    "--no-verify",
    "headRefOid",
    ".github/workflows/**",
  ];
  for (const fragment of requiredFragments) {
    if (!content.includes(fragment)) {
      errors.push(
        `.stitch/system-prompt.md missing required directive: ${fragment}`,
      );
    }
  }
  checks.push("stitch-protocol-prompt");
}

export async function runDomainProof(
  repoRoot: string,
): Promise<DomainProofResult> {
  const checks: string[] = [];
  const errors: string[] = [];

  const pkg = await verifyPackageAndApiSurface(repoRoot, checks, errors);
  verifyCliContract(repoRoot, pkg, checks, errors);
  await verifyGeneratedMetadataSelfTest(repoRoot, checks, errors);
  verifyStitchProtocolPrompt(repoRoot, checks, errors);

  return {
    isOk: errors.length === 0,
    checks,
    errors,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const repoIdx = args.indexOf("--repo");
  const repoRoot = resolve(
    repoIdx !== -1 && args[repoIdx + 1]
      ? args[repoIdx + 1]!
      : resolve(import.meta.dirname, ".."),
  );

  runDomainProof(repoRoot)
    .then((result) => {
      if (!result.isOk) {
        console.error("domain-proof: FAILED (fail-closed):");
        for (const err of result.errors) {
          console.error(`  - ${err}`);
        }
        process.exit(1);
      }
      console.log(`domain-proof: PASS (${result.checks.join(", ")})`);
      process.exit(0);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`domain-proof: ${message}`);
      process.exit(1);
    });
}
