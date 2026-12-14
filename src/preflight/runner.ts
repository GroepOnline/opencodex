/**
 * `run_stitch_preflight()` — final pre-completion verification runner.
 *
 * Does NOT wrap `git push`. Runs configured/auto-detected verification suites
 * (`exit 0`, `skipped = 0`), enforces domain-proof artifact rules when matching
 * files change, returns structured actionable recovery instructions on failure,
 * and writes deterministic `.stitch/verified-manifest.json` on 100% pass.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEFAULT_VERIFY_TIMEOUT_MS,
  loadPreflightConfig,
  matchesAnyPattern,
  normalizePosixPath,
  type LoadPreflightConfigOptions,
  type PreflightConfig,
  type ProofArtifactRule,
  type VerifyCommandSpec,
} from "./config";
import {
  buildDeterministicManifest,
  buildManifestFileEntries,
  collectWorkingTreeDiff,
  hashFileSha256,
  resolveCommitSha,
  resolveGitRepoRoot,
  resolveMergeBase,
  resolveTreeSha,
  writeVerifiedManifestAtomic,
  type GitDiffItem,
  type ManifestCheckRecord,
  type ManifestProofArtifact,
  type VerifiedManifest,
} from "./manifest";

export interface PreflightFailure {
  stage: "config" | "verify-suite" | "proof-rule";
  id: string;
  message: string;
  exitCode?: number;
  outputTail?: string;
  remediation: string;
}

export interface RunStitchPreflightOptions extends LoadPreflightConfigOptions {
  repoRoot?: string;
}

export interface RunStitchPreflightResult {
  isOk: boolean;
  repoRoot: string;
  configSource: "file" | "auto-detected";
  manifestPath: string;
  baseRef?: string;
  baseSha?: string;
  headSha?: string;
  treeSha?: string;
  checks: ManifestCheckRecord[];
  proofArtifacts: ManifestProofArtifact[];
  changedFilesCount: number;
  skipped: number;
  failures: PreflightFailure[];
  recoveryInstructions: string[];
  manifest?: VerifiedManifest;
}

const VERIFY_OUTPUT_MAX_BUFFER = 20 * 1024 * 1024;

const SKIPPED_OUTPUT_PATTERNS = [
  /\b([1-9]\d*)\s+skipped\b/i,
  /\bskipped\s*[:=]\s*([1-9]\d*)\b/i,
];

export function detectSkippedCount(output: string): number {
  let maxSkipped = 0;
  for (const pattern of SKIPPED_OUTPUT_PATTERNS) {
    const match = output.match(pattern);
    if (match?.[1]) {
      const count = Number.parseInt(match[1], 10);
      if (Number.isFinite(count) && count > maxSkipped) {
        maxSkipped = count;
      }
    }
  }
  return maxSkipped;
}

function tailOutput(stdout: string, stderr: string, maxLines = 30): string {
  const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
  if (!combined) return "";
  const lines = combined.split(/\r?\n/);
  return lines.slice(-maxLines).join("\n");
}

function executeCommand(
  repoRoot: string,
  command: string[],
  cwdRel?: string,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
): { exitCode: number; stdout: string; stderr: string; errorMessage?: string } {
  const [executable, ...args] = command;
  if (!executable) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "",
      errorMessage: "Empty command array",
    };
  }
  const cwd = cwdRel ? resolve(repoRoot, cwdRel) : repoRoot;
  const result = spawnSync(executable, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: VERIFY_OUTPUT_MAX_BUFFER,
    env: {
      ...process.env,
      OCX_PREFLIGHT_INNER: "1",
    },
  });
  if (result.error) {
    return {
      exitCode: 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      errorMessage: result.error.message,
    };
  }
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function runVerifySuite(
  repoRoot: string,
  specs: readonly VerifyCommandSpec[],
): {
  checks: ManifestCheckRecord[];
  failures: PreflightFailure[];
  skipped: number;
} {
  const checks: ManifestCheckRecord[] = [];
  const failures: PreflightFailure[] = [];
  let totalSkipped = 0;

  if (specs.length === 0) {
    failures.push({
      stage: "config",
      id: "verify-commands-missing",
      message:
        "No verification commands configured in .stitch/preflight.json or auto-detected from repository files.",
      remediation:
        "Add verifyCommands to .stitch/preflight.json or define a verify:source / verify:gate / test script in package.json.",
    });
    return { checks, failures, skipped: 0 };
  }

  for (const spec of specs) {
    const cmdText = spec.command.join(" ");
    const run = executeCommand(
      repoRoot,
      spec.command,
      spec.cwd,
      spec.timeoutMs,
    );
    const combinedOutput = `${run.stdout}\n${run.stderr}`;
    const skippedCount = detectSkippedCount(combinedOutput);
    totalSkipped += skippedCount;

    if (run.errorMessage || run.exitCode !== 0) {
      failures.push({
        stage: "verify-suite",
        id: spec.name,
        message: run.errorMessage
          ? `Command '${cmdText}' failed to start: ${run.errorMessage}`
          : `Command '${cmdText}' exited with status ${run.exitCode}`,
        exitCode: run.exitCode,
        outputTail: tailOutput(run.stdout, run.stderr),
        remediation: `Fix the failure in '${cmdText}' and re-run preflight so it exits 0 with 0 skipped checks.`,
      });
      continue;
    }

    if (skippedCount > 0) {
      failures.push({
        stage: "verify-suite",
        id: spec.name,
        message: `Command '${cmdText}' reported ${skippedCount} skipped test(s)/check(s) (skipped must be 0).`,
        exitCode: 0,
        outputTail: tailOutput(run.stdout, run.stderr),
        remediation: `Remove or resolve all skipped checks in '${cmdText}' so skipped = 0, then re-run preflight.`,
      });
      continue;
    }

    checks.push({
      name: spec.name,
      command: cmdText,
      exitCode: 0,
      skipped: 0,
    });
  }

  return { checks, failures, skipped: totalSkipped };
}

function evaluateManifestFileRequirement(
  repoRoot: string,
  rule: ProofArtifactRule,
  manifestRel: string,
  artifacts: ManifestProofArtifact[],
  failures: PreflightFailure[],
): void {
  const absPath = join(repoRoot, manifestRel);
  if (!existsSync(absPath)) {
    failures.push({
      stage: "proof-rule",
      id: rule.id,
      message: `Required proof manifest '${manifestRel}' does not exist.`,
      remediation: rule.remediation,
    });
    return;
  }
  try {
    JSON.parse(readFileSync(absPath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push({
      stage: "proof-rule",
      id: rule.id,
      message: `Required proof manifest '${manifestRel}' is invalid JSON: ${message}`,
      remediation: rule.remediation,
    });
    return;
  }
  const { sha256, sizeBytes } = hashFileSha256(absPath);
  artifacts.push({ ruleId: rule.id, path: manifestRel, sha256, sizeBytes });
}

function evaluateProofRule(
  repoRoot: string,
  rule: ProofArtifactRule,
  changedPaths: readonly string[],
  checks: ManifestCheckRecord[],
  artifacts: ManifestProofArtifact[],
  failures: PreflightFailure[],
): void {
  const triggered = changedPaths.some((filePath) =>
    matchesAnyPattern(filePath, rule.triggerPatterns),
  );
  if (!triggered) return;

  if (rule.verifyCommand) {
    const cmdText = rule.verifyCommand.join(" ");
    const run = executeCommand(repoRoot, rule.verifyCommand);
    if (run.errorMessage || run.exitCode !== 0) {
      failures.push({
        stage: "proof-rule",
        id: rule.id,
        message: run.errorMessage
          ? `Proof rule '${rule.id}' command failed to start: ${run.errorMessage}`
          : `Proof rule '${rule.id}' command '${cmdText}' exited ${run.exitCode}`,
        exitCode: run.exitCode,
        outputTail: tailOutput(run.stdout, run.stderr),
        remediation: rule.remediation,
      });
    } else {
      checks.push({
        name: `proof:${rule.id}`,
        command: cmdText,
        exitCode: 0,
        skipped: 0,
      });
    }
  }

  for (const requiredRel of rule.requiredArtifacts ?? []) {
    const normalized = normalizePosixPath(requiredRel);
    const absPath = join(repoRoot, normalized);
    if (!existsSync(absPath)) {
      failures.push({
        stage: "proof-rule",
        id: rule.id,
        message: `Required proof artifact '${normalized}' is missing.`,
        remediation: rule.remediation,
      });
      continue;
    }
    const { sha256, sizeBytes } = hashFileSha256(absPath);
    artifacts.push({ ruleId: rule.id, path: normalized, sha256, sizeBytes });
  }

  if (rule.requireManifestFile) {
    evaluateManifestFileRequirement(
      repoRoot,
      rule,
      rule.requireManifestFile,
      artifacts,
      failures,
    );
  }
}

function dedupeProofArtifacts(
  artifacts: ManifestProofArtifact[],
): ManifestProofArtifact[] {
  const seen = new Map<string, ManifestProofArtifact>();
  for (const artifact of artifacts) {
    seen.set(`${artifact.ruleId}::${artifact.path}`, artifact);
  }
  return [...seen.values()];
}

function buildRecoveryInstructions(
  failures: readonly PreflightFailure[],
): string[] {
  const unique = new Set<string>();
  for (const failure of failures) {
    unique.add(`[${failure.stage}:${failure.id}] ${failure.remediation}`);
  }
  unique.add(
    "After applying fixes in this sandbox session, re-run run_stitch_preflight() until isOk === true and .stitch/verified-manifest.json is written.",
  );
  return [...unique];
}

export function runStitchPreflight(
  options: RunStitchPreflightOptions = {},
): RunStitchPreflightResult {
  const startDir = resolve(options.repoRoot ?? process.cwd());
  let repoRoot: string;
  try {
    repoRoot = resolveGitRepoRoot(startDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failure: PreflightFailure = {
      stage: "config",
      id: "git-repo",
      message: `Not inside a valid git repository: ${message}`,
      remediation:
        "Invoke run_stitch_preflight with repoRoot pointing to a valid git repository checkout.",
    };
    return {
      isOk: false,
      repoRoot: startDir,
      configSource: "auto-detected",
      manifestPath: options.manifestPath ?? ".stitch/verified-manifest.json",
      checks: [],
      proofArtifacts: [],
      changedFilesCount: 0,
      skipped: 0,
      failures: [failure],
      recoveryInstructions: buildRecoveryInstructions([failure]),
    };
  }

  let config: PreflightConfig;
  try {
    config = loadPreflightConfig(repoRoot, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failure: PreflightFailure = {
      stage: "config",
      id: "preflight-config",
      message,
      remediation:
        "Fix .stitch/preflight.json syntax/schema (or remove it to use auto-detection) and re-run preflight.",
    };
    return {
      isOk: false,
      repoRoot,
      configSource: "file",
      manifestPath: options.manifestPath ?? ".stitch/verified-manifest.json",
      checks: [],
      proofArtifacts: [],
      changedFilesCount: 0,
      skipped: 0,
      failures: [failure],
      recoveryInstructions: buildRecoveryInstructions([failure]),
    };
  }

  const headSha = resolveCommitSha(repoRoot, "HEAD");
  const treeSha = resolveTreeSha(repoRoot, "HEAD");
  const baseSha = resolveMergeBase(repoRoot, config.baseRef, "HEAD");
  const diffItems: GitDiffItem[] = collectWorkingTreeDiff(
    repoRoot,
    baseSha,
    config.manifestPath,
  );
  const changedPaths = diffItems.map((item) => item.path);

  const suite = runVerifySuite(repoRoot, config.verifyCommands);
  const checks = [...suite.checks];
  const failures = [...suite.failures];
  const proofArtifacts: ManifestProofArtifact[] = [];

  for (const rule of config.proofRules) {
    evaluateProofRule(
      repoRoot,
      rule,
      changedPaths,
      checks,
      proofArtifacts,
      failures,
    );
  }

  if (failures.length > 0) {
    return {
      isOk: false,
      repoRoot,
      configSource: config.configSource,
      manifestPath: config.manifestPath,
      baseRef: config.baseRef,
      baseSha,
      headSha,
      treeSha,
      checks,
      proofArtifacts: dedupeProofArtifacts(proofArtifacts),
      changedFilesCount: diffItems.length,
      skipped: suite.skipped,
      failures,
      recoveryInstructions: buildRecoveryInstructions(failures),
    };
  }

  // Re-collect diff after verify commands in case domain-proof regenerated artifacts.
  const finalDiffItems = collectWorkingTreeDiff(
    repoRoot,
    baseSha,
    config.manifestPath,
  );
  const changedFiles = buildManifestFileEntries(repoRoot, finalDiffItems);
  const uniqueProofArtifacts = dedupeProofArtifacts(proofArtifacts);

  const manifest = buildDeterministicManifest({
    baseRef: config.baseRef,
    baseSha,
    headSha,
    treeSha,
    changedFiles,
    proofArtifacts: uniqueProofArtifacts,
    checks,
  });

  const absManifestPath = join(repoRoot, config.manifestPath);
  writeVerifiedManifestAtomic(absManifestPath, manifest);

  return {
    isOk: true,
    repoRoot,
    configSource: config.configSource,
    manifestPath: config.manifestPath,
    baseRef: config.baseRef,
    baseSha,
    headSha,
    treeSha,
    checks,
    proofArtifacts: manifest.proofArtifacts,
    changedFilesCount: manifest.changedFiles.length,
    skipped: 0,
    failures: [],
    recoveryInstructions: [],
    manifest,
  };
}
