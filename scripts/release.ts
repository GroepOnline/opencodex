#!/usr/bin/env bun
/**
 * Release helper (jawcode-style, single package). Not shipped in the npm tarball.
 *
 * Usage:
 *   bun scripts/release.ts [<version>|--minor|--major] [--tag latest|preview] [--publish]
 *       The trusted release train may split verification with --preflight-only and
 *       --verified-preflight plus --prepare-only so repo-controlled tests, hooks, and version-commit tooling never see the write token.
 *       Without a version, the current package.json version is bumped (patch by
 *       default; --minor/--major for bigger bumps; a -preview.N version bumps its
 *       preview number). Preflight (clean tree + typecheck + tests + privacy scan)
 *       → bump package.json → protected PR + exact-head CI → merge → full CI → dispatch
 *       the Release workflow → watch it.
 *       Optional --linear 1GR-123 links the release commit to Linear.
 *       The version bump PR/merge is real; the Release workflow publish step is dry-run by default.
 *       Pass --publish to publish.
 *   bun scripts/release.ts watch
 *       Watch the most recent Release run.
 *
 * Example:  bun scripts/release.ts              # auto-bump patch (1.0.0 → 1.0.1)
 *           bun scripts/release.ts --minor      # auto-bump minor (1.0.0 → 1.1.0)
 *           bun scripts/release.ts 0.1.0 --publish  # explicit version, actually publish 0.1.0
 *           bun scripts/release.ts 1.0.1 --linear 1GR-123 # link release evidence to Linear
 *
 * Requires: gh CLI (authed). Publishing runs through the Release workflow (Trusted
 *           Publishing with an NPM_TOKEN fallback and a provenance caveat; see RELEASE_PROCESS.md).
 */
import { $ } from "bun";
import { isReleaseTrainWorkflowContext } from "./release-train-context";
import { landReleasePullRequest } from "./release-pr";

const args = process.argv.slice(2);
interface GhRun {
  conclusion: string | null;
  event?: string;
  createdAt?: string;
  databaseId: number;
  headSha: string;
  status: string;
  url: string;
}

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const CI_WORKFLOW = "ci.yml";
const SERVICE_WORKFLOW = "service-lifecycle.yml";
const CI_WAIT_TIMEOUT_MS = 45 * 60 * 1000;
const CI_POLL_MS = 10 * 1000;
const RELEASE_DISPATCH_CLOCK_SKEW_MS = 5_000;

