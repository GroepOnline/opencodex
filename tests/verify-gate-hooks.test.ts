import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runDomainProof } from "../scripts/domain-proof";
import {
  evaluatePrePushCommit,
  isTrustedAutomatedReleaseCommit,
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

const releaseBotGitEnv = {
  GIT_AUTHOR_NAME: "github-actions[bot]",
  GIT_AUTHOR_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
  GIT_COMMITTER_NAME: "github-actions[bot]",
  GIT_COMMITTER_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
};

function git(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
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

  test("permits only the narrowly shaped trusted release-train version bump", () => {
    const repo = createTempGitRepo();
    writeFileSync(
      join(repo, "package.json"),
      `${JSON.stringify({ name: "ocx", version: "1.5.27", scripts: { test: "bun test" } }, null, 2)}\n`,
      "utf8",
    );
    git(repo, ["add", "package.json"]);
    git(repo, ["commit", "-q", "-m", "chore: add package metadata"]);
    const parentSha = resolveCommitSha(repo, "HEAD");

    const packageBefore = JSON.parse(
      readFileSync(join(repo, "package.json"), "utf8"),
    ) as Record<string, unknown>;
    writeFileSync(
      join(repo, "package.json"),
      `${JSON.stringify({ ...packageBefore, version: "1.5.28" }, null, 2)}\n`,
      "utf8",
    );
    git(repo, ["add", "package.json"]);
    git(
      repo,
      [
        "-c",
        "user.name=github-actions[bot]",
        "-c",
        "user.email=41898282+github-actions[bot]@users.noreply.github.com",
        "commit",
        "-q",
        "-m",
        "release: v1.5.28",
      ],
      releaseBotGitEnv,
    );
    const releaseSha = resolveCommitSha(repo, "HEAD");
    const env = {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REPOSITORY: "GroepOnline/opencodex",
      GITHUB_RUN_ID: "12345",
      GITHUB_SHA: parentSha,
      GITHUB_WORKFLOW_REF:
        "GroepOnline/opencodex/.github/workflows/release-train.yml@refs/heads/main",
    };

    expect(isTrustedAutomatedReleaseCommit(repo, releaseSha, env)).toBe(true);
    expect(
      isTrustedAutomatedReleaseCommit(repo, releaseSha, {
        ...env,
        GITHUB_ACTIONS: "false",
      }),
    ).toBe(false);
    expect(
      isTrustedAutomatedReleaseCommit(repo, releaseSha, {
        ...env,
        GITHUB_WORKFLOW_REF:
          "GroepOnline/opencodex/.github/workflows/ci.yml@refs/heads/main",
      }),
    ).toBe(false);
    expect(
      isTrustedAutomatedReleaseCommit(repo, releaseSha, {
        ...env,
        GITHUB_SHA: releaseSha,
      }),
    ).toBe(false);

    writeFileSync(
      join(repo, "package.json"),
      `${JSON.stringify({ ...packageBefore, version: "1.5.29" }, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(join(repo, "extra.txt"), "not a mechanical bump\n", "utf8");
    git(repo, ["add", "package.json", "extra.txt"]);
    git(
      repo,
      [
        "-c",
        "user.name=github-actions[bot]",
        "-c",
        "user.email=41898282+github-actions[bot]@users.noreply.github.com",
        "commit",
        "-q",
        "-m",
        "release: v1.5.29",
      ],
      releaseBotGitEnv,
    );
    expect(
      isTrustedAutomatedReleaseCommit(repo, resolveCommitSha(repo, "HEAD"), {
        ...env,
        GITHUB_SHA: releaseSha,
      }),
    ).toBe(false);

    const metadataSha = resolveCommitSha(repo, "HEAD");
    writeFileSync(
      join(repo, "package.json"),
      `${JSON.stringify({ ...packageBefore, version: "1.5.30", scripts: { test: "malicious" } }, null, 2)}\n`,
      "utf8",
    );
    git(repo, ["add", "package.json"]);
    git(
      repo,
      [
        "-c",
        "user.name=github-actions[bot]",
        "-c",
        "user.email=41898282+github-actions[bot]@users.noreply.github.com",
        "commit",
        "-q",
        "-m",
        "release: v1.5.30",
      ],
      releaseBotGitEnv,
    );
    expect(
      isTrustedAutomatedReleaseCommit(repo, resolveCommitSha(repo, "HEAD"), {
        ...env,
        GITHUB_SHA: metadataSha,
      }),
    ).toBe(false);
  });

  test("rejects duplicate-key collapse, leading-zero semver, and non-generated subjects", () => {
    const repo = createTempGitRepo();
    const writePackage = (version: string, scriptsObjectLiteral: string) => {
      writeFileSync(
        join(repo, "package.json"),
        `{
  "name": "ocx",
  "version": "${version}",
  "scripts": ${scriptsObjectLiteral}
}
`,
        "utf8",
      );
    };
    const commitAsReleaseBot = (message: string) => {
      git(repo, ["add", "package.json"]);
      git(
        repo,
        [
          "-c",
          "user.name=github-actions[bot]",
          "-c",
          "user.email=41898282+github-actions[bot]@users.noreply.github.com",
          "commit",
          "-q",
          "-m",
          message,
        ],
        releaseBotGitEnv,
      );
      return resolveCommitSha(repo, "HEAD");
    };
    const automationEnv = (parentSha: string) => ({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REPOSITORY: "GroepOnline/opencodex",
      GITHUB_RUN_ID: "12345",
      GITHUB_SHA: parentSha,
      GITHUB_WORKFLOW_REF:
        "GroepOnline/opencodex/.github/workflows/release-train.yml@refs/heads/main",
    });

    writePackage(
      "1.5.0",
      `{
    "test": "bun test"
  }`,
    );
    git(repo, ["add", "package.json"]);
    git(repo, ["commit", "-q", "-m", "chore: add package metadata"]);
    const duplicateParent = resolveCommitSha(repo, "HEAD");
    writePackage(
      "1.5.1",
      `{
    "test": "malicious",
    "test": "bun test"
  }`,
    );
    const duplicateSha = commitAsReleaseBot("release: v1.5.1");
    expect(
      isTrustedAutomatedReleaseCommit(
        repo,
        duplicateSha,
        automationEnv(duplicateParent),
      ),
    ).toBe(false);

    git(repo, ["reset", "--hard", "-q", duplicateParent]);
    const leadingZeroParent = resolveCommitSha(repo, "HEAD");
    writePackage(
      "1.5.02",
      `{
    "test": "bun test"
  }`,
    );
    const leadingZeroSha = commitAsReleaseBot("release: v1.5.02");
    expect(
      isTrustedAutomatedReleaseCommit(
        repo,
        leadingZeroSha,
        automationEnv(leadingZeroParent),
      ),
    ).toBe(false);

    git(repo, ["reset", "--hard", "-q", duplicateParent]);
    const linearParent = resolveCommitSha(repo, "HEAD");
    writePackage(
      "1.5.3",
      `{
    "test": "bun test"
  }`,
    );
    const linearSha = commitAsReleaseBot("release: v1.5.3 (GRO-123)");
    expect(
      isTrustedAutomatedReleaseCommit(
        repo,
        linearSha,
        automationEnv(linearParent),
      ),
    ).toBe(false);
  });

  test("trusted release-train exemption does not bypass ordinary dirty or non-automation pushes", () => {
    const repo = createTempGitRepo();
    writeFileSync(
      join(repo, "package.json"),
      `${JSON.stringify({ name: "ocx", version: "2.0.0" }, null, 2)}\n`,
      "utf8",
    );
    git(repo, ["add", "package.json"]);
    git(repo, ["commit", "-q", "-m", "chore: add package metadata"]);
    const parentSha = resolveCommitSha(repo, "HEAD");
    writeFileSync(
      join(repo, "package.json"),
      `${JSON.stringify({ name: "ocx", version: "2.0.1" }, null, 2)}\n`,
      "utf8",
    );
    git(repo, ["add", "package.json"]);
    git(
      repo,
      [
        "-c",
        "user.name=github-actions[bot]",
        "-c",
        "user.email=41898282+github-actions[bot]@users.noreply.github.com",
        "commit",
        "-q",
        "-m",
        "release: v2.0.1",
      ],
      releaseBotGitEnv,
    );
    const releaseSha = resolveCommitSha(repo, "HEAD");
    const env = {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REPOSITORY: "GroepOnline/opencodex",
      GITHUB_RUN_ID: "12345",
      GITHUB_SHA: parentSha,
      GITHUB_WORKFLOW_REF:
        "GroepOnline/opencodex/.github/workflows/release-train.yml@refs/heads/main",
    };

    const saved: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(env)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    try {
      const evaluation = evaluatePrePushCommit(repo, releaseSha);
      expect(evaluation.action).toBe("pass");
      expect(evaluation.automationExemption).toContain("release train");
    } finally {
      for (const key of Object.keys(env)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }

    writeFileSync(join(repo, "dirty.txt"), "dirty\n", "utf8");
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
    try {
      expect(evaluatePrePushCommit(repo, releaseSha).action).toBe("fail");
    } finally {
      for (const key of Object.keys(env)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(join(repo, "dirty.txt"));
    }

    expect(evaluatePrePushCommit(repo, releaseSha).action).toBe("fail");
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
