import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runDomainProof } from "../scripts/domain-proof";
import {
  evaluatePrePushCommit,
  parsePrePushStdin,
  resolvePushedCommitShas,
} from "../scripts/pre-push";
import { runPreCommitChecks } from "../scripts/pre-commit";
import { scanFileContent } from "../scripts/security-scan";
import {
  resolveCommitSha,
  resolveReceiptsDir,
  resolveTreeSha,
  validateReceiptsForTree,
  validateReviewReceiptData,
  validateVerificationReceiptData,
  VERIFY_RECEIPT_FILENAME,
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

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocx-hook-test-"));
  tempDirs.push(dir);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.test"]);
  writeFileSync(join(dir, "README.md"), "# temp repo\n", "utf8");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-q", "-m", "initial commit"]);
  return dir;
}

describe("tree-bound receipt validation", () => {
  test("fails closed when receipts are missing, malformed, or tampered", () => {
    const repo = createTempGitRepo();
    const treeSha = resolveTreeSha(repo, "HEAD");

    const missing = validateReceiptsForTree(repo, treeSha);
    expect(missing.isValid).toBe(false);
    expect(missing.verify.isValid).toBe(false);
    expect(missing.review.isValid).toBe(false);

    const receiptsDir = resolveReceiptsDir(repo);
    mkdirSync(receiptsDir, { recursive: true });
    writeFileSync(
      join(receiptsDir, VERIFY_RECEIPT_FILENAME),
      "{bad json",
      "utf8",
    );
    const malformed = validateReceiptsForTree(repo, treeSha);
    expect(malformed.isValid).toBe(false);
    expect(malformed.verify.reason).toContain("malformed JSON");

    expect(
      validateVerificationReceiptData(
        {
          version: 1,
          kind: "verify-gate",
          treeSha,
          headSha: resolveCommitSha(repo, "HEAD"),
          createdAt: new Date().toISOString(),
          bunVersion: "1.4.3",
          checks: ["typecheck"],
          passed: false,
        },
        treeSha,
      ).isValid,
    ).toBe(false);

    expect(
      validateReviewReceiptData(
        {
          version: 1,
          kind: "pre-push-review",
          treeSha,
          headSha: resolveCommitSha(repo, "HEAD"),
          createdAt: new Date().toISOString(),
          reviewer: "independent-reviewer",
          summary: "looks good",
          approved: false,
        },
        treeSha,
      ).isValid,
    ).toBe(false);
  });

  test("passes on exact-tree receipts and fails closed when a new commit changes the tree", () => {
    const repo = createTempGitRepo();
    const firstTree = resolveTreeSha(repo, "HEAD");

    writeVerificationReceipt(repo, ["typecheck", "test", "privacy:scan"]);
    writeReviewReceipt(repo, "independent-reviewer", "Reviewed diff cleanly");

    const exactMatch = validateReceiptsForTree(repo, firstTree);
    expect(exactMatch.isValid).toBe(true);
    expect(exactMatch.verify.receipt?.treeSha).toBe(firstTree);
    expect(exactMatch.review.receipt?.treeSha).toBe(firstTree);

    // Mutate tree with a new commit — previous receipts must become stale.
    writeFileSync(join(repo, "README.md"), "# updated repo\n", "utf8");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-q", "-m", "second commit"]);
    const secondTree = resolveTreeSha(repo, "HEAD");
    expect(secondTree).not.toBe(firstTree);

    const stale = validateReceiptsForTree(repo, secondTree);
    expect(stale.isValid).toBe(false);
    expect(stale.verify.reason).toContain("stale verify-gate receipt");
    expect(stale.review.reason).toContain("stale pre-push-review receipt");
  });

  test("refuses to write receipts when working tree is dirty", () => {
    const repo = createTempGitRepo();
    writeFileSync(join(repo, "README.md"), "# dirty working tree\n", "utf8");

    expect(() => writeVerificationReceipt(repo, ["typecheck"])).toThrow(
      "uncommitted changes",
    );
    expect(() =>
      writeReviewReceipt(repo, "independent-reviewer", "summary"),
    ).toThrow("uncommitted changes");
  });
});

