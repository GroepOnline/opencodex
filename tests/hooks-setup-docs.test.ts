import { expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PREPUSH_TIMEOUT_MS, prePushFailureMessage } from "../scripts/pre-push";

const repoRoot = join(import.meta.dirname, "..");

test("husky hook wiring and verify:gate are committed and documented", () => {
  const pkg = JSON.parse(
    readFileSync(join(repoRoot, "package.json"), "utf8"),
  ) as {
    scripts: Record<string, string>;
  };
  expect(pkg.scripts.prepare).toBe(
    `bun -e "const fs=require('node:fs'),cp=require('node:child_process');if(!fs.existsSync('.git'))process.exit(0);const r=cp.spawnSync('husky',{stdio:'inherit',shell:process.platform==='win32'});if(r.error){console.error(r.error.message);process.exit(1);}process.exit(r.status??1);"`,
  );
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

test("prepare script skips cleanly outside git repos and fails closed when husky fails inside a git repo", () => {
  const pkg = JSON.parse(
    readFileSync(join(repoRoot, "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  const prepareCmd = pkg.scripts.prepare!;
  const noGitDir = mkdtempSync(join(tmpdir(), "ocx-prepare-no-git-"));
  const gitDir = mkdtempSync(join(tmpdir(), "ocx-prepare-git-"));
  try {
    const isWindows = process.platform === "win32";
    const baseEnv = isWindows
      ? {
          SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
          COMSPEC: process.env.COMSPEC ?? "C:\\Windows\\System32\\cmd.exe",
        }
      : {};
    const systemPath = isWindows
      ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32`
      : "/usr/bin:/bin";

    const prepareScript = prepareCmd.match(/^bun -e "([\s\S]*)"$/)?.[1];
    expect(prepareScript).toBeTruthy();
    const shellArgs = isWindows
      ? [process.execPath, "-e", prepareScript!]
      : ["/bin/sh", "-c", prepareCmd];

    const bunBinDir = join(repoRoot, "node_modules/.bin");
    const outsideGit = Bun.spawnSync(shellArgs, {
      cwd: noGitDir,
      env: {
        ...process.env,
        PATH: `${bunBinDir}${delimiter}${process.env.PATH ?? ""}`,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(outsideGit.exitCode).toBe(0);

    mkdirSync(join(gitDir, ".git"));
    // Create an isolated bin dir containing only the running bun binary
    // (excluding husky) so `bun` is guaranteed to run and `husky` spawn fails inside a git dir.
    const bunOnlyBinDir = join(gitDir, "bun-only-bin");
    mkdirSync(bunOnlyBinDir);
    const bunLink = join(bunOnlyBinDir, isWindows ? "bun.exe" : "bun");
    if (isWindows) {
      copyFileSync(process.execPath, bunLink);
    } else {
      symlinkSync(process.execPath, bunLink);
    }
    const insideGitMissingHusky = Bun.spawnSync(shellArgs, {
      cwd: gitDir,
      env: {
        ...baseEnv,
        // Keep host system directories out of PATH so a globally installed
        // husky cannot satisfy this negative test.
        PATH: isWindows
          ? `${bunOnlyBinDir}${delimiter}${systemPath}`
          : bunOnlyBinDir,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(insideGitMissingHusky.exitCode).not.toBe(0);
    expect(insideGitMissingHusky.stderr.toString()).toMatch(
      /husky|ENOENT|not recognized|not found/i,
    );

    // A failing husky binary must propagate its exact non-zero exit status and stderr.
    const stubBinDir = join(gitDir, "stub-bin");
    mkdirSync(stubBinDir);
    if (isWindows) {
      writeFileSync(
        join(stubBinDir, "husky.cmd"),
        "@echo off\r\necho stub-husky-failed 1>&2\r\nexit /b 42\r\n",
        "utf8",
      );
    } else {
      const stubHusky = join(stubBinDir, "husky");
      writeFileSync(
        stubHusky,
        "#!/bin/sh\necho 'stub-husky-failed' >&2\nexit 42\n",
        "utf8",
      );
      chmodSync(stubHusky, 0o755);
    }
    const insideGitFailingHusky = Bun.spawnSync(shellArgs, {
      cwd: gitDir,
      env: {
        ...baseEnv,
        PATH: isWindows
          ? `${stubBinDir}${delimiter}${bunOnlyBinDir}${delimiter}${systemPath}`
          : `${stubBinDir}${delimiter}${bunOnlyBinDir}`,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(insideGitFailingHusky.exitCode).toBe(42);
    expect(insideGitFailingHusky.stderr.toString()).toContain(
      "stub-husky-failed",
    );
  } finally {
    rmSync(noGitDir, { recursive: true, force: true });
    rmSync(gitDir, { recursive: true, force: true });
  }
});
