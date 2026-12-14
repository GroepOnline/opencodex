import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEFAULT_CONFIG_REL_PATH,
  DEFAULT_MANIFEST_REL_PATH,
  collectCommittedDiff,
  detectBaseRef,
  resolveMergeBase,
  verifyReceiptManifest,
} from "../src/preflight";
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
        console.log(
          `pre-push: PASS — verify-gate + pre-push-review receipts match exact tree ${evaluation.treeSha}`,
        );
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
