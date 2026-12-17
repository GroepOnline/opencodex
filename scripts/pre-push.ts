import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEFAULT_CONFIG_REL_PATH,
  DEFAULT_MANIFEST_REL_PATH,
  detectBaseRef,
} from "../src/preflight/config";
import {
  collectCommittedDiff,
  resolveMergeBase,
} from "../src/preflight/manifest";
import { verifyReceiptManifest } from "../src/preflight/verify";
import { isReleaseTrainWorkflowContext } from "./release-train-context";
import {
  isWorkingTreeClean,
  resolveCommitSha,
  resolveTreeSha,
  validateReceiptsForTree,
  type CombinedReceiptValidation,
} from "./verify-receipt";

const ZERO_SHA = "0000000000000000000000000000000000000000";

// Matches the CI verification job budget, while ensuring a hook run cannot wait forever.
export const PREPUSH_TIMEOUT_MS = 40 * 60 * 1_000;

export interface PushRefUpdate {
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
}

export interface PrePushEvaluation {
  action: "pass" | "run-gate" | "fail";
  treeSha: string;
  commitSha: string;
  validation: CombinedReceiptValidation;
  reasons: string[];
  automationExemption?: string;
}

const STABLE_SEMVER_CORE = String.raw`(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)`;
const RELEASE_COMMIT_SUBJECT_RE = new RegExp(
  `^release: v(${STABLE_SEMVER_CORE})$`,
);
const GITHUB_ACTIONS_BOT_NAME = "github-actions[bot]";
const GITHUB_ACTIONS_BOT_EMAIL =
  "41898282+github-actions[bot]@users.noreply.github.com";

function runGitOutput(repoRoot: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${(result.stderr ?? result.error?.message ?? "").trim()}`,
    );
  }
  return (result.stdout ?? "").trim();
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function parseStableVersion(version: unknown): [string, string, string] | null {
  if (typeof version !== "string") return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) return null;
  return [match[1]!, match[2]!, match[3]!];
}

function compareNumericIdentifier(left: string, right: string): number {
  if (left.length !== right.length) return left.length - right.length;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function isVersionIncrease(
  before: [string, string, string],
  after: [string, string, string],
): boolean {
  for (let index = 0; index < 3; index += 1) {
    const comparison = compareNumericIdentifier(after[index]!, before[index]!);
    if (comparison > 0) return true;
    if (comparison < 0) return false;
  }
  return false;
}

function readPackageJsonAtCommit(
  repoRoot: string,
  commitSha: string,
): Record<string, unknown> | null {
  try {
    return JSON.parse(
      runGitOutput(repoRoot, ["show", `${commitSha}:package.json`]),
    ) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseVersionDiffLine(
  line: string,
  prefix: "-" | "+",
): { indent: string; version: string; comma: string } | null {
  const match = new RegExp(`^\\${prefix}(\\s*)"version": "([^"]+)"(,?)$`).exec(
    line,
  );
  if (!match) return null;
  return { indent: match[1]!, version: match[2]!, comma: match[3]! };
}

function hasOnlySingleVersionLineReplacement(
  repoRoot: string,
  parentSha: string,
  commitSha: string,
  beforeVersion: string,
  afterVersion: string,
): boolean {
  const diff = runGitOutput(repoRoot, [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--unified=0",
    parentSha,
    commitSha,
    "--",
    "package.json",
  ]);
  const lines = diff.split(/\r?\n/);
  if (lines[0] !== "diff --git a/package.json b/package.json") return false;

  let hunks = 0;
  const deletions: string[] = [];
  const additions: string[] = [];
  let sawOldHeader = false;
  let sawNewHeader = false;
  for (const line of lines.slice(1)) {
    if (line.startsWith("index ")) continue;
    if (line === "--- a/package.json") {
      sawOldHeader = true;
      continue;
    }
    if (line === "+++ b/package.json") {
      sawNewHeader = true;
      continue;
    }
    if (line.startsWith("@@")) {
      hunks += 1;
      continue;
    }
    if (line.startsWith("-")) {
      deletions.push(line);
      continue;
    }
    if (line.startsWith("+")) {
      additions.push(line);
      continue;
    }
    return false;
  }
  if (!sawOldHeader || !sawNewHeader) return false;
  if (hunks !== 1 || deletions.length !== 1 || additions.length !== 1) {
    return false;
  }

  const before = parseVersionDiffLine(deletions[0]!, "-");
  const after = parseVersionDiffLine(additions[0]!, "+");
  if (!before || !after) return false;
  return (
    before.version === beforeVersion &&
    after.version === afterVersion &&
    before.indent === after.indent &&
    before.comma === after.comma
  );
}

/**
 * The release train creates a mechanical version commit after its preflight has
 * already run, so a tree-bound review receipt for that not-yet-existing commit
 * is impossible by construction. Recognize only that exact maintainer-controlled
 * automation shape. This is not a general hook bypass: the normal protected
 * branch push still happens server-side, and publication remains gated on the
 * exact commit passing full cross-platform CI, service lifecycle, and the
 * expected-sha release dispatch check.
 */
