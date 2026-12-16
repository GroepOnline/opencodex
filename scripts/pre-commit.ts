/**
 * Fail-closed pre-commit verifier invoked by `.husky/pre-commit`.
 *
 * Enforces:
 *   1. No merge conflict markers, private keys, or hardcoded deployment secrets in staged files.
 *   2. Repository privacy scan (`scripts/privacy-scan.ts`) passes.
 *   3. Staged `gui/` changes pass GUI ESLint (`bun run lint`).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { isProductionSourceFile } from "./check-source-quality";
import { scanRepository } from "./security-scan";

export function listStagedFiles(repoRoot: string): string[] {
  const result = spawnSync(
    "git",
    ["diff", "--cached", "--name-only", "--diff-filter=ACMR"],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
  if (result.error || result.status !== 0) {
    const stderr = (result.stderr ?? result.error?.message ?? "").trim();
    throw new Error(
      `pre-commit: git diff --cached failed: ${stderr || result.status}`,
    );
  }
  return (result.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function runPreCommitChecks(repoRoot: string): {
  isOk: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  const stagedFiles = listStagedFiles(repoRoot);
  if (stagedFiles.length === 0) {
    return { isOk: true, errors };
  }

  // 1. Staged conflict-marker and security/secret scan.
  const findings = scanRepository(repoRoot, { isStagedOnly: true });
  if (findings.length > 0) {
    for (const finding of findings) {
      errors.push(
        `${finding.file}:${finding.line} [${finding.kind}] ${finding.detail}`,
      );
    }
  }

  // 2. Repository privacy scan (credential/token/email/home-path check).
  const privacyScript = join(repoRoot, "scripts/privacy-scan.ts");
  if (existsSync(privacyScript)) {
    const privacy = spawnSync(process.execPath, [privacyScript], {
      cwd: repoRoot,
      stdio: "inherit",
    });
    if (privacy.error || privacy.status !== 0) {
      errors.push("privacy:scan failed");
    }
  }

  // 3. GUI ESLint when staged changes touch gui/.
  const hasGuiChanges = stagedFiles.some(
    (file) => file === "gui" || file.startsWith("gui/"),
  );
  if (hasGuiChanges && existsSync(join(repoRoot, "gui/node_modules"))) {
    const guiLint = spawnSync(process.execPath, ["run", "lint"], {
      cwd: join(repoRoot, "gui"),
      stdio: "inherit",
    });
    if (guiLint.error || guiLint.status !== 0) {
      errors.push("gui lint failed");
    }
  }

  // 4. Exact-ratchet source quality check for staged production files or policy edits.
  const qualityScript = join(repoRoot, "scripts/check-source-quality.ts");
  if (existsSync(qualityScript)) {
    const policyStaged = stagedFiles.includes("ci/source-quality.json");
    const stagedProdFiles = stagedFiles.filter((file) =>
      isProductionSourceFile(file),
    );
    if (policyStaged || stagedProdFiles.length > 0) {
      const qualityArgs = policyStaged
        ? [qualityScript, "--repo", repoRoot]
        : [qualityScript, "--repo", repoRoot, "--files", ...stagedProdFiles];
      const quality = spawnSync(process.execPath, qualityArgs, {
        cwd: repoRoot,
        stdio: "inherit",
      });
      if (quality.error || quality.status !== 0) {
        errors.push("check:source-quality failed");
      }
    }
  }

  return { isOk: errors.length === 0, errors };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const repoIdx = args.indexOf("--repo");
  const repoRoot = resolve(
    repoIdx !== -1 && args[repoIdx + 1]
      ? args[repoIdx + 1]!
      : resolve(import.meta.dirname, ".."),
  );

  try {
    const result = runPreCommitChecks(repoRoot);
    if (!result.isOk) {
      console.error("pre-commit: FAILED (fail-closed):");
      for (const err of result.errors) {
        console.error(`  - ${err}`);
      }
      process.exit(1);
    }
    console.log("pre-commit: passed");
    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`pre-commit: ${message}`);
    process.exit(1);
  }
}