describe("fail-closed pre-push hook behavior", () => {
  test("blocks push when receipts are missing or stale, passes when exact-tree receipts match", () => {
    const repo = createTempGitRepo();
    const headSha = resolveCommitSha(repo, "HEAD");
    const prePushScript = join(repoRoot, "scripts/pre-push.ts");

    // 1. Missing both receipts -> fails closed (exit 1).
    const missingRun = spawnSync(
      process.execPath,
      [prePushScript, "--repo", repo],
      {
        cwd: repo,
        input: `refs/heads/main ${headSha} refs/heads/main ${"0".repeat(40)}\n`,
        encoding: "utf8",
      },
    );
    expect(missingRun.status).toBe(1);
    expect(missingRun.stderr).toContain("BLOCKED (fail-closed)");

    // 2. Only verification receipt (missing review receipt) -> fails closed.
    writeVerificationReceipt(repo, ["typecheck", "test", "privacy:scan"]);
    const missingReview = evaluatePrePushCommit(repo, headSha);
    expect(missingReview.action).toBe("fail");

    // 3. Both exact-tree receipts present -> passes (exit 0).
    writeReviewReceipt(repo, "independent-reviewer", "Verified exact tree");
    const passRun = spawnSync(
      process.execPath,
      [prePushScript, "--repo", repo],
      {
        cwd: repo,
        input: `refs/heads/main ${headSha} refs/heads/main ${"0".repeat(40)}\n`,
        encoding: "utf8",
      },
    );
    expect(passRun.status).toBe(0);
    expect(passRun.stdout).toContain("pre-push: PASS");

    // 3b. Dirty working tree with valid exact-tree receipts -> MUST still fail closed (exit 1).
    writeFileSync(join(repo, "uncommitted-proof.txt"), "dirty\n", "utf8");
    const dirtyRun = spawnSync(
      process.execPath,
      [prePushScript, "--repo", repo],
      {
        cwd: repo,
        input: `refs/heads/main ${headSha} refs/heads/main ${"0".repeat(40)}\n`,
        encoding: "utf8",
      },
    );
    expect(dirtyRun.status).toBe(1);
    expect(dirtyRun.stderr).toContain("working tree is dirty");
    rmSync(join(repo, "uncommitted-proof.txt"));

    // 4. After new commit changing tree -> stale receipts fail closed (exit 1).
    writeFileSync(join(repo, "notes.txt"), "changed content\n", "utf8");
    git(repo, ["add", "notes.txt"]);
    git(repo, ["commit", "-q", "-m", "new tree"]);
    const newHead = resolveCommitSha(repo, "HEAD");
    const staleRun = spawnSync(
      process.execPath,
      [prePushScript, "--repo", repo],
      {
        cwd: repo,
        input: `refs/heads/main ${newHead} refs/heads/main ${headSha}\n`,
        encoding: "utf8",
      },
    );
    expect(staleRun.status).toBe(1);
    expect(staleRun.stderr).toContain("stale verify-gate receipt");
    expect(staleRun.stderr).toContain("stale pre-push-review receipt");

    // 5. Deletion-only push -> exits 0 cleanly.
    const deleteRun = spawnSync(
      process.execPath,
      [prePushScript, "--repo", repo],
      {
        cwd: repo,
        input: `(delete) ${"0".repeat(40)} refs/heads/old ${newHead}\n`,
        encoding: "utf8",
      },
    );
    expect(deleteRun.status).toBe(0);
  });

  test("parses stdin ref updates and deduplicates commit SHAs", () => {
    const repo = createTempGitRepo();
    const head = resolveCommitSha(repo, "HEAD");
    const updates = parsePrePushStdin(
      `refs/heads/a ${head} refs/heads/a ${"0".repeat(40)}\nrefs/heads/b ${head} refs/heads/b ${"0".repeat(40)}\n`,
    );
    expect(updates).toHaveLength(2);
    expect(resolvePushedCommitShas(repo, "")).toEqual([head]);
    expect(
      resolvePushedCommitShas(
        repo,
        `refs/heads/a ${head} refs/heads/a ${"0".repeat(40)}\nrefs/heads/b ${head} refs/heads/b ${"0".repeat(40)}\n`,
      ),
    ).toEqual([head]);
  });
});

describe("fail-closed pre-commit and security scanner", () => {
  test("detects conflict markers, private keys, and hardcoded deployment values", () => {
    const conflictText = [
      "const a = 1;",
      `${"<".repeat(7)} HEAD`,
      "const b = 2;",
      `${">".repeat(7)} feature`,
    ].join("\n");
    const conflictFindings = scanFileContent("src/example.ts", conflictText);
    expect(conflictFindings.some((f) => f.kind === "conflict-marker")).toBe(
      true,
    );

    const keyText = `${"-".repeat(5)}BEGIN RSA PRIVATE KEY${"-".repeat(5)}\nbody\n`;
    const keyFindings = scanFileContent("src/key.ts", keyText);
    expect(keyFindings.some((f) => f.kind === "private-key")).toBe(true);

    const hostText = `const url = "https://${["ocx", "chefgroep", "online"].join(".")}";\n`;
    const hostFindings = scanFileContent("src/default.ts", hostText);
    expect(hostFindings.some((f) => f.kind === "hardcoded-default-host")).toBe(
      true,
    );
  });

  test("pre-commit fails closed on staged conflict markers and passes on clean staged files", () => {
    const repo = createTempGitRepo();

    // Stage a clean file -> passes.
    writeFileSync(join(repo, "clean.ts"), "export const ok = true;\n", "utf8");
    git(repo, ["add", "clean.ts"]);
    expect(runPreCommitChecks(repo).isOk).toBe(true);

    // Stage a file containing a merge conflict marker -> fails closed.
    writeFileSync(
      join(repo, "conflict.ts"),
      `${"<".repeat(7)} HEAD\nconst x = 1;\n${">".repeat(7)} main\n`,
      "utf8",
    );
    git(repo, ["add", "conflict.ts"]);
    const failed = runPreCommitChecks(repo);
    expect(failed.isOk).toBe(false);
    expect(failed.errors.some((e) => e.includes("conflict-marker"))).toBe(true);
  });
});

describe("opencodex domain-proof verifier", () => {
  test("passes API-surface, CLI contract, generated metadata, and protocol prompt checks on repository", async () => {
    const result = await runDomainProof(repoRoot);
    expect(result.errors).toEqual([]);
    expect(result.isOk).toBe(true);
    expect(result.checks).toEqual([
      "api-surface-contract",
      "cli-contract-self-test",
      "generated-output-self-test",
      "stitch-protocol-prompt",
    ]);
  });

  test("fails closed when required contracts or protocol prompt are missing", async () => {
    const emptyRepo = createTempGitRepo();
    const result = await runDomainProof(emptyRepo);
    expect(result.isOk).toBe(false);
    expect(result.errors.some((e) => e.includes("package.json"))).toBe(true);
    expect(
      result.errors.some((e) => e.includes(".stitch/system-prompt.md")),
    ).toBe(true);
  });
});
