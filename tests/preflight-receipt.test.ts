import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createPreflightMcpServer,
  DEFAULT_MANIFEST_REL_PATH,
  loadPreflightConfig,
  matchGlobPattern,
  runStitchPreflight,
  verifyReceiptManifest,
} from "../src/preflight";
import { evaluatePrePushCommit } from "../scripts/pre-push";
import {
  resolveCommitSha,
  writeReviewReceipt,
  writeVerificationReceipt,
} from "../scripts/verify-receipt";

const repoRoot = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.error || result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${(result.stderr ?? result.error?.message ?? "").trim()}`,
    );
  }
  return (result.stdout ?? "").trim();
}

function createTempFeatureRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocx-preflight-test-"));
  tempDirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.test"]);

  writeFileSync(join(dir, "README.md"), "# base repo\n", "utf8");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/app.ts"), "export const v = 1;\n", "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "initial main commit"]);

  git(dir, ["checkout", "-q", "-b", "feat/test-preflight"]);
  return dir;
}

describe("dynamic preflight config & auto-detection", () => {
  test("auto-detects verify command from scripts/verify.sh without hardcoded repo paths", () => {
    const repo = createTempFeatureRepo();
    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(
      join(repo, "scripts/verify.sh"),
      "#!/usr/bin/env sh\nexit 0\n",
      "utf8",
    );

    const config = loadPreflightConfig(repo);
    expect(config.configSource).toBe("auto-detected");
    expect(config.baseRef).toBe("main");
    expect(config.manifestPath).toBe(DEFAULT_MANIFEST_REL_PATH);
    expect(config.verifyCommands).toEqual([
      { name: "verify", command: ["sh", "scripts/verify.sh"] },
    ]);
  });

  test("glob matching handles **, *, and ? patterns", () => {
    expect(matchGlobPattern("src/cli/index.ts", "src/**")).toBe(true);
    expect(matchGlobPattern("gui/src/App.tsx", "gui/src/**")).toBe(true);
    expect(matchGlobPattern("README.md", "src/**")).toBe(false);
    expect(matchGlobPattern("docs/a.png", "docs/*.png")).toBe(true);
    expect(matchGlobPattern("docs/sub/a.png", "docs/*.png")).toBe(false);
    expect(matchGlobPattern("a1.ts", "a?.ts")).toBe(true);
  });

  test("loads .stitch/preflight.json when present and rejects malformed config", () => {
    const repo = createTempFeatureRepo();
    mkdirSync(join(repo, ".stitch"), { recursive: true });
    writeFileSync(join(repo, ".stitch/preflight.json"), "{not json", "utf8");
    expect(() => loadPreflightConfig(repo)).toThrow(
      "Malformed preflight config",
    );
  });
});

describe("runStitchPreflight() & deterministic .stitch/verified-manifest.json", () => {
  test("runs verify suite + proof rules, writes deterministic manifest, and passes fast verify-receipt", () => {
    const repo = createTempFeatureRepo();
    mkdirSync(join(repo, ".stitch"), { recursive: true });
    mkdirSync(join(repo, "docs/proof"), { recursive: true });

    writeFileSync(
      join(repo, ".stitch/preflight.json"),
      JSON.stringify(
        {
          baseRef: "main",
          manifestPath: ".stitch/verified-manifest.json",
          verifyCommands: [
            {
              name: "unit-check",
              command: [
                process.execPath,
                "-e",
                "console.log('5 pass, 0 fail')",
              ],
            },
          ],
          proofRules: [
            {
              id: "ui-proof",
              description: "Require proof artifact when src/ changes",
              triggerPatterns: ["src/**"],
              requiredArtifacts: ["docs/proof/screenshot.txt"],
              remediation: "Generate docs/proof/screenshot.txt",
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(join(repo, "src/app.ts"), "export const v = 2;\n", "utf8");
    writeFileSync(
      join(repo, "docs/proof/screenshot.txt"),
      "proof-bytes-v2\n",
      "utf8",
    );
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "feat: update app with proof"]);

    const first = runStitchPreflight({ repoRoot: repo });
    expect(first.isOk).toBe(true);
    expect(first.skipped).toBe(0);
    expect(first.failures).toEqual([]);
    expect(first.proofArtifacts).toHaveLength(1);
    expect(first.proofArtifacts[0]?.path).toBe("docs/proof/screenshot.txt");

    const manifestAbs = join(repo, DEFAULT_MANIFEST_REL_PATH);
    expect(existsSync(manifestAbs)).toBe(true);
    const firstBytes = readFileSync(manifestAbs, "utf8");

    // Second run on identical state must produce byte-for-byte deterministic output.
    const second = runStitchPreflight({ repoRoot: repo });
    expect(second.isOk).toBe(true);
    const secondBytes = readFileSync(manifestAbs, "utf8");
    expect(secondBytes).toBe(firstBytes);

    // Commit manifest and run fast verify-receipt.
    git(repo, ["add", DEFAULT_MANIFEST_REL_PATH]);
    git(repo, ["commit", "-q", "-m", "chore: commit verified manifest"]);

    const verify = verifyReceiptManifest({ repoRoot: repo, baseRef: "main" });
    expect(verify.isValid).toBe(true);
    expect(verify.errors).toEqual([]);
    expect(verify.checkedFiles).toBe(3); // .stitch/preflight.json, docs/proof/screenshot.txt, src/app.ts
    expect(verify.checkedProofArtifacts).toBe(1);
    expect(verify.durationMs).toBeLessThan(3_000);
  });

  test("accepts verbose verification output larger than the child-process default buffer", () => {
    const repo = createTempFeatureRepo();
    mkdirSync(join(repo, ".stitch"), { recursive: true });
    writeFileSync(
      join(repo, ".stitch/preflight.json"),
      JSON.stringify({
        baseRef: "main",
        verifyCommands: [
          {
            name: "verbose-suite",
            command: [
              process.execPath,
              "-e",
              "process.stdout.write('x'.repeat(2 * 1024 * 1024) + '\\n1 pass, 0 fail\\n')",
            ],
          },
        ],
        proofRules: [],
      }),
      "utf8",
    );
    writeFileSync(join(repo, "src/app.ts"), "export const v = 4;\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "feat: verbose verification"]);

    const result = runStitchPreflight({ repoRoot: repo });
    expect(result.isOk).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.checks[0]?.name).toBe("verbose-suite");
  });

  test("fails closed with actionable recovery instructions on verify failure, skipped > 0, or missing proof artifact", () => {
    const repo = createTempFeatureRepo();
    mkdirSync(join(repo, ".stitch"), { recursive: true });
    writeFileSync(join(repo, "src/app.ts"), "export const v = 3;\n", "utf8");

    // 1. Failing verify command + missing proof artifact.
    writeFileSync(
      join(repo, ".stitch/preflight.json"),
      JSON.stringify({
        baseRef: "main",
        verifyCommands: [
          {
            name: "failing-suite",
            command: [
              process.execPath,
              "-e",
              "console.error('boom'); process.exit(1)",
            ],
          },
        ],
        proofRules: [
          {
            id: "missing-artifact",
            description: "Require golden proof file",
            triggerPatterns: ["src/**"],
            requiredArtifacts: ["docs/proof/missing.json"],
            remediation:
              "Run golden generator to create docs/proof/missing.json",
          },
        ],
      }),
      "utf8",
    );

    const failed = runStitchPreflight({ repoRoot: repo });
    expect(failed.isOk).toBe(false);
    expect(failed.failures.length).toBe(2);
    expect(
      failed.recoveryInstructions.some((s) => s.includes("golden generator")),
    ).toBe(true);
    expect(existsSync(join(repo, DEFAULT_MANIFEST_REL_PATH))).toBe(false);

    // 2. Skipped > 0 must fail closed even when exit code is 0.
    writeFileSync(
      join(repo, ".stitch/preflight.json"),
      JSON.stringify({
        baseRef: "main",
        verifyCommands: [
          {
            name: "skipped-suite",
            command: [
              process.execPath,
              "-e",
              "console.log('10 pass, 2 skipped, 0 fail')",
            ],
          },
        ],
        proofRules: [],
      }),
      "utf8",
    );
    const skippedRun = runStitchPreflight({ repoRoot: repo });
    expect(skippedRun.isOk).toBe(false);
    expect(skippedRun.skipped).toBe(2);
    expect(skippedRun.failures[0]?.message).toContain("skipped");
    expect(existsSync(join(repo, DEFAULT_MANIFEST_REL_PATH))).toBe(false);
  });
});

describe("fast verify-receipt fail-closed tamper/missing detection", () => {
  test("fails closed on missing, malformed, hash-tampered, and omitted-file manifests", () => {
    const repo = createTempFeatureRepo();
    mkdirSync(join(repo, ".stitch"), { recursive: true });
    writeFileSync(
      join(repo, ".stitch/preflight.json"),
      JSON.stringify({
        baseRef: "main",
        verifyCommands: [
          { name: "ok", command: [process.execPath, "-e", "process.exit(0)"] },
        ],
        proofRules: [],
      }),
      "utf8",
    );
    writeFileSync(join(repo, "src/app.ts"), "export const v = 10;\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "feat: v10"]);

    // 1. Missing manifest -> fail closed.
    const missing = verifyReceiptManifest({ repoRoot: repo, baseRef: "main" });
    expect(missing.isValid).toBe(false);
    expect(missing.errors[0]).toContain(
      "missing verification receipt manifest",
    );

    // 2. Malformed JSON -> fail closed.
    writeFileSync(join(repo, DEFAULT_MANIFEST_REL_PATH), "{bad json", "utf8");
    const malformed = verifyReceiptManifest({
      repoRoot: repo,
      baseRef: "main",
    });
    expect(malformed.isValid).toBe(false);
    expect(malformed.errors[0]).toContain("malformed JSON");

    // Generate valid manifest and commit it.
    rmSync(join(repo, DEFAULT_MANIFEST_REL_PATH));
    const gen = runStitchPreflight({ repoRoot: repo });
    expect(gen.isOk).toBe(true);
    git(repo, ["add", DEFAULT_MANIFEST_REL_PATH]);
    git(repo, ["commit", "-q", "-m", "chore: add manifest"]);
    expect(
      verifyReceiptManifest({ repoRoot: repo, baseRef: "main" }).isValid,
    ).toBe(true);

    // 3. Tamper file on disk without updating manifest -> SHA-256 mismatch.
    writeFileSync(join(repo, "src/app.ts"), "export const v = 999;\n", "utf8");
    const tampered = verifyReceiptManifest({ repoRoot: repo, baseRef: "main" });
    expect(tampered.isValid).toBe(false);
    expect(tampered.errors.some((e) => e.includes("SHA-256 mismatch"))).toBe(
      true,
    );

    // Restore src/app.ts, then commit an extra file omitted from manifest.
    writeFileSync(join(repo, "src/app.ts"), "export const v = 10;\n", "utf8");
    writeFileSync(
      join(repo, "src/extra.ts"),
      "export const extra = true;\n",
      "utf8",
    );
    git(repo, ["add", "src/extra.ts"]);
    git(repo, ["commit", "-q", "-m", "feat: unrecorded file"]);

    const omitted = verifyReceiptManifest({ repoRoot: repo, baseRef: "main" });
    expect(omitted.isValid).toBe(false);
    expect(
      omitted.errors.some(
        (e) =>
          e.includes("src/extra.ts") &&
          e.includes("omitted from verified manifest"),
      ),
    ).toBe(true);
  });

  test("pre-push hook fails closed when verified manifest is missing or tampered, passes when valid", () => {
    const repo = createTempFeatureRepo();
    mkdirSync(join(repo, ".stitch"), { recursive: true });
    writeFileSync(
      join(repo, ".stitch/preflight.json"),
      JSON.stringify({
        baseRef: "main",
        verifyCommands: [
          { name: "ok", command: [process.execPath, "-e", "process.exit(0)"] },
        ],
        proofRules: [],
      }),
      "utf8",
    );
    writeFileSync(join(repo, "src/app.ts"), "export const v = 20;\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "feat: v20"]);

    writeVerificationReceipt(repo, ["typecheck", "test"]);
    writeReviewReceipt(repo, "reviewer", "reviewed");

    // Missing .stitch/verified-manifest.json with .stitch/preflight.json + PR diff -> fail closed.
    const headBefore = resolveCommitSha(repo, "HEAD");
    const blockedMissing = evaluatePrePushCommit(repo, headBefore);
    expect(blockedMissing.action).toBe("fail");
    expect(
      blockedMissing.reasons.some((r) =>
        r.includes("verified manifest missing"),
      ),
    ).toBe(true);

    // Run preflight, commit manifest, stamp tree-bound receipts -> passes.
    expect(runStitchPreflight({ repoRoot: repo }).isOk).toBe(true);
    git(repo, ["add", DEFAULT_MANIFEST_REL_PATH]);
    git(repo, ["commit", "-q", "-m", "chore: commit manifest"]);
    writeVerificationReceipt(repo, ["typecheck", "test", "verify-receipt"]);
    writeReviewReceipt(repo, "reviewer", "reviewed with manifest");

    const headAfter = resolveCommitSha(repo, "HEAD");
    const allowed = evaluatePrePushCommit(repo, headAfter);
    expect(allowed.action).toBe("pass");
  });
});

describe("opencodex-preflight-mcp MCP server & CLI integration", () => {
  test("exposes run_stitch_preflight and verify_stitch_receipt over MCP transport", async () => {
    const repo = createTempFeatureRepo();
    mkdirSync(join(repo, ".stitch"), { recursive: true });
    writeFileSync(
      join(repo, ".stitch/preflight.json"),
      JSON.stringify({
        baseRef: "main",
        verifyCommands: [
          { name: "ok", command: [process.execPath, "-e", "process.exit(0)"] },
        ],
        proofRules: [],
      }),
      "utf8",
    );
    writeFileSync(join(repo, "src/app.ts"), "export const v = 42;\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "feat: mcp test"]);

    const server = createPreflightMcpServer();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name).sort();
      expect(names).toEqual(["run_stitch_preflight", "verify_stitch_receipt"]);

      const preflightRes = await client.callTool({
        name: "run_stitch_preflight",
        arguments: { repoRoot: repo },
      });
      expect(preflightRes.isError).toBe(false);
      const firstBlock = (
        preflightRes.content as Array<{ type: string; text?: string }>
      )[0];
      const parsedPreflight = JSON.parse(firstBlock?.text ?? "{}") as {
        isOk: boolean;
        manifestPath: string;
      };
      expect(parsedPreflight.isOk).toBe(true);
      expect(parsedPreflight.manifestPath).toBe(DEFAULT_MANIFEST_REL_PATH);

      git(repo, ["add", DEFAULT_MANIFEST_REL_PATH]);
      git(repo, ["commit", "-q", "-m", "chore: add mcp manifest"]);

      const verifyRes = await client.callTool({
        name: "verify_stitch_receipt",
        arguments: { repoRoot: repo, baseRef: "main" },
      });
      expect(verifyRes.isError).toBe(false);
      const verifyBlock = (
        verifyRes.content as Array<{ type: string; text?: string }>
      )[0];
      const parsedVerify = JSON.parse(verifyBlock?.text ?? "{}") as {
        isValid: boolean;
      };
      expect(parsedVerify.isValid).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("CLI subcommands ocx preflight and ocx verify-receipt execute cleanly", () => {
    const cliPath = join(repoRoot, "src/cli/index.ts");
    const preflightHelp = spawnSync(
      process.execPath,
      [cliPath, "preflight", "--help"],
      {
        cwd: repoRoot,
        encoding: "utf8",
      },
    );
    expect(preflightHelp.status).toBe(0);
    expect(preflightHelp.stdout).toContain("Usage: ocx preflight");

    const verifyHelp = spawnSync(
      process.execPath,
      [cliPath, "verify-receipt", "--help"],
      {
        cwd: repoRoot,
        encoding: "utf8",
      },
    );
    expect(verifyHelp.status).toBe(0);
    expect(verifyHelp.stdout).toContain("Usage: ocx verify-receipt");
  });
});