export function isTrustedAutomatedReleaseCommit(
  repoRoot: string,
  commitSha: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    if (!isReleaseTrainWorkflowContext(env)) return false;

    const parentLine = runGitOutput(repoRoot, [
      "rev-list",
      "--parents",
      "-n",
      "1",
      commitSha,
    ]);
    const parents = parentLine.split(/\s+/).filter(Boolean);
    if (parents.length !== 2) return false;
    const parentSha = parents[1]!;
    if (env.GITHUB_SHA !== parentSha) return false;

    const identity = runGitOutput(repoRoot, [
      "log",
      "-1",
      "--format=%an%x00%ae%x00%cn%x00%ce%x00%s",
      commitSha,
    ]).split("\0");
    if (identity.length !== 5) return false;
    const [authorName, authorEmail, committerName, committerEmail, subject] =
      identity;
    if (
      authorName !== GITHUB_ACTIONS_BOT_NAME ||
      authorEmail !== GITHUB_ACTIONS_BOT_EMAIL ||
      committerName !== GITHUB_ACTIONS_BOT_NAME ||
      committerEmail !== GITHUB_ACTIONS_BOT_EMAIL
    ) {
      return false;
    }
    const subjectMatch = RELEASE_COMMIT_SUBJECT_RE.exec(subject ?? "");
    if (!subjectMatch) return false;

    const changedFiles = runGitOutput(repoRoot, [
      "diff",
      "--name-only",
      parentSha,
      commitSha,
    ])
      .split(/\r?\n/)
      .filter(Boolean);
    if (changedFiles.length !== 1 || changedFiles[0] !== "package.json") {
      return false;
    }
    if (
      runGitOutput(repoRoot, ["diff", "--summary", parentSha, commitSha]) !== ""
    ) {
      return false;
    }

    const before = readPackageJsonAtCommit(repoRoot, parentSha);
    const after = readPackageJsonAtCommit(repoRoot, commitSha);
    if (!before || !after) return false;
    if (typeof before.version !== "string") return false;
    if (typeof after.version !== "string") return false;
    if (after.version !== subjectMatch[1]) return false;
    const beforeVersion = parseStableVersion(before.version);
    const afterVersion = parseStableVersion(after.version);
    if (!beforeVersion || !afterVersion) return false;
    if (!isVersionIncrease(beforeVersion, afterVersion)) return false;
    if (
      !hasOnlySingleVersionLineReplacement(
        repoRoot,
        parentSha,
        commitSha,
        before.version,
        after.version,
      )
    ) {
      return false;
    }

    const beforeWithoutVersion = { ...before };
    const afterWithoutVersion = { ...after };
    delete beforeWithoutVersion.version;
    delete afterWithoutVersion.version;
    return (
      canonicalJson(beforeWithoutVersion) === canonicalJson(afterWithoutVersion)
    );
  } catch {
    return false;
  }
}

export function parsePrePushStdin(input: string): PushRefUpdate[] {
  const updates: PushRefUpdate[] = [];
  for (const rawLine of input.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    updates.push({
      localRef: parts[0]!,
      localSha: parts[1]!,
      remoteRef: parts[2]!,
      remoteSha: parts[3]!,
    });
  }
  return updates;
}

export function resolvePushedCommitShas(
  repoRoot: string,
  stdinText: string,
): string[] {
  const updates = parsePrePushStdin(stdinText);
  if (updates.length === 0) {
    return [resolveCommitSha(repoRoot, "HEAD")];
  }
  const unique = new Set<string>();
  for (const update of updates) {
    if (update.localSha === ZERO_SHA) continue;
    unique.add(update.localSha);
  }
  return [...unique];
}

export function prePushFailureMessage(error: {
  code?: string;
  message: string;
}): string {
  if (error.code === "ETIMEDOUT") {
    return `pre-push: verification timed out after ${PREPUSH_TIMEOUT_MS / 60_000} minutes; check for orphaned child processes before retrying.`;
  }

  return `pre-push: could not start verification: ${error.message}`;
}

function checkVerifiedManifestForPush(
  repoRoot: string,
  commitSha: string,
): string[] {
  const manifestPath = join(repoRoot, DEFAULT_MANIFEST_REL_PATH);
  const configPath = join(repoRoot, DEFAULT_CONFIG_REL_PATH);
  const hasManifest = existsSync(manifestPath);

  if (!hasManifest) {
    if (!existsSync(configPath)) return [];
    const baseRef = detectBaseRef(repoRoot);
    try {
      const baseSha = resolveMergeBase(repoRoot, baseRef, commitSha);
      const diff = collectCommittedDiff(
        repoRoot,
        baseSha,
        commitSha,
        DEFAULT_MANIFEST_REL_PATH,
      );
      if (diff.length === 0) return [];
    } catch {
      return [];
    }
    return [
      `verified manifest missing: ${DEFAULT_MANIFEST_REL_PATH} is required for PR diff (run 'bun run preflight' or run_stitch_preflight() and commit it)`,
    ];
  }

  const receiptCheck = verifyReceiptManifest({
    repoRoot,
    headRef: commitSha,
  });
  if (receiptCheck.isValid) return [];
  return receiptCheck.errors.map((err) => `verified manifest: ${err}`);
}

