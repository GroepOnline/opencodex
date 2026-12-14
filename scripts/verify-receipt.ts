/**
 * Tree-bound verification and independent pre-push review receipt manager.
 *
 * Receipts are stored inside the repository's git directory (`<git-dir>/ocx-receipts/`)
 * so they are never tracked in git and always bind to the exact committed tree SHA
 * (`git rev-parse <rev>^{tree}`).
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const GIT_SHA_RE = /^[0-9a-f]{40}$/;
export const RECEIPT_VERSION = 1 as const;
export const VERIFY_RECEIPT_FILENAME = "verify-gate.json";
export const REVIEW_RECEIPT_FILENAME = "pre-push-review.json";

export interface VerificationReceipt {
  version: 1;
  kind: "verify-gate";
  treeSha: string;
  headSha: string;
  createdAt: string;
  bunVersion: string;
  checks: string[];
  passed: true;
}

export interface ReviewReceipt {
  version: 1;
  kind: "pre-push-review";
  treeSha: string;
  headSha: string;
  createdAt: string;
  reviewer: string;
  summary: string;
  approved: true;
}

export interface ReceiptCheckResult<T> {
  isValid: boolean;
  reason?: string;
  receipt?: T;
}

export interface CombinedReceiptValidation {
  isValid: boolean;
  treeSha: string;
  verify: ReceiptCheckResult<VerificationReceipt>;
  review: ReceiptCheckResult<ReviewReceipt>;
}

function runGit(repoRoot: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.error) {
    throw new Error(`git ${args.join(" ")} failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").trim();
    throw new Error(
      `git ${args.join(" ")} exited ${result.status}${stderr ? `: ${stderr}` : ""}`,
    );
  }
  return (result.stdout ?? "").trim();
}

export function resolveGitDir(repoRoot: string): string {
  const raw = runGit(repoRoot, ["rev-parse", "--git-dir"]);
  return resolve(repoRoot, raw);
}

export function resolveReceiptsDir(repoRoot: string): string {
  return join(resolveGitDir(repoRoot), "ocx-receipts");
}

export function resolveTreeSha(repoRoot: string, rev = "HEAD"): string {
  const sha = runGit(repoRoot, ["rev-parse", "--verify", `${rev}^{tree}`]);
  if (!GIT_SHA_RE.test(sha)) {
    throw new Error(`Invalid tree SHA for ${rev}: ${sha}`);
  }
  return sha;
}

export function resolveCommitSha(repoRoot: string, rev = "HEAD"): string {
  const sha = runGit(repoRoot, ["rev-parse", "--verify", `${rev}^{commit}`]);
  if (!GIT_SHA_RE.test(sha)) {
    throw new Error(`Invalid commit SHA for ${rev}: ${sha}`);
  }
  return sha;
}

export function isWorkingTreeClean(repoRoot: string): boolean {
  const output = runGit(repoRoot, [
    "status",
    "--porcelain",
    "--ignore-submodules=dirty",
  ]);
  return output.length === 0;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = resolve(filePath, "..");
  mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tempPath, filePath);
}

function readJsonFile(
  filePath: string,
): { ok: true; data: unknown } | { ok: false; reason: string } {
  if (!existsSync(filePath)) {
    return { ok: false, reason: `missing receipt at ${filePath}` };
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return { ok: true, data: parsed };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `malformed JSON in ${filePath}: ${message}` };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateCommonReceiptFields(
  data: unknown,
  expectedKind: "verify-gate" | "pre-push-review",
  expectedTreeSha: string,
):
  | { ok: true; record: Record<string, unknown> }
  | { ok: false; reason: string } {
  if (!isRecord(data)) {
    return {
      ok: false,
      reason: `${expectedKind} receipt must be a JSON object`,
    };
  }
  if (data.version !== RECEIPT_VERSION) {
    return {
      ok: false,
      reason: `${expectedKind} receipt has unsupported version: ${String(data.version)}`,
    };
  }
  if (data.kind !== expectedKind) {
    return {
      ok: false,
      reason: `expected kind "${expectedKind}", got "${String(data.kind)}"`,
    };
  }
  if (typeof data.treeSha !== "string" || !GIT_SHA_RE.test(data.treeSha)) {
    return { ok: false, reason: `${expectedKind} receipt has invalid treeSha` };
  }
  if (typeof data.headSha !== "string" || !GIT_SHA_RE.test(data.headSha)) {
    return { ok: false, reason: `${expectedKind} receipt has invalid headSha` };
  }
  if (data.treeSha !== expectedTreeSha) {
    return {
      ok: false,
      reason: `stale ${expectedKind} receipt: treeSha ${data.treeSha} does not match pushed tree ${expectedTreeSha}`,
    };
  }
  if (typeof data.createdAt !== "string" || data.createdAt.trim() === "") {
    return { ok: false, reason: `${expectedKind} receipt missing createdAt` };
  }
  return { ok: true, record: data };
}

export function validateVerificationReceiptData(
  data: unknown,
  expectedTreeSha: string,
): ReceiptCheckResult<VerificationReceipt> {
  const common = validateCommonReceiptFields(
    data,
    "verify-gate",
    expectedTreeSha,
  );
  if (!common.ok) return { isValid: false, reason: common.reason };
  const record = common.record;

  if (record.passed !== true) {
    return {
      isValid: false,
      reason: "verify-gate receipt is not marked passed: true",
    };
  }
  if (
    !Array.isArray(record.checks) ||
    record.checks.length === 0 ||
    record.checks.some((item) => typeof item !== "string" || item.trim() === "")
  ) {
    return {
      isValid: false,
      reason: "verify-gate receipt must include a non-empty checks list",
    };
  }
  if (
    typeof record.bunVersion !== "string" ||
    record.bunVersion.trim() === ""
  ) {
    return { isValid: false, reason: "verify-gate receipt missing bunVersion" };
  }

  return {
    isValid: true,
    receipt: record as unknown as VerificationReceipt,
  };
}

export function validateReviewReceiptData(
  data: unknown,
  expectedTreeSha: string,
): ReceiptCheckResult<ReviewReceipt> {
  const common = validateCommonReceiptFields(
    data,
    "pre-push-review",
    expectedTreeSha,
  );
  if (!common.ok) return { isValid: false, reason: common.reason };
  const record = common.record;

  if (record.approved !== true) {
    return {
      isValid: false,
      reason: "pre-push-review receipt is not marked approved: true",
    };
  }
  if (typeof record.reviewer !== "string" || record.reviewer.trim() === "") {
    return {
      isValid: false,
      reason: "pre-push-review receipt must include a non-empty reviewer",
    };
  }
  if (typeof record.summary !== "string" || record.summary.trim() === "") {
    return {
      isValid: false,
      reason: "pre-push-review receipt must include a non-empty summary",
    };
  }

  return {
    isValid: true,
    receipt: record as unknown as ReviewReceipt,
  };
}

export function validateReceiptsForTree(
  repoRoot: string,
  expectedTreeSha: string,
): CombinedReceiptValidation {
  if (!GIT_SHA_RE.test(expectedTreeSha)) {
    const reason = `invalid expected tree SHA: ${expectedTreeSha}`;
    return {
      isValid: false,
      treeSha: expectedTreeSha,
      verify: { isValid: false, reason },
      review: { isValid: false, reason },
    };
  }

  const receiptsDir = resolveReceiptsDir(repoRoot);
  const verifyFile = readJsonFile(join(receiptsDir, VERIFY_RECEIPT_FILENAME));
  const reviewFile = readJsonFile(join(receiptsDir, REVIEW_RECEIPT_FILENAME));

  const verify = verifyFile.ok
    ? validateVerificationReceiptData(verifyFile.data, expectedTreeSha)
    : { isValid: false, reason: verifyFile.reason };
  const review = reviewFile.ok
    ? validateReviewReceiptData(reviewFile.data, expectedTreeSha)
    : { isValid: false, reason: reviewFile.reason };

  return {
    isValid: verify.isValid && review.isValid,
    treeSha: expectedTreeSha,
    verify,
    review,
  };
}

export function writeVerificationReceipt(
  repoRoot: string,
  checks: string[],
): VerificationReceipt {
  const cleanChecks = checks.map((c) => c.trim()).filter(Boolean);
  if (cleanChecks.length === 0) {
    throw new Error(
      "writeVerificationReceipt requires at least one passed check.",
    );
  }
  if (!isWorkingTreeClean(repoRoot)) {
    throw new Error(
      "Refusing to write tree-bound verification receipt while working tree has uncommitted changes.",
    );
  }
  const receipt: VerificationReceipt = {
    version: RECEIPT_VERSION,
    kind: "verify-gate",
    treeSha: resolveTreeSha(repoRoot, "HEAD"),
    headSha: resolveCommitSha(repoRoot, "HEAD"),
    createdAt: new Date().toISOString(),
    bunVersion: typeof Bun !== "undefined" ? Bun.version : process.version,
    checks: cleanChecks,
    passed: true,
  };
  const target = join(resolveReceiptsDir(repoRoot), VERIFY_RECEIPT_FILENAME);
  writeJsonAtomic(target, receipt);
  return receipt;
}

export function writeReviewReceipt(
  repoRoot: string,
  reviewer: string,
  summary: string,
): ReviewReceipt {
  const cleanReviewer = reviewer.trim();
  const cleanSummary = summary.trim();
  if (!cleanReviewer) {
    throw new Error("writeReviewReceipt requires a non-empty reviewer.");
  }
  if (!cleanSummary) {
    throw new Error("writeReviewReceipt requires a non-empty summary.");
  }
  if (!isWorkingTreeClean(repoRoot)) {
    throw new Error(
      "Refusing to write tree-bound review receipt while working tree has uncommitted changes.",
    );
  }
  const receipt: ReviewReceipt = {
    version: RECEIPT_VERSION,
    kind: "pre-push-review",
    treeSha: resolveTreeSha(repoRoot, "HEAD"),
    headSha: resolveCommitSha(repoRoot, "HEAD"),
    createdAt: new Date().toISOString(),
    reviewer: cleanReviewer,
    summary: cleanSummary,
    approved: true,
  };
  const target = join(resolveReceiptsDir(repoRoot), REVIEW_RECEIPT_FILENAME);
  writeJsonAtomic(target, receipt);
  return receipt;
}

function parseFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function runCli(argv: string[]): number {
  const [command, ...rest] = argv;
  const repoRoot = resolve(parseFlag(rest, "--repo") ?? process.cwd());

  if (command === "write-verify") {
    const rawChecks = parseFlag(rest, "--checks") ?? "";
    const checks = rawChecks
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const receipt = writeVerificationReceipt(repoRoot, checks);
    console.log(
      `verify-receipt: wrote verify-gate receipt for tree ${receipt.treeSha} (head ${receipt.headSha})`,
    );
    return 0;
  }

  if (command === "write-review") {
    const reviewer = parseFlag(rest, "--reviewer") ?? "";
    const summary = parseFlag(rest, "--summary") ?? "";
    const receipt = writeReviewReceipt(repoRoot, reviewer, summary);
    console.log(
      `verify-receipt: wrote pre-push-review receipt for tree ${receipt.treeSha} (head ${receipt.headSha}, reviewer=${receipt.reviewer})`,
    );
    return 0;
  }

  if (command === "check") {
    const revOrTree =
      parseFlag(rest, "--tree") ?? resolveTreeSha(repoRoot, "HEAD");
    const result = validateReceiptsForTree(repoRoot, revOrTree);
    if (result.isValid) {
      console.log(
        `verify-receipt: PASS (verify-gate + pre-push-review match exact tree ${result.treeSha})`,
      );
      return 0;
    }
    console.error(`verify-receipt: FAIL for tree ${result.treeSha}`);
    if (!result.verify.isValid) {
      console.error(`  - verify-gate: ${result.verify.reason}`);
    }
    if (!result.review.isValid) {
      console.error(`  - pre-push-review: ${result.review.reason}`);
    }
    return 1;
  }

  console.error(
    "Usage: bun scripts/verify-receipt.ts <write-verify|write-review|check> [options]",
  );
  return 1;
}

if (import.meta.main) {
  try {
    process.exit(runCli(process.argv.slice(2)));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`verify-receipt: ${message}`);
    process.exit(1);
  }
}