async function runQuiet(
  command: string[],
  input?: string,
): Promise<CommandResult> {
  const proc = Bun.spawn(command, {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "pipe",
  });
  if (input !== undefined) proc.stdin.write(input);
  proc.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

/**
 * Reads and returns the package name from `package.json`.
 *
 * Exits the process if the file cannot be read, parsed, or does not contain a valid name.
 *
 * @returns The package name
 */
async function readPackageName(): Promise<string> {
  try {
    const pkg = JSON.parse(await Bun.file("package.json").text()) as {
      name?: unknown;
    };
    if (typeof pkg.name !== "string" || !pkg.name) {
      console.error("✗ package.json is missing a valid name");
      process.exit(1);
    }
    return pkg.name;
  } catch (error) {
    console.error(
      `✗ failed to read package.json: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

/**
 * Reads and validates the package version from `package.json`.
 *
 * @returns The package version string
 */
async function readPackageVersion(): Promise<string> {
  try {
    const pkg = JSON.parse(await Bun.file("package.json").text()) as {
      version?: unknown;
    };
    if (
      typeof pkg.version !== "string" ||
      !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(-[\w.]+)?$/.test(
        pkg.version,
      )
    ) {
      console.error(
        `✗ package.json is missing a valid version (got ${JSON.stringify(pkg.version)})`,
      );
      process.exit(1);
    }
    return pkg.version;
  } catch (error) {
    console.error(
      `✗ failed to read package.json: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

/**
 * Calculates the next package version.
 *
 * @param current - The current stable or preview version
 * @param bump - The version segment to increment for stable versions
 * @returns The incremented preview version or the requested stable version
 */
function bumpVersion(
  current: string,
  bump: "patch" | "minor" | "major",
): string {
  const previewMatch = current.match(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-preview\.(0|[1-9]\d*)$/,
  );
  if (previewMatch) {
    return `${previewMatch[1]}.${previewMatch[2]}.${previewMatch[3]}-preview.${Number(previewMatch[4]) + 1}`;
  }
  const [major, minor, patch] = current.split("-")[0]!.split(".").map(Number);
  switch (bump) {
    case "major":
      return `${major + 1}.0.0`;
    case "minor":
      return `${major}.${minor + 1}.0`;
    case "patch":
    default:
      return `${major}.${minor}.${patch + 1}`;
  }
}

/**
 * Checks whether a package version exists in the npm registry.
 *
 * @param packageName - The npm package name
 * @param version - The package version to check
 * @returns `true` if the version exists, `false` if it is not found
 */
async function npmVersionExists(
  packageName: string,
  version: string,
): Promise<boolean> {
  const result = await runQuiet([
    "npm",
    "view",
    `${packageName}@${version}`,
    "version",
  ]);
  if (result.exitCode === 0) return true;

  const output = `${result.stdout}\n${result.stderr}`;
  if (output.includes("E404") || output.includes("No match found"))
    return false;

  console.error(`✗ failed to check npm version ${packageName}@${version}`);
  if (result.stderr) console.error(result.stderr);
  process.exit(1);
}

/**
 * Retrieves the commit SHA associated with a remote Git tag.
 *
 * @param tagName - The name of the tag to query
 * @returns The tag's commit SHA, or `null` if the tag does not exist remotely
 */
async function remoteTagSha(tagName: string): Promise<string | null> {
  const result = await runQuiet([
    "git",
    "ls-remote",
    "origin",
    `refs/tags/${tagName}`,
    `refs/tags/${tagName}^{}`,
  ]);
  if (result.exitCode !== 0) {
    console.error(`✗ failed to check remote tag ${tagName}`);
    if (result.stderr) console.error(result.stderr);
    process.exit(1);
  }

  const lines = result.stdout.split("\n").filter(Boolean);
  const peeled = lines.find((line) => line.endsWith(`refs/tags/${tagName}^{}`));
  const exact = lines.find((line) => line.endsWith(`refs/tags/${tagName}`));
  const selected = peeled ?? exact;
  return selected ? (selected.split(/\s+/)[0] ?? null) : null;
}

/**
 * Checks whether a GitHub Release exists for a tag.
 *
 * @param tagName - The Git tag associated with the release
 * @returns `true` if the release exists, `false` if it was not found
 */
async function githubReleaseExists(tagName: string): Promise<boolean> {
  const result = await runQuiet([
    "gh",
    "release",
    "view",
    tagName,
    "--json",
    "tagName",
  ]);
  if (result.exitCode === 0) return true;

  const output = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (output.includes("release not found") || output.includes("not found"))
    return false;

  console.error(`✗ failed to check GitHub Release ${tagName}`);
  if (result.stderr) console.error(result.stderr);
  process.exit(1);
}

/**
 * Ensures that a release version is unused across npm, the remote repository, and GitHub Releases.
 *
 * @param packageName - The npm package name to check
 * @param version - The release version to verify
 */
async function assertUnusedReleaseVersion(
  packageName: string,
  version: string,
): Promise<void> {
  const releaseTag = `v${version}`;
  const [npmUsed, tagSha, releaseUsed] = await Promise.all([
    npmVersionExists(packageName, version),
    remoteTagSha(releaseTag),
    githubReleaseExists(releaseTag),
  ]);

  const failures: string[] = [];
  if (npmUsed) failures.push(`- npm already has ${packageName}@${version}`);
  if (tagSha)
    failures.push(`- remote Git tag ${releaseTag} already exists at ${tagSha}`);
  if (releaseUsed)
    failures.push(`- GitHub Release ${releaseTag} already exists`);

  if (failures.length > 0) {
    console.error(
      `✗ release version ${version} is already partially or fully used:`,
    );
    console.error(failures.join("\n"));
    console.error(
      "Choose the next unused patch version, or make an explicit human decision to repair public metadata.",
    );
    process.exit(1);
  }
}

/**
 * Watches the most recent Release workflow run.
 *
 * Exits with an error if no Release workflow runs are found.
 */
async function watchLatest(): Promise<void> {
  const id = (
    await $`gh run list --workflow release.yml --limit 1 --json databaseId -q '.[0].databaseId'`.text()
  ).trim();
  if (!id) {
    console.error("No Release runs found yet.");
    process.exit(1);
  }
  await watchRun(id);
}

/**
 * Watches a Release workflow run until it completes.
 *
 * @param id - The workflow run identifier
 */
async function watchRun(id: string | number): Promise<void> {
  console.log(`→ watching Release run ${id}`);
  // Do not use `gh run watch`. It reprints every annotation on each poll, so
  // one OIDC fallback line in the child Release run looks like repeated
  // publish retries in this train log. Report status changes, then the
  // conclusion, once.
  const deadline = Date.now() + 150 * 60 * 1000;
  let previous = "";
  while (Date.now() < deadline) {
    const raw =
      await $`gh run view ${String(id)} --json conclusion,jobs,status,url`.text();
    const run = JSON.parse(raw) as {
      conclusion: string | null;
      jobs: { conclusion: string | null; name: string }[];
      status: string;
      url: string;
    };
    const summary = `${run.status}/${run.conclusion ?? "pending"}`;
    if (summary !== previous) {
      console.log(`→ Release run ${id} ${summary} ${run.url}`);
      previous = summary;
    }
    if (run.status === "completed") {
      if (run.conclusion === "success") return;
      const failed = run.jobs
        .filter(
          (job) =>
            job.conclusion !== null &&
            job.conclusion !== "success" &&
            job.conclusion !== "skipped",
        )
        .map((job) => `${job.name}=${job.conclusion}`)
        .join(", ");
      console.error(
        `✗ Release run ${id} ended ${run.conclusion ?? "unknown"}${failed ? `: ${failed}` : ""}`,
      );
      console.error(run.url);
      process.exit(1);
    }
    await Bun.sleep(10_000);
  }
  console.error(`✗ timed out watching Release run ${id}`);
  process.exit(1);
}

/**
 * Waits for the Release workflow run associated with a commit to become available.
 *
 * @param sha - The commit SHA associated with the workflow run
 * @param branch - The branch containing the commit
 * @param createdAfterIso - The earliest allowed workflow creation timestamp in ISO format
 * @returns The matching GitHub Actions workflow run
 */
async function waitForReleaseWorkflowRun(
  sha: string,
  branch: string,
  createdAfterIso: string,
): Promise<GhRun> {
  const deadline = Date.now() + 2 * 60 * 1000;
  let attempt = 1;
  while (Date.now() < deadline) {
    const raw =
      await $`gh run list --workflow release.yml --branch ${branch} --commit ${sha} --limit 20 --json createdAt,databaseId,headSha,status,url`.text();
    const runs = (JSON.parse(raw) as GhRun[])
      .filter((run) => run.headSha === sha)
      .filter((run) => !run.createdAt || run.createdAt >= createdAfterIso)
      .sort((a, b) =>
        String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")),
      );
    const run = runs[0];
    if (run) {
      console.log(`→ Release workflow run found: ${run.url}`);
      return run;
    }
    console.log(
      `→ waiting for dispatched Release run (${sha.slice(0, 7)}) attempt ${attempt}`,
    );
    attempt += 1;
    await Bun.sleep(5_000);
  }
  console.error(
    `✗ timed out waiting for dispatched Release workflow run on ${sha}`,
  );
  process.exit(1);
}

/**
 * Lists workflow runs for a commit, including only manually dispatched runs for the CI workflow.
 *
 * @param sha - The commit SHA to match.
 * @param workflow - The workflow whose runs to list.
 * @returns Workflow runs matching the commit and workflow criteria.
 */
async function listCiRuns(
  sha: string,
  workflow: string = CI_WORKFLOW,
): Promise<GhRun[]> {
  const raw =
    await $`gh run list --workflow ${workflow} --commit ${sha} --limit 20 --json conclusion,createdAt,databaseId,event,headSha,status,url`.text();
  const runs = JSON.parse(raw) as GhRun[];
  return runs
    .filter(
      (run) =>
        run.headSha === sha &&
        (workflow !== CI_WORKFLOW || run.event === "workflow_dispatch"),
    )
    .sort((left, right) => right.databaseId - left.databaseId);
}

async function workflowRunWatermark(
  sha: string,
  workflow: string = CI_WORKFLOW,
): Promise<number> {
  const runs = await listCiRuns(sha, workflow);
  return runs.reduce(
    (highest, run) =>
      Number.isSafeInteger(run.databaseId) && run.databaseId > highest
        ? run.databaseId
        : highest,
    0,
  );
}

/**
 * Waits for a CI workflow run to complete successfully.
 *
 * @param sha - The commit SHA to monitor
 * @param workflow - The workflow to monitor
 * @param label - The label used in status messages
 * @param createdAfterRunId - The pre-dispatch provider run-id watermark; only newer runs validate
 * @returns The successful workflow run
 */
async function waitForSuccessfulCi(
  sha: string,
  workflow: string = CI_WORKFLOW,
  label = "Cross-platform CI",
  createdAfterRunId?: number,
): Promise<GhRun> {
  const deadline = Date.now() + CI_WAIT_TIMEOUT_MS;
  let attempt = 1;
  while (Date.now() < deadline) {
    const runs = (await listCiRuns(sha, workflow)).filter((run) => {
      if (createdAfterRunId === undefined) return true;
      return run.databaseId > createdAfterRunId;
    });
    const latest = runs[0];
    if (latest?.status === "completed" && latest.conclusion === "success") {
      console.log(`→ ${label} passed: ${latest.url}`);
      return latest;
    }

    if (
      latest?.status === "completed" &&
      latest.conclusion &&
      latest.conclusion !== "success"
    ) {
      console.error(`✗ ${label} failed for ${sha}: ${latest.url}`);
      process.exit(1);
    }

    const state =
      runs.length > 0
        ? runs
            .map(
              (run) =>
                `${run.status}${run.conclusion ? `/${run.conclusion}` : ""}`,
            )
            .join(", ")
        : "not started yet";
    console.log(
      `→ waiting for ${label} (${sha.slice(0, 7)}) attempt ${attempt}: ${state}`,
    );
    attempt += 1;
    await Bun.sleep(CI_POLL_MS);
  }

  console.error(`✗ timed out waiting for ${label} on ${sha}`);
  process.exit(1);
}

async function _remoteMainSha(): Promise<string> {
  const out = (await $`git ls-remote origin refs/heads/main`.text()).trim();
  const [sha] = out.split(/\s+/);
  if (!sha) {
    console.error("✗ could not resolve origin/main");
    process.exit(1);
  }
  return sha;
}

/**
 * Resolves the current commit at the remote branch.
 *
 * @param branch - The branch name on `origin`
 * @returns The commit SHA at the remote branch
 */
async function remoteBranchHead(branch: string): Promise<string> {
  const out = (
    await $`git ls-remote origin refs/heads/${branch}`.text()
  ).trim();
  const [sha] = out.split(/\s+/);
  if (!sha) {
    console.error(`✗ could not resolve origin/${branch}`);
    process.exit(1);
  }
  return sha;
}

if (args[0] === "watch") {
  await watchLatest();
  process.exit(0);
}

const explicitVersion =
  args[0] && !args[0].startsWith("--") ? args[0] : undefined;
if (
  explicitVersion &&
  !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(-[\w.]+)?$/.test(
    explicitVersion,
  )
) {
  console.error(`Invalid version: ${explicitVersion}`);
  process.exit(1);
}
let version = explicitVersion;
const dryRun = !args.includes("--publish");
const resume = args.includes("--resume");
const preflightOnly = args.includes("--preflight-only");
const verifiedPreflight = args.includes("--verified-preflight");
const prepareOnly = args.includes("--prepare-only");
if (resume && (args.includes("--minor") || args.includes("--major"))) {
  console.error("--resume cannot be combined with --minor or --major.");
  process.exit(1);
}
if (preflightOnly && verifiedPreflight) {
  console.error(
    "--preflight-only cannot be combined with --verified-preflight.",
  );
  process.exit(1);
}
if (preflightOnly && args.includes("--publish")) {
  console.error("--preflight-only never publishes; omit --publish.");
  process.exit(1);
}
if (
  prepareOnly &&
  (args.includes("--publish") || resume || preflightOnly || verifiedPreflight)
) {
  console.error(
    "--prepare-only cannot be combined with --publish, --resume, --preflight-only, or --verified-preflight.",
  );
  process.exit(1);
}
if (verifiedPreflight && (!args.includes("--publish") || !resume)) {
  console.error(
    "--verified-preflight is only valid with --resume in a trusted publish phase.",
  );
  process.exit(1);
}
if (
  (verifiedPreflight || prepareOnly) &&
  !isReleaseTrainWorkflowContext(process.env)
) {
  console.error(
    "--verified-preflight/--prepare-only are restricted to the trusted release-train workflow on main.",
  );
  process.exit(1);
}

if (!version) {
  const bump = args.includes("--minor")
    ? "minor"
    : args.includes("--major")
      ? "major"
      : "patch";
  const current = await readPackageVersion();
  version = resume ? current : bumpVersion(current, bump);
  console.log(
    resume
      ? `→ resuming release candidate ${version} on the current main SHA`
      : `→ no explicit version: bumping ${bump} → ${version}`,
  );
}
if (
  !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(-[\w.]+)?$/.test(version)
) {
  console.error(
    "Usage: bun scripts/release.ts [<version>|--minor|--major] [--resume] [--linear 1GR-123] [--tag latest|preview] [--publish] [--preflight-only|--prepare-only|--verified-preflight]\n       bun scripts/release.ts watch",
  );
  process.exit(1);
}
const linearFlagIndex = args.indexOf("--linear");
const linearIssue =
  linearFlagIndex === -1 ? undefined : args[linearFlagIndex + 1];
if (
  linearFlagIndex !== -1 &&
  (!linearIssue || !/^(?:1GR|GRO|CHE)-\d+$/.test(linearIssue))
) {
  console.error(
    "Linear issue must use a 1GR-123, GRO-123, or CHE-123 identifier.",
  );
  process.exit(1);
}

// 1. Preflight — every release runs from main (release.yml rejects any other ref),
// and local verification must pass. Stable versions publish to the `latest` dist-tag,
// prereleases to `preview`; the only supported prerelease shape is X.Y.Z-preview.N,
// which is what the update client and the release-notes helper recognize.
const branch = (await $`git rev-parse --abbrev-ref HEAD`.text()).trim();
const releaseBranch = "main";
const isPrerelease = version.includes("-");
const expectedTag = isPrerelease ? "preview" : "latest";
const tag = args.includes("--tag")
  ? (args[args.indexOf("--tag") + 1] ?? expectedTag)
  : expectedTag;
if (tag !== expectedTag) {
  const kind = isPrerelease ? "Pre-release" : "Stable";
  console.error(
    `Release tag mismatch: ${kind} versions must use npm dist-tag '${expectedTag}' (got '${tag}').`,
  );
  process.exit(1);
}
if (
  isPrerelease &&
  !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-preview\.(?:0|[1-9]\d*)$/.test(
    version,
  )
) {
  console.error(
    `Pre-release versions must be X.Y.Z-preview.N (got ${version}).`,
  );
  process.exit(1);
}
if (branch !== releaseBranch) {
  console.error(`✗ must be on ${releaseBranch} (currently ${branch}).`);
  process.exit(1);
}
if ((await $`git status --porcelain`.text()).trim()) {
  console.error("✗ working tree not clean — commit or stash first.");
  process.exit(1);
}
const packageName = await readPackageName();
if (
  !(preflightOnly || prepareOnly) ||
  process.env.GH_TOKEN ||
  process.env.GITHUB_TOKEN
) {
  console.log(`→ release metadata preflight (${packageName}@${version})`);
  await assertUnusedReleaseVersion(packageName, version);
} else {
  console.log(
    "→ release metadata preflight deferred to the authenticated publish phase",
  );
}
if (resume && (await readPackageVersion()) !== version) {
  console.error(`✗ --resume requires package.json to match ${version}`);
  process.exit(1);
}
if (verifiedPreflight || prepareOnly) {
  console.log(
    "→ using release-train preflight completed without write-token exposure",
  );
} else {
  console.log("→ typecheck");
  await $`bun x tsc --noEmit`;
  console.log("→ test suite");
  // Use the canonical `bun run test` (scripts/test.ts): it isolates HOME/OPENCODEX_HOME/
  // CODEX_HOME so the preflight cannot touch the operator's live proxy/codex state, and it
  // hard-kills a wedged isolate after 7 minutes and retries once. A raw `bun test --isolate`
  // has no kill boundary, so one known-flaky wedge (codex-shim lock handshake, live-checkout
  // git probe) hangs the release preflight forever at ~100% CPU.
  await $`bun run test`;
  console.log("→ privacy scan");
  await $`bun run privacy:scan`;
}
if (preflightOnly) {
  console.log("✓ release preflight complete");
  process.exit(0);
}

// 2/3. Prepare a mechanical bump; unmerged candidates land through a protected PR.
let releaseSha: string;
if (resume) {
  releaseSha = (await $`git rev-parse HEAD`.text()).trim();
  console.log(`→ resuming ${version} at ${releaseSha} (no version bump)`);
} else {
  console.log(`→ bump package.json → ${version}`);
  await $`npm version ${version} --no-git-tag-version --ignore-scripts`;
  await $`git add package.json`;
  const releaseRunId = process.env.GITHUB_RUN_ID || `local-release-${version}`;
  const releaseCommitMessage = `release: v${version}${linearIssue ? ` (${linearIssue})` : ""}\n\nAgent: OpenCodex release helper\nLinear: ${linearIssue?.startsWith("1GR-") ? linearIssue : "NONE"}\nRun-Id: ${releaseRunId}`;
  await $`git commit -m ${releaseCommitMessage}`;
  releaseSha = (await $`git rev-parse HEAD`.text()).trim();
  if (prepareOnly) {
    console.log(`✓ prepared release commit ${releaseSha} without pushing`);
    process.exit(0);
  }
}
const liveOriginBeforePush = await remoteBranchHead(branch);
if (liveOriginBeforePush === releaseSha) {
  console.log(
    `→ origin ${branch} already at ${releaseSha}; skipping redundant push`,
  );
} else {
  try {
    releaseSha = await landReleasePullRequest({
      version,
      releaseSha,
      run: runQuiet,
      readCiRunWatermark: (sha) => workflowRunWatermark(sha, CI_WORKFLOW),
      waitForCi: (sha, createdAfterRunId) =>
        waitForSuccessfulCi(
          sha,
          CI_WORKFLOW,
          "Cross-platform CI",
          createdAfterRunId,
        ),
      // Only the trusted train pays the bounded provider-admission propagation
      // delay; local dry-run/fixture failures must surface immediately.
      sleep: verifiedPreflight ? Bun.sleep : async () => {},
    });
    console.log(`→ protected release pull request merged at ${releaseSha}`);
  } catch (error) {
    console.error(
      `✗ ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
// 4. Manual CI covers every OS; push CI is intentionally Linux-only.
const ciRunWatermark = await workflowRunWatermark(releaseSha, CI_WORKFLOW);
await $`gh workflow run ${CI_WORKFLOW} --ref ${branch}`;
console.log(`→ wait for Cross-platform CI (${releaseSha})`);
await waitForSuccessfulCi(
  releaseSha,
  CI_WORKFLOW,
  "Cross-platform CI",
  ciRunWatermark,
);

// Token-authored version bumps cannot start push-triggered workflows.
// Dispatch service CI explicitly on the exact release SHA.
const serviceRunWatermark = await workflowRunWatermark(
  releaseSha,
  SERVICE_WORKFLOW,
);
await $`gh workflow run ${SERVICE_WORKFLOW} --ref ${branch}`;
console.log(`→ wait for Service lifecycle (${releaseSha})`);
await waitForSuccessfulCi(
  releaseSha,
  SERVICE_WORKFLOW,
  "Service lifecycle",
  serviceRunWatermark,
);

// Live-remote guard: re-read the actual remote head over the network immediately
// before dispatch. The local remote-tracking ref can be minutes stale, and the
// workflow_dispatch below resolves a mutable branch — so this is the last chance
// to refuse publishing an unaudited newer commit.
const liveOriginSha = await remoteBranchHead(branch);
if (liveOriginSha !== releaseSha) {
  console.error(
    `✗ origin/${branch} moved while waiting for CI (${liveOriginSha} != ${releaseSha}); aborting release dispatch.`,
  );
  process.exit(1);
}

console.log(`→ dispatch Release (tag=${tag}, dry-run=${dryRun})`);
const dispatchStartedAt = new Date(
  Date.now() - RELEASE_DISPATCH_CLOCK_SKEW_MS,
).toISOString();
await $`gh workflow run release.yml --ref ${branch} -f version=${version} -f tag=${tag} -f expected-sha=${releaseSha} -f dry-run=${String(dryRun)}`;

// 5. Watch it.
const releaseRun = await waitForReleaseWorkflowRun(
  releaseSha,
  branch,
  dispatchStartedAt,
);
await watchRun(releaseRun.databaseId);
console.log(
  dryRun
    ? "\n✓ Dry run complete. Re-run with --publish to publish for real."
    : "\n✓ Published. Try:  npm install -g @groeponline/opencodex",
);