export function evaluatePrePushCommit(
  repoRoot: string,
  commitSha: string,
): PrePushEvaluation {
  const treeSha = resolveTreeSha(repoRoot, commitSha);
  const validation = validateReceiptsForTree(repoRoot, treeSha);
  const isClean = isWorkingTreeClean(repoRoot);

  if (!isClean) {
    return {
      action: "fail",
      treeSha,
      commitSha,
      validation,
      reasons: [
        "working tree is dirty (git status --porcelain is non-empty): commit code and derived proof artifacts in the same atomic commit SHA",
      ],
    };
  }

  if (isTrustedAutomatedReleaseCommit(repoRoot, commitSha)) {
    return {
      action: "pass",
      treeSha,
      commitSha,
      validation,
      reasons: [],
      automationExemption:
        "trusted release train mechanical package.json version bump",
    };
  }

  const manifestErrors = checkVerifiedManifestForPush(repoRoot, commitSha);
  if (manifestErrors.length > 0) {
    return {
      action: "fail",
      treeSha,
      commitSha,
      validation,
      reasons: manifestErrors,
    };
  }

  if (validation.isValid) {
    return {
      action: "pass",
      treeSha,
      commitSha,
      validation,
      reasons: [],
    };
  }

  const reasons: string[] = [];
  if (!validation.verify.isValid) {
    reasons.push(`verify-gate receipt: ${validation.verify.reason}`);
  }
  if (!validation.review.isValid) {
    reasons.push(`pre-push-review receipt: ${validation.review.reason}`);
  }

  // If the independent review receipt already matches this exact tree, and the
  // working tree is clean on this exact HEAD commit, we can run verify-gate.sh
  // inline to verify and stamp the verification receipt for this exact tree.
  const canRunGateInline =
    !validation.verify.isValid &&
    validation.review.isValid &&
    commitSha === resolveCommitSha(repoRoot, "HEAD") &&
    isClean;

  return {
    action: canRunGateInline ? "run-gate" : "fail",
    treeSha,
    commitSha,
    validation,
    reasons,
  };
}

export function formatFailClosedMessage(evaluation: PrePushEvaluation): string {
  return [
    `pre-push: BLOCKED (fail-closed) for commit ${evaluation.commitSha} (tree ${evaluation.treeSha}).`,
    ...evaluation.reasons.map((reason) => `  - ${reason}`),
    "Required before push:",
    "  1. Ensure git status --porcelain is empty (commit code, proof artifacts, and .stitch/verified-manifest.json atomically)",
    "  2. Generate/verify manifest: bun run preflight && bun run verify:receipt",
    "  3. Run full local CI parity gate on a clean commit: bun run verify:gate",
    '  4. Record independent pre-push review for the exact tree: bun scripts/verify-receipt.ts write-review --reviewer <reviewer> --summary "<summary>"',
    "  5. PR hygiene (see REVIEW.md): never check off PR body gates while merge conflicts or unresolved review findings exist, and include unit tests for security/URL parsing edge cases and UI state resets when props/lists change.",
  ].join("\n");
}

function readHookStdin(): string {
  if (process.stdin.isTTY) return "";
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function runVerifyGate(repoRoot: string): number {
  const result = spawnSync("sh", ["scripts/verify-gate.sh"], {
    cwd: repoRoot,
    env: process.env,
    stdio: "inherit",
    timeout: PREPUSH_TIMEOUT_MS,
  });

  if (result.error) {
    console.error(prePushFailureMessage(result.error));
    return 1;
  }
  return result.status ?? 1;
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
    const commitShas = resolvePushedCommitShas(repoRoot, readHookStdin());
    if (commitShas.length === 0) {
      console.log("pre-push: ref deletion only — no tree to verify.");
      process.exit(0);
    }

    for (const commitSha of commitShas) {
      const evaluation = evaluatePrePushCommit(repoRoot, commitSha);
      if (evaluation.action === "pass") {
        if (evaluation.automationExemption) {
          console.log(
            `pre-push: PASS — ${evaluation.automationExemption} for exact tree ${evaluation.treeSha}`,
          );
        } else {
          console.log(
            `pre-push: PASS — verify-gate + pre-push-review receipts match exact tree ${evaluation.treeSha}`,
          );
        }
        continue;
      }

      if (evaluation.action === "run-gate") {
        console.log(
          `pre-push: review receipt verified for tree ${evaluation.treeSha}; running full CI parity gate...`,
        );
        const exitCode = runVerifyGate(repoRoot);
        if (exitCode !== 0) {
          process.exit(exitCode);
        }
        const recheck = validateReceiptsForTree(repoRoot, evaluation.treeSha);
        if (!recheck.isValid) {
          console.error(
            `pre-push: BLOCKED — receipts still invalid after verify:gate for tree ${evaluation.treeSha}`,
          );
          process.exit(1);
        }
        continue;
      }

      console.error(formatFailClosedMessage(evaluation));
      process.exit(1);
    }

    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`pre-push: BLOCKED (fail-closed): ${message}`);
    process.exit(1);
  }
}
