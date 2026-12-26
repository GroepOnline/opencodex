import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildBaseCandidates,
  chunkFiles,
  filterExistingFiles,
  getChangedFiles,
  parseFileList,
  parseNullSeparatedFileList,
  resolveBaseRef,
} from "../scripts/check-changed-format";
import {
  evaluateCoverageThreshold,
  parseLcovSummary,
  readCoverageRatchet,
} from "../scripts/coverage-threshold";
import { filterRootLintFiles } from "../scripts/pre-commit";

const repoRoot = resolve(import.meta.dirname, "..");

function readJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(join(repoRoot, relativePath), "utf8")) as T;
}

function readText(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), "utf8");
}

function majorVersion(spec: string | undefined): string {
  const match = String(spec ?? "").match(/(\d+)/);
  return match ? match[1]! : "";
}

describe("root quality gates contract", () => {
  test("root package.json aligns ESLint 10 toolchain majors with gui/package.json", () => {
    const rootPkg = readJson<{
      devDependencies: Record<string, string>;
      scripts: Record<string, string>;
    }>("package.json");
    const guiPkg = readJson<{
      devDependencies: Record<string, string>;
      scripts: Record<string, string>;
    }>("gui/package.json");

    for (const dep of [
      "eslint",
      "@eslint/js",
      "typescript-eslint",
      "globals",
    ]) {
      expect(rootPkg.devDependencies[dep]).toBeDefined();
      expect(majorVersion(rootPkg.devDependencies[dep])).toBe(
        majorVersion(guiPkg.devDependencies[dep]),
      );
    }

    expect(rootPkg.scripts["lint:root"]).toBe("eslint .");
    expect(rootPkg.scripts["lint:gui"]).toBe("cd gui && bun run lint");
    expect(rootPkg.scripts.lint).toBe("bun run lint:root && bun run lint:gui");
    expect(rootPkg.scripts.typecheck).toBe(
      "bun x tsc --noEmit && bun x tsc -p tsconfig.check.json --noEmit",
    );
    expect(rootPkg.scripts.prepush).toContain("bun run typecheck");
    expect(rootPkg.scripts.prepush).toContain("bun run lint:root");
    expect(rootPkg.scripts.prepush).toContain("bun run format:check");
    expect(rootPkg.scripts.prepush).toContain("bun run lint:gui");
    expect(guiPkg.scripts["test:coverage"]).toContain("--coverage");
  });

  test("tsconfig.json preserves package emit settings while tsconfig.check.json covers root dirs strictly", () => {
    const emitConfig = readJson<{
      compilerOptions: Record<string, unknown>;
      include: string[];
    }>("tsconfig.json");
    expect(emitConfig.compilerOptions.strict).toBe(true);
    expect(emitConfig.compilerOptions.rootDir).toBe("src");
    expect(emitConfig.compilerOptions.declaration).toBe(true);
    expect(emitConfig.include).toEqual(["src"]);

    const checkConfig = readJson<{
      compilerOptions: Record<string, unknown>;
      include: string[];
    }>("tsconfig.check.json");
    expect(checkConfig.compilerOptions.noEmit).toBe(true);
    expect(checkConfig.compilerOptions.strict).toBe(true);
    expect(checkConfig.compilerOptions.allowJs).toBe(true);
    expect(checkConfig.compilerOptions.checkJs).toBe(true);
    expect(checkConfig.include).toEqual(["src", "scripts", "tests", "bin"]);
  });

  test("gui tsconfigs declare explicit strict: true and gui eslint restores linted files", () => {
    const appTsconfig = readText("gui/tsconfig.app.json");
    const nodeTsconfig = readText("gui/tsconfig.node.json");
    expect(appTsconfig).toContain('"strict": true');
    expect(nodeTsconfig).toContain('"strict": true');

    const guiEslint = readText("gui/eslint.config.js");
    for (const removedIgnore of [
      "**/*.test.ts",
      "**/*.test.tsx",
      "src/api.ts",
      "src/format*.ts",
      "src/icons.tsx",
      "src/provider-icons.ts",
    ]) {
      expect(guiEslint).not.toContain(removedIgnore);
    }
  });

  test("bunfig.toml and gui/bunfig.toml declare coverageRatchet and threshold evaluation fails below floor", () => {
    const rootRatchet = readCoverageRatchet(join(repoRoot, "bunfig.toml"), {});
    const guiRatchet = readCoverageRatchet(
      join(repoRoot, "gui/bunfig.toml"),
      {},
    );
    expect(rootRatchet.lines).toBeGreaterThan(0);
    expect(rootRatchet.functions).toBeGreaterThan(0);
    expect(guiRatchet.lines).toBeGreaterThan(0);
    expect(guiRatchet.functions).toBeGreaterThan(0);

    const sampleLcov = [
      "SF:src/example.ts",
      "FNF:10",
      "FNH:8",
      "LF:100",
      "LH:86",
      "end_of_record",
    ].join("\n");
    const summary = parseLcovSummary(sampleLcov);
    expect(summary.linePct).toBeCloseTo(86, 2);
    expect(summary.functionPct).toBeCloseTo(80, 2);

    expect(
      evaluateCoverageThreshold(summary, { lines: 85, functions: 80 }).isOk,
    ).toBe(true);
    const failed = evaluateCoverageThreshold(summary, {
      lines: 90,
      functions: 85,
    });
    expect(failed.isOk).toBe(false);
    expect(failed.errors.length).toBe(2);

    // Regression: exact boundary where IEEE-754 `(29 / 100) * 100 === 28.999999999999996 < 29`.
    const boundaryLcov = [
      "SF:src/boundary.ts",
      "FNF:100",
      "FNH:29",
      "LF:100",
      "LH:29",
      "end_of_record",
    ].join("\n");
    const boundarySummary = parseLcovSummary(boundaryLcov);
    expect(boundarySummary.linePct).toBeLessThan(29);
    expect(
      evaluateCoverageThreshold(boundarySummary, { lines: 29, functions: 29 })
        .isOk,
    ).toBe(true);
    expect(
      evaluateCoverageThreshold(
        parseLcovSummary(
          "SF:src/a.ts\nFNF:100\nFNH:29\nLF:100\nLH:28\nend_of_record",
        ),
        { lines: 29, functions: 29 },
      ).isOk,
    ).toBe(false);
    expect(
      evaluateCoverageThreshold(
        parseLcovSummary(
          "SF:src/b.ts\nFNF:1000\nFNH:855\nLF:1000\nLH:855\nend_of_record",
        ),
        { lines: 85.5, functions: 85.5 },
      ).isOk,
    ).toBe(true);
  });

  test("root eslint config and pre-commit filter include .mts and .cts extensions", () => {
    const rootEslint = readText("eslint.config.mjs");
    expect(rootEslint).toContain("src/**/*.{ts,tsx,mts,cts,js,mjs}");
    expect(rootEslint).toContain("bin/**/*.{ts,tsx,mts,cts,js,mjs}");
    expect(rootEslint).toContain("scripts/**/*.{ts,tsx,mts,cts,js,mjs}");
    expect(rootEslint).toContain("tests/**/*.{ts,tsx,mts,cts,js,mjs}");

    expect(
      filterRootLintFiles([
        "src/index.ts",
        "src/module.mts",
        "src/compat.cts",
        "scripts/pre-commit.ts",
        "scripts/helper.cts",
        "tests/root-quality-gates.test.ts",
        "tests/unit.mts",
        "bin/ocx.mjs",
        "gui/src/App.tsx",
        "docs-site/src/index.ts",
        "dist/index.js",
        "README.md",
        "package.json",
      ]),
    ).toEqual([
      "src/index.ts",
      "src/module.mts",
      "src/compat.cts",
      "scripts/pre-commit.ts",
      "scripts/helper.cts",
      "tests/root-quality-gates.test.ts",
      "tests/unit.mts",
      "bin/ocx.mjs",
    ]);

    const verifyGate = readText("scripts/verify-gate.sh");
    const verifyGateLines = verifyGate
      .split(/\r?\n/)
      .map((line) => line.trim());
    expect(verifyGateLines).toContain('run_step "root-lint" bun run lint:root');
    expect(verifyGateLines).toContain(
      'run_step "format-check" check_changed_format',
    );
    expect(verifyGate).toMatch(
      /^check_changed_format\(\)\s*\{\r?\n\s*bun run format:check\r?\n\}/m,
    );
    const rootPkg = readJson<{ scripts: Record<string, string> }>(
      "package.json",
    );
    expect(rootPkg.scripts["format:check"]).toBe(
      "bun scripts/check-changed-format.ts",
    );
  });

  test("changed-file Prettier helper resolves base candidates strictly, preserves edge spaces, and fails closed", () => {
    expect(buildBaseCandidates(undefined)).toEqual(["origin/main", "main"]);
    expect(
      buildBaseCandidates("0000000000000000000000000000000000000000"),
    ).toEqual(["origin/main", "main"]);
    // An explicit non-zero base must not silently fall back to origin/main or main.
    expect(buildBaseCandidates("abc1234")).toEqual(["abc1234"]);
    expect(parseFileList("a.ts\r\n\n  b.ts  \n   \n")).toEqual([
      "a.ts",
      "  b.ts  ",
    ]);
    expect(parseNullSeparatedFileList("a.ts\0 spaced.ts \0")).toEqual([
      "a.ts",
      " spaced.ts ",
    ]);
    expect(chunkFiles(["a", "b", "c"], 2)).toEqual([["a", "b"], ["c"]]);

    const tempDir = mkdtempSync(join(tmpdir(), "ocx-format-check-"));
    try {
      const formatted = join(tempDir, "formatted.ts");
      const unformatted = join(tempDir, "unformatted.ts");
      const spacedUnformatted = join(tempDir, " spaced.ts");
      const dashFile = join(tempDir, "--help");
      writeFileSync(formatted, "export const value = 1;\n", "utf8");
      writeFileSync(unformatted, "export const value=1\n", "utf8");
      writeFileSync(spacedUnformatted, "export const spaced=1\n", "utf8");
      writeFileSync(dashFile, "export const dash=1\n", "utf8");

      expect(
        filterExistingFiles(tempDir, [
          "formatted.ts",
          "deleted.ts",
          " spaced.ts",
        ]),
      ).toEqual(["formatted.ts", " spaced.ts"]);

      // Non-ENOENT stat errors must fail closed instead of silently dropping files.
      expect(() =>
        filterExistingFiles(tempDir, ["formatted.ts"], () => {
          const err = new Error("permission denied") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        }),
      ).toThrow("failed to stat changed file formatted.ts");

      // Isolated empty git repo has no origin/main or main regardless of enclosing directories.
      const emptyRepoDir = join(tempDir, "empty-repo");
      mkdirSync(emptyRepoDir);
      const initEmpty = Bun.spawnSync(["git", "init", "-q"], {
        cwd: emptyRepoDir,
      });
      expect(initEmpty.exitCode).toBe(0);
      expect(resolveBaseRef(emptyRepoDir, undefined)).toBeNull();

      // A git spawn failure must surface the spawn error rather than returning null.
      expect(() =>
        resolveBaseRef(emptyRepoDir, undefined, (() => ({
          error: new Error("spawn git ENOENT"),
          status: null,
        })) as unknown as typeof import("node:child_process").spawnSync),
      ).toThrow("failed to run git rev-parse: spawn git ENOENT");

      // getChangedFiles must include committed, staged, and unstaged edits relative to base.
      const gitRepoDir = join(tempDir, "git-repo");
      mkdirSync(gitRepoDir);
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      const runGit = (args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], {
          cwd: gitRepoDir,
          env: gitEnv,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(res.exitCode).toBe(0);
      };
      runGit(["init", "-q", "-b", "main"]);
      writeFileSync(
        join(gitRepoDir, "base.ts"),
        "export const a = 1;\n",
        "utf8",
      );
      runGit(["add", "base.ts"]);
      runGit(["commit", "-q", "-m", "base"]);
      runGit(["checkout", "-q", "-b", "feature"]);
      writeFileSync(
        join(gitRepoDir, "committed.ts"),
        "export const b = 2;\n",
        "utf8",
      );
      runGit(["add", "committed.ts"]);
      runGit(["commit", "-q", "-m", "committed"]);
      writeFileSync(
        join(gitRepoDir, "staged.ts"),
        "export const c = 3;\n",
        "utf8",
      );
      runGit(["add", "staged.ts"]);
      writeFileSync(
        join(gitRepoDir, "base.ts"),
        "export const a = 2;\n",
        "utf8",
      );
      writeFileSync(
        join(gitRepoDir, "untracked.ts"),
        "export const d = 4;\n",
        "utf8",
      );
      expect(getChangedFiles(gitRepoDir, "main").sort()).toEqual([
        "base.ts",
        "committed.ts",
        "staged.ts",
        "untracked.ts",
      ]);

      const scriptPath = join(repoRoot, "scripts/check-changed-format.ts");
      const passRun = Bun.spawnSync([process.execPath, scriptPath], {
        cwd: repoRoot,
        env: { ...process.env, OCX_FORMAT_FILES: formatted },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(passRun.exitCode).toBe(0);

      const failRun = Bun.spawnSync([process.execPath, scriptPath], {
        cwd: repoRoot,
        env: { ...process.env, OCX_FORMAT_FILES: unformatted },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(failRun.exitCode).not.toBe(0);
      expect(failRun.stderr.toString()).toContain("prettier --write");

      // Filenames with leading/trailing spaces must be preserved and checked.
      const spacedFailRun = Bun.spawnSync([process.execPath, scriptPath], {
        cwd: repoRoot,
        env: { ...process.env, OCX_FORMAT_FILES: spacedUnformatted },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(spacedFailRun.exitCode).not.toBe(0);
      expect(spacedFailRun.stderr.toString()).toContain("prettier --write");

      // Option-like filenames (e.g. --help) must not cause Prettier to skip the batch.
      const dashBatchRun = Bun.spawnSync([process.execPath, scriptPath], {
        cwd: repoRoot,
        env: {
          ...process.env,
          OCX_FORMAT_FILES: `${dashFile}\n${unformatted}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(dashBatchRun.exitCode).not.toBe(0);
      expect(dashBatchRun.stderr.toString()).toContain("prettier --write");

      // Setting OCX_FORMAT_FILES to empty or whitespace-only must fail closed.
      const emptyFilesRun = Bun.spawnSync([process.execPath, scriptPath], {
        cwd: repoRoot,
        env: { ...process.env, OCX_FORMAT_FILES: "   \n  " },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(emptyFilesRun.exitCode).not.toBe(0);
      expect(emptyFilesRun.stderr.toString()).toContain(
        "OCX_FORMAT_FILES was set but contained no file paths",
      );

      // An unresolvable explicit OCX_FORMAT_BASE must fail closed (not fall back or exit 0).
      const envWithoutFiles = { ...process.env };
      delete envWithoutFiles.OCX_FORMAT_FILES;
      const missingBaseRun = Bun.spawnSync([process.execPath, scriptPath], {
        cwd: repoRoot,
        env: {
          ...envWithoutFiles,
          OCX_FORMAT_BASE: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(missingBaseRun.exitCode).not.toBe(0);
      expect(missingBaseRun.stderr.toString()).toContain(
        "could not resolve base ref",
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("root and GUI ESLint configs enforce Datadog-parity static rules", () => {
    const rootEslint = readText("eslint.config.mjs");
    expect(rootEslint).toContain('"no-unneeded-ternary": "error"');
    expect(rootEslint).toContain(
      '"@typescript-eslint/array-type": ["error", { default: "array" }]',
    );

    const guiEslint = readText("gui/eslint.config.js");
    expect(guiEslint).toContain('"no-unneeded-ternary": "error"');
    expect(guiEslint).toContain(
      '"@typescript-eslint/array-type": ["error", { default: "array" }]',
    );
    expect(guiEslint).toContain(
      '"local-boolean-prop/boolean-prop-naming": "error"',
    );
  });

  test("REVIEW.md, PR template, and pre-push guidance codify PR hygiene and regression-test guardrails", () => {
    const reviewDoc = readText("REVIEW.md");
    expect(reviewDoc).toContain(
      "merge conflicts or unresolved review findings",
    );
    expect(reviewDoc).toContain("URL parsing edge cases");
    expect(reviewDoc).toContain("UI state resets");

    const prTemplate = readText(".github/PULL_REQUEST_TEMPLATE.md");
    expect(prTemplate).toContain(
      "merge conflicts or unresolved review findings",
    );
    expect(prTemplate).toContain("security/URL parsing edge cases");
    expect(prTemplate).toContain("UI state resets");

    const prePush = readText("scripts/pre-push.ts");
    expect(prePush).toContain("merge conflicts or unresolved review findings");
    expect(prePush).toContain("security/URL parsing edge cases");
    expect(prePush).toContain("UI state resets");
  });
});
