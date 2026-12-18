import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PREPUSH_TIMEOUT_MS, prePushFailureMessage } from "../scripts/pre-push";
import { runPrepareHooks } from "../scripts/prepare-hooks.mjs";

const repoRoot = join(import.meta.dirname, "..");

test("husky hook wiring and verify:gate are committed and documented", () => {
  const pkg = JSON.parse(
    readFileSync(join(repoRoot, "package.json"), "utf8"),
  ) as {
    scripts: Record<string, string>;
  };
  expect(pkg.scripts.prepare).toBe("node scripts/prepare-hooks.mjs");
  expect(pkg.scripts.prepare).not.toContain("|| true");
  expect(pkg.scripts["verify:domain-proof"]).toBe(
    "bun scripts/domain-proof.ts",
  );
  expect(pkg.scripts["verify:gate"]).toBe("sh scripts/verify-gate.sh");
  expect(pkg.scripts["verify:receipt"]).toBe(
    "bun run src/cli/index.ts verify-receipt",
  );
  expect(pkg.scripts.preflight).toBe("bun run src/cli/index.ts preflight");
  expect(pkg.scripts["preflight:mcp"]).toBe(
    "bun run src/cli/index.ts preflight-mcp",
  );

  const verifyGate = readFileSync(
    join(repoRoot, "scripts/verify-gate.sh"),
    "utf8",
  );
  expect(verifyGate).toContain("bun scripts/domain-proof.ts");
  expect(verifyGate).toContain("verify-receipt");

  const githooksPrePush = readFileSync(
    join(repoRoot, ".githooks/pre-push"),
    "utf8",
  );
  expect(githooksPrePush).toContain("bun scripts/pre-push.ts");

  const mcpConfig = JSON.parse(
    readFileSync(join(repoRoot, ".mcp.json"), "utf8"),
  ) as { mcpServers: Record<string, { command: string; args: string[] }> };
  expect(mcpConfig.mcpServers["opencodex-preflight-mcp"]).toBeDefined();

  const systemPrompt = readFileSync(
    join(repoRoot, ".stitch/system-prompt.md"),
    "utf8",
  );
  expect(systemPrompt).toContain(
    "git diff --name-only $(git merge-base origin/main HEAD)...HEAD",
  );
  expect(systemPrompt).toContain("git status --porcelain");
  expect(systemPrompt).toContain("verify:gate");
  expect(systemPrompt).toContain("headRefOid");
  expect(systemPrompt).toContain(
    "ZERO `.github/workflows/**` edits in Stitch/autonomous-agent pushes",
  );
  expect(systemPrompt).toContain(
    "maintainer-authorized release-automation repair",
  );
  expect(systemPrompt).toContain("independent security review before push");
  expect(systemPrompt).toContain("limited to the reviewed diff");

  const preCommit = readFileSync(join(repoRoot, ".husky/pre-commit"), "utf8");
  expect(preCommit).toContain("bunx lint-staged");
  expect(preCommit).toContain("bun scripts/pre-commit.ts");
  expect(preCommit).not.toContain("bun run typecheck");
  expect(preCommit).not.toContain("bun run test");

  const prePush = readFileSync(join(repoRoot, ".husky/pre-push"), "utf8");
  expect(prePush).toContain("bun scripts/pre-push.ts");
  expect(prePush).not.toContain("bun run prepush");

  const contributing = readFileSync(join(repoRoot, "CONTRIBUTING.md"), "utf8");
  expect(contributing).toContain("Husky");
  expect(contributing).toContain("lint-staged");
  expect(contributing).toContain("verify:gate");
  expect(contributing).toContain("HEAD^{tree}");

  const docsContributing = readFileSync(
    join(repoRoot, "docs-site/src/content/docs/contributing.md"),
    "utf8",
  );
  expect(docsContributing).toContain("Husky");
  expect(docsContributing).toContain("lint-staged");
  expect(docsContributing).toContain("verify:gate");
  expect(docsContributing).toContain("40-minute limit");

  const setupHooks = readFileSync(
    join(repoRoot, "scripts/setup-hooks.ts"),
    "utf8",
  );
  expect(setupHooks).toContain("process.execPath");
  expect(setupHooks).toContain('"x", "husky"');
  expect(setupHooks).not.toContain("shell: true");
  expect(setupHooks).not.toContain('"bunx"');
});

test("pre-push enforces fail-closed timeout and error reporting", () => {
  expect(PREPUSH_TIMEOUT_MS).toBe(40 * 60 * 1_000);
  expect(
    prePushFailureMessage({ code: "ETIMEDOUT", message: "timed out" }),
  ).toContain("verification timed out after 40 minutes");
  expect(
    prePushFailureMessage({ code: "ENOENT", message: "bun not found" }),
  ).toBe("pre-push: could not start verification: bun not found");

  const prePushScript = readFileSync(
    join(repoRoot, "scripts/pre-push.ts"),
    "utf8",
  );
  expect(prePushScript).toContain("timeout: PREPUSH_TIMEOUT_MS");
  expect(prePushScript).toContain("prePushFailureMessage(result.error)");
  expect(prePushScript).toContain("orphaned child processes");
  expect(prePushScript).not.toContain("OCX_RUN_LOCAL_PREPUSH");
});

test("prepare-hooks skips outside git checkouts and fails closed inside git checkouts", () => {
  const skipped = runPrepareHooks({
    repoRoot: "/tmp/non-git-tarball",
    execFileSyncFn: (() => {
      throw new Error("not a git repository");
    }) as unknown as typeof import("node:child_process").execFileSync,
    existsSyncFn: () => false,
  });
  expect(skipped).toBe("skipped");

  expect(() =>
    runPrepareHooks({
      repoRoot: "/tmp/broken-git-repo",
      execFileSyncFn: (() => {
        throw new Error("git failed");
      }) as unknown as typeof import("node:child_process").execFileSync,
      existsSyncFn: (path) => String(path).endsWith(".git"),
    }),
  ).toThrow("git failed");

  expect(() =>
    runPrepareHooks({
      repoRoot: "/tmp/git-repo-no-husky",
      execFileSyncFn: (() =>
        Buffer.from(
          ".git\n",
        )) as unknown as typeof import("node:child_process").execFileSync,
      existsSyncFn: () => false,
    }),
  ).toThrow("husky binary not found");

  const calls: [string, readonly string[]][] = [];
  const installed = runPrepareHooks({
    repoRoot: "/tmp/valid-git-repo",
    huskyBin: "/tmp/valid-git-repo/node_modules/husky/bin.js",
    execFileSyncFn: ((cmd: string, args: readonly string[]) => {
      calls.push([cmd, args]);
      return Buffer.from("");
    }) as unknown as typeof import("node:child_process").execFileSync,
    existsSyncFn: () => true,
  });
  expect(installed).toBe("installed");
  expect(calls).toEqual([
    ["git", ["rev-parse", "--git-dir"]],
    [process.execPath, ["/tmp/valid-git-repo/node_modules/husky/bin.js"]],
  ]);
});
