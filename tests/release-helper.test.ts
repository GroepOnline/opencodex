import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

setDefaultTimeout(30_000);

const repoRoot = dirname(
  fileURLToPath(new URL("../package.json", import.meta.url)),
);
const releaseScriptPath = join(repoRoot, "scripts", "release.ts");
const currentPackageVersion = (
  JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    version: string;
  }
).version;
const fixtureCommandNames = ["bun", "gh", "git", "npm"] as const;
let nativeFixtureDir: string | null = null;

interface LoggedCall {
  args: string[];
  name: string;
  input?: Record<string, unknown>;
}

interface ReleaseScenario {
  extraArgs?: string[];
  fullCiFails?: boolean;
  isNativePrCiApprovalRequired?: boolean;
  freshCiFailsAfterStaleSuccess?: boolean;
  denyPrCreate?: boolean;
  denyPrMerge?: boolean;
  publish?: boolean;
  trustedReleaseTrain?: boolean;
  branch?: string;
  headSha?: string;
  linearIssue?: string;
  remoteHeadSha?: string;
  remoteHeadShaAfterCi?: string;
  initialPullStates?: Array<"open" | "closed">;
  privacyExitCode?: number;
  testExitCode?: number;
  typecheckExitCode?: number;
}

function writeExecutable(path: string, contents: string): void {
  writeFileSync(path, contents, "utf8");
  chmodSync(path, 0o755);
}

beforeAll(() => {
  if (process.platform !== "win32") return;
  nativeFixtureDir = mkdtempSync(join(tmpdir(), "ocx-release-helper-native-"));
  for (const name of fixtureCommandNames) {
    const sourcePath = join(nativeFixtureDir, `${name}.js`);
    const executablePath = join(nativeFixtureDir, `${name}.exe`);
    writeFileSync(sourcePath, shimProgramSource(name), "utf8");
    const compiled = spawnSync(
      process.execPath,
      ["build", sourcePath, "--compile", "--outfile", executablePath],
      { encoding: "utf8" },
    );
    if (compiled.status !== 0) {
      throw new Error(
        `failed to compile ${name} release fixture: ${compiled.stderr}`,
      );
    }
  }
}, 120_000);

afterAll(() => {
  if (nativeFixtureDir)
    rmSync(nativeFixtureDir, { recursive: true, force: true });
  nativeFixtureDir = null;
});

function shimProgramSource(name: "bun" | "gh" | "git" | "npm"): string {
  if (name === "bun") {
    return `import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_RELEASE_LOG, JSON.stringify({ name: "bun", args }) + "\\n");

const exitCode =
  args[0] === "x" && args[1] === "tsc" ? Number(process.env.FAKE_BUN_TSC_EXIT_CODE ?? "0")
  : args.length === 2 && args[0] === "run" && args[1] === "test" ? Number(process.env.FAKE_BUN_TEST_EXIT_CODE ?? "0")
  : args[0] === "run" && args[1] === "privacy:scan" ? Number(process.env.FAKE_BUN_PRIVACY_EXIT_CODE ?? "0")
  : 0;

if (exitCode !== 0) {
  console.error(\`fake bun failure: \${args.join(" ")}\`);
}

process.exit(exitCode);
`;
  }

  if (name === "git") {
    return `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_RELEASE_LOG, JSON.stringify({ name: "git", args }) + "\\n");

const initialHead = process.env.FAKE_GIT_HEAD_SHA;
const baseSha = process.env.FAKE_GIT_REMOTE_HEAD_SHA;
const mergedSha = "4".repeat(40);
const treeSha = "a".repeat(40);
const statePath = process.env.FAKE_GIT_STATE;
const readState = () => {
  if (!existsSync(statePath)) return {};
  return JSON.parse(readFileSync(statePath, "utf8"));
};
const writeState = (state) => writeFileSync(statePath, JSON.stringify(state), "utf8");
const stdout = (text) => process.stdout.write(text);
const state = readState();

if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
  stdout((process.env.FAKE_GIT_BRANCH || "main") + "\\n");
} else if (args[0] === "symbolic-ref") {
  stdout("refs/heads/main\\n");
} else if (args[0] === "status") {
  stdout((process.env.FAKE_GIT_STATUS || "") + "\\n");
} else if (args[0] === "ls-remote") {
  const ref = args.find((value) => value.startsWith("refs/heads/"));
  if (ref) {
    const sha = ref === "refs/heads/main"
      ? (state.mainCi && process.env.FAKE_GIT_REMOTE_HEAD_SHA_AFTER_CI) || state.mainSha || baseSha
      : ref === "refs/heads/" + state.topicBranch ? state.topicSha : "";
    if (sha) stdout(sha + "\\t" + ref + "\\n");
  }
} else if (args[0] === "push") {
  const [sha, ref] = args[2].split(":");
  if (!ref?.startsWith("refs/heads/release/v") || args.includes("--force")) {
    throw new Error("fixture rejects direct main or force push");
  }
  state.topicSha = sha;
  state.topicBranch = ref.slice("refs/heads/".length);
  writeState(state);
} else if (args[0] === "add" || args[0] === "commit" || args[0] === "fetch") {
  // The fixture records the real caller's mutations without changing this checkout.
} else if (args[0] === "rev-parse" && args[1] === "HEAD") {
  stdout((state.head || initialHead) + "\\n");
} else if (args[0] === "rev-parse" && args[1].endsWith("^{tree}")) {
  stdout(treeSha + "\\n");
} else if (args[0] === "rev-parse" && args[1].startsWith("origin/")) {
  stdout((state.mainSha || baseSha) + "\\n");
} else if (args[0] === "rev-list") {
  const sha = args.at(-1);
  stdout((sha === mergedSha ? [sha, baseSha, state.topicSha] : [sha, baseSha]).join(" ") + "\\n");
} else if (args[0] === "diff") {
  stdout(args[1] === "--summary" ? "" : "package.json\\n");
} else if (args[0] === "show") {
  const sha = args[1].split(":")[0];
  stdout(JSON.stringify({ name: "@groeponline/opencodex", version: sha === baseSha ? "0.0.0" : process.env.FAKE_RELEASE_VERSION }));
} else if (args[0] === "update-ref") {
  if (args[1] !== "refs/heads/main" || args[2] !== mergedSha || args[3] !== (state.head || initialHead)) {
    throw new Error("fixture rejected unexpected local ref update");
  }
  state.head = args[2];
  writeState(state);
} else {
  console.error("unexpected git args: " + args.join(" "));
  process.exit(1);
}
`;
  }

  if (name === "npm") {
    return `import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_RELEASE_LOG, JSON.stringify({ name: "npm", args }) + "\\n");

if (args[0] === "view") {
  console.error("npm ERR! code E404");
  process.exit(1);
}

if (args[0] === "version") {
  process.exit(0);
}

console.error(\`unexpected npm args: \${args.join(" ")}\`);
process.exit(1);
`;
  }

  return `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const input = args.includes("--input") ? JSON.parse(readFileSync(0, "utf8")) : undefined;
appendFileSync(process.env.FAKE_RELEASE_LOG, JSON.stringify({ name: "gh", args, ...(input ? { input } : {}) }) + "\\n");

const initialHead = process.env.FAKE_GIT_HEAD_SHA;
const baseSha = process.env.FAKE_GIT_REMOTE_HEAD_SHA;
const mergedSha = "4".repeat(40);
const treeSha = "a".repeat(40);
const statePath = process.env.FAKE_GIT_STATE;
const readState = () => {
  if (!existsSync(statePath)) return {};
  return JSON.parse(readFileSync(statePath, "utf8"));
};
const writeState = (state) => writeFileSync(statePath, JSON.stringify(state), "utf8");
const stdout = (text) => process.stdout.write(text);
const state = readState();

const headSha = args.includes("--commit") ? args[args.indexOf("--commit") + 1] : state.head || initialHead;
const pull = () => ({
  number: 42, state: "open", draft: false,
  head: { sha: state.topicSha, ref: state.topicBranch, repo: { full_name: "GroepOnline/opencodex" } },
  base: { sha: baseSha, ref: "main", repo: { full_name: "GroepOnline/opencodex" } },
});

if (args[0] === "release" && args[1] === "view") {
  console.error("release not found");
  process.exit(1);
}
if (args[0] === "repo" && args[1] === "view") {
  stdout("GroepOnline/opencodex\\n");
  process.exit(0);
}
if (args[0] === "api") {
  const method = args[2];
  const path = args[3];
  if (method === "GET" && path.includes("/actions/workflows/ci.yml/runs?")) {
    const query = new URLSearchParams(path.split("?")[1]);
    if (query.get("event") !== "pull_request" ||
        query.get("head_sha") !== state.topicSha ||
        query.get("branch") !== state.topicBranch) {
      throw new Error("fixture requires native PR CI for the exact topic head");
    }
    const approvalRequired = process.env.FAKE_NATIVE_PR_CI_REQUIRES_APPROVAL === "1";
    stdout(JSON.stringify({ workflow_runs: [{
      id: 501, event: "pull_request", head_sha: state.topicSha,
      head_branch: state.topicBranch,
      head_repository: { full_name: "GroepOnline/opencodex" },
      status: "completed", conclusion: approvalRequired ? "action_required" : "success",
    }] }));
  } else if (method === "GET" && path.includes("?state=open")) {
    stdout("[]");
  } else if (method === "GET" && path.includes("?state=all")) {
    const pulls = (state.pulls ?? []).map((item, index) => ({
      ...pull(),
      number: item.number ?? 100 + index,
      state: item.state,
    }));
    stdout(JSON.stringify(pulls));
  } else if (method === "POST" && path.endsWith("/pulls")) {
    if (process.env.FAKE_DENY_PR_CREATE === "1") {
      console.error("HTTP 403: GitHub Actions are not permitted to create or approve pull requests");
      process.exit(1);
    }
    state.pulls = [...(state.pulls ?? []), { ...pull(), number: 42, state: "open" }];
    writeState(state);
    stdout(JSON.stringify(pull()));
  } else if (method === "GET" && path.endsWith("/42")) {
    stdout(JSON.stringify(pull()));
  } else if (method === "PUT" && path.endsWith("/42/merge-async")) {
    if (process.env.FAKE_DENY_PR_MERGE === "1") {
      console.error("HTTP 405: protected merge denied");
      process.exit(1);
    }
    if (input.sha !== state.topicSha || input.merge_method !== "merge" || input.merge_action !== "direct_merge" || input.bypass_rules !== false) {
      throw new Error("fixture rejected unpinned or bypassing merge");
    }
    state.mainSha = mergedSha;
    writeState(state);
    stdout(JSON.stringify({ status: "merged", details: { message: "Pull request was merged.", sha: mergedSha } }));
  } else {
    throw new Error("unexpected gh api args: " + args.join(" "));
  }
  process.exit(0);
}
if (args[0] === "run" && args[1] === "list") {
  if (args.includes("ci.yml")) {
    if (headSha === (state.mainSha || baseSha)) {
      state.mainCi = true;
      writeState(state);
    }
    const freshCiFails =
      process.env.FAKE_FULL_CI_FAILS === "1" ||
      process.env.FAKE_FRESH_CI_FAILS_AFTER_STALE_SUCCESS === "1";
    const ciDispatchCount = state.ciDispatchCount ?? 0;
    const ciRuns = [
      { conclusion: "success", event: "push", createdAt: new Date(Date.now() - 2000).toISOString(), databaseId: 6, headSha, status: "completed", url: "https://example.test/linux-only" },
      { conclusion: "success", event: "workflow_dispatch", createdAt: new Date(Date.now() - 1000).toISOString(), databaseId: 7, headSha, status: "completed", url: "https://example.test/stale-ci" },
    ];
    for (let dispatch = 0; dispatch < ciDispatchCount; dispatch += 1) {
      ciRuns.push({
        conclusion: freshCiFails ? "failure" : "success",
        event: "workflow_dispatch",
        createdAt: new Date().toISOString(),
        databaseId: 8 + dispatch,
        headSha,
        status: "completed",
        url: "https://example.test/fresh-ci-" + (8 + dispatch),
      });
    }
    stdout(JSON.stringify(ciRuns));
    process.exit(0);
  }
  if (args.includes("service-lifecycle.yml")) {
    const serviceDispatchCount = state.serviceDispatchCount ?? 0;
    const serviceRuns = [
      { conclusion: "success", createdAt: new Date(Date.now() - 1000).toISOString(), databaseId: 8, headSha, status: "completed", url: "https://example.test/stale-service" },
    ];
    for (let dispatch = 0; dispatch < serviceDispatchCount; dispatch += 1) {
      serviceRuns.push({
        conclusion: "success",
        createdAt: new Date().toISOString(),
        databaseId: 9 + dispatch,
        headSha,
        status: "completed",
        url: "https://example.test/service-" + (9 + dispatch),
      });
    }
    stdout(JSON.stringify(serviceRuns));
    process.exit(0);
  }
  if (args.includes("release.yml")) {
    const releaseDispatchCount = state.releaseDispatchCount ?? 0;
    const releaseRuns = [
      { createdAt: new Date(Date.now() - 1000).toISOString(), databaseId: 9, headSha, status: "completed", url: "https://example.test/stale-release" },
    ];
    for (let dispatch = 0; dispatch < releaseDispatchCount; dispatch += 1) {
      releaseRuns.push({
        createdAt: new Date().toISOString(),
        databaseId: 10 + dispatch,
        headSha,
        status: "queued",
        url: "https://example.test/release-" + (10 + dispatch),
      });
    }
    stdout(JSON.stringify(releaseRuns));
    process.exit(0);
  }
}
if (args[0] === "workflow" && args[1] === "run") {
  if (args.includes("ci.yml")) {
    state.ciDispatchCount = (state.ciDispatchCount ?? 0) + 1;
  }
  if (args.includes("service-lifecycle.yml")) {
    state.serviceDispatchCount = (state.serviceDispatchCount ?? 0) + 1;
  }
  if (args.includes("release.yml")) {
    state.releaseDispatchCount = (state.releaseDispatchCount ?? 0) + 1;
  }
  writeState(state);
  process.exit(0);
}
if (args[0] === "run" && args[1] === "view") {
  stdout(JSON.stringify({
    conclusion: "success", jobs: [{ conclusion: "success", name: "publish" }],
    status: "completed", url: "https://example.test/release",
  }));
  process.exit(0);
}
console.error("unexpected gh args: " + args.join(" "));
process.exit(1);
`;
}

function installCommandShim(
  binDir: string,
  name: "bun" | "gh" | "git" | "npm",
): void {
  const jsPath = join(binDir, `${name}.js`);
  const launcherPath = join(binDir, name);

  if (process.platform === "win32") {
    // Bun 1.4 rejects valid peeled Git refs ending in `^{}` before a .cmd
    // shim can receive them. A native fixture executable bypasses cmd.exe so
    // the release helper still exercises its exact peeled-ref validation.
    if (!nativeFixtureDir)
      throw new Error("native release fixtures were not initialized");
    copyFileSync(join(nativeFixtureDir, `${name}.exe`), `${launcherPath}.exe`);
    return;
  }
  writeFileSync(jsPath, shimProgramSource(name), "utf8");
  writeExecutable(
    launcherPath,
    `#!${process.execPath}\nimport "./${name}.js";\n`,
  );
}

function readLoggedCalls(logPath: string): LoggedCall[] {
  const raw = readFileSync(logPath, "utf8").trim();
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedCall);
}

function findCallIndex(
  calls: LoggedCall[],
  name: string,
  matcher: (call: LoggedCall) => boolean,
): number {
  return calls.findIndex((call) => call.name === name && matcher(call));
}

function runRelease(version: string, scenario: ReleaseScenario = {}) {
  const shimDir = mkdtempSync(join(tmpdir(), "ocx-release-helper-"));
  const logPath = join(shimDir, "release-log.jsonl");
  writeFileSync(logPath, "", "utf8");

  for (const name of ["bun", "gh", "git", "npm"] as const) {
    installCommandShim(shimDir, name);
  }
  const statePath = join(shimDir, "git-state.json");
  if (scenario.initialPullStates) {
    writeFileSync(
      statePath,
      JSON.stringify({
        pulls: scenario.initialPullStates.map((state) => ({ state })),
      }),
      "utf8",
    );
  }

  const result = spawnSync(
    process.execPath,
    [
      releaseScriptPath,
      version,
      ...(scenario.linearIssue ? ["--linear", scenario.linearIssue] : []),
      ...(scenario.publish ? ["--publish"] : []),
      ...(scenario.extraArgs ?? []),
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        GH_TOKEN: "",
        GITHUB_TOKEN: "",
        PATH: `${shimDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
        FAKE_RELEASE_LOG: logPath,
        FAKE_GIT_STATE: statePath,
        FAKE_FULL_CI_FAILS: scenario.fullCiFails ? "1" : "0",
        FAKE_NATIVE_PR_CI_REQUIRES_APPROVAL: scenario.isNativePrCiApprovalRequired
          ? "1"
          : "0",
        FAKE_FRESH_CI_FAILS_AFTER_STALE_SUCCESS:
          scenario.freshCiFailsAfterStaleSuccess ? "1" : "0",
        FAKE_GIT_BRANCH: scenario.branch ?? "main",
        FAKE_GIT_HEAD_SHA: scenario.headSha ?? "2".repeat(40),
        FAKE_GIT_REMOTE_HEAD_SHA:
          scenario.remoteHeadSha ??
          (scenario.extraArgs?.includes("--resume")
            ? (scenario.headSha ?? "2".repeat(40))
            : "1".repeat(40)),
        FAKE_RELEASE_VERSION: version,
        FAKE_DENY_PR_CREATE: scenario.denyPrCreate ? "1" : "0",
        FAKE_DENY_PR_MERGE: scenario.denyPrMerge ? "1" : "0",
        ...(scenario.remoteHeadSha
          ? { FAKE_GIT_REMOTE_HEAD_SHA: scenario.remoteHeadSha }
          : {}),
        ...(scenario.remoteHeadShaAfterCi
          ? {
              FAKE_GIT_REMOTE_HEAD_SHA_AFTER_CI: scenario.remoteHeadShaAfterCi,
            }
          : {}),
        FAKE_BUN_TSC_EXIT_CODE: String(scenario.typecheckExitCode ?? 0),
        FAKE_BUN_TEST_EXIT_CODE: String(scenario.testExitCode ?? 0),
        FAKE_BUN_PRIVACY_EXIT_CODE: String(scenario.privacyExitCode ?? 0),
        ...(scenario.trustedReleaseTrain
          ? {
              GITHUB_ACTIONS: "true",
              GITHUB_EVENT_NAME: "push",
              GITHUB_REF: "refs/heads/main",
              GITHUB_REPOSITORY: "GroepOnline/opencodex",
              GITHUB_RUN_ID: "12345",
              GITHUB_WORKFLOW_REF:
                "GroepOnline/opencodex/.github/workflows/release-train.yml@refs/heads/main",
            }
          : {
              GITHUB_ACTIONS: "",
              GITHUB_EVENT_NAME: "",
              GITHUB_REF: "",
              GITHUB_REPOSITORY: "",
              GITHUB_RUN_ID: "",
              GITHUB_WORKFLOW_REF: "",
            }),
      },
      encoding: "utf8",
    },
  );

  const calls = readLoggedCalls(logPath);
  for (let attempt = 1; ; attempt += 1) {
    try {
      rmSync(shimDir, { recursive: true, force: true });
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable = code === "EBUSY" || code === "EPERM";
      if (!retryable || attempt >= 10) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  return { calls, result };
}

describe("release helper", () => {
  test("next mode never directly pushes main and verifies the actual merged SHA before release dispatch", () => {
    const { calls, result } = runRelease("9.9.9");
    expect(result.status).toBe(0);
    const pushes = calls.filter(
      (call) => call.name === "git" && call.args[0] === "push",
    );
    expect(pushes).toEqual([
      {
        name: "git",
        args: [
          "push",
          "origin",
          "2".repeat(40) + ":refs/heads/release/v9.9.9-111111111111",
        ],
      },
    ]);
    const createIndex = findCallIndex(calls, "gh", (call) =>
      call.args.includes("POST"),
    );
    const mergeIndex = findCallIndex(calls, "gh", (call) =>
      call.args.includes("PUT"),
    );
    const updateIndex = findCallIndex(
      calls,
      "git",
      (call) => call.args[0] === "update-ref",
    );
    expect(createIndex).toBeGreaterThanOrEqual(0);
    expect(calls[createIndex]!.input?.base).toBe("main");
    expect(calls[mergeIndex]!.input).toMatchObject({
      sha: "2".repeat(40),
      merge_method: "merge",
    });
    expect(updateIndex).toBeGreaterThan(mergeIndex);
    expect(calls[updateIndex]!.args).toEqual([
      "update-ref",
      "refs/heads/main",
      "4".repeat(40),
      "2".repeat(40),
    ]);
    const runs = calls.filter(
      (call) =>
        call.name === "gh" && call.args[0] === "run" && call.args[1] === "list",
    );
    expect(
      runs
        .filter((call) => call.args.includes("ci.yml"))
        .map((call) => call.args[call.args.indexOf("--commit") + 1]),
    ).toEqual(["2".repeat(40), "2".repeat(40), "4".repeat(40), "4".repeat(40)]);
    expect(
      runs.find((call) => call.args.includes("service-lifecycle.yml"))?.args,
    ).toContain("4".repeat(40));
    expect(
      calls.some((call) =>
        call.args.some((arg) => arg.includes("actions/permissions/workflow")),
      ),
    ).toBe(false);
  });

  test("native PR approval stops before supplemental CI, merge, or release dispatch", () => {
    const { calls, result } = runRelease("9.9.9", {
      isNativePrCiApprovalRequired: true,
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(
      "Approve workflows to run on https://github.com/GroepOnline/opencodex/pull/42",
    );
    expect(
      calls.some((call) => call.name === "gh" && call.args[0] === "workflow"),
    ).toBe(false);
    expect(
      calls.some((call) => call.name === "gh" && call.args.includes("PUT")),
    ).toBe(false);
  });

  test("one closed historical release PR does not block retrying the exact branch", () => {
    const { calls, result } = runRelease("9.9.9", {
      initialPullStates: ["closed"],
    });
    expect(result.status).toBe(0);
    expect(
      findCallIndex(calls, "gh", (call) => call.args.includes("POST")),
    ).toBeGreaterThanOrEqual(0);
  });

  test("multiple closed historical release PRs are not ambiguous", () => {
    const { calls, result } = runRelease("9.9.9", {
      initialPullStates: ["closed", "closed"],
    });
    expect(result.status).toBe(0);
    expect(
      findCallIndex(calls, "gh", (call) => call.args.includes("POST")),
    ).toBeGreaterThanOrEqual(0);
  });

  test.each(["denyPrCreate", "denyPrMerge"] as const)(
    "provider %s stops the helper before service verification, tag or publication",
    (failure) => {
      const { calls, result } = runRelease("9.9.9", { [failure]: true });
      expect(result.status).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(
        "GitHub rejected release pull-request",
      );
      expect(
        calls.filter((call) => call.name === "git" && call.args[0] === "push"),
      ).toEqual([
        {
          name: "git",
          args: [
            "push",
            "origin",
            "2".repeat(40) + ":refs/heads/release/v9.9.9-111111111111",
          ],
        },
      ]);
      expect(
        calls.some(
          (call) =>
            call.name === "gh" &&
            (call.args.includes("service-lifecycle.yml") ||
              call.args.includes("release.yml")),
        ),
      ).toBe(false);
      expect(
        calls.some(
          (call) => call.name === "git" && call.args[0] === "update-ref",
        ),
      ).toBe(false);
    },
  );

  test("already merged resume does not require pull-request creation policy", () => {
    const { calls, result } = runRelease(currentPackageVersion, {
      extraArgs: ["--resume", "--verified-preflight"],
      publish: true,
      trustedReleaseTrain: true,
      denyPrCreate: true,
    });
    expect(result.status).toBe(0);
    expect(
      calls.some((call) => call.name === "gh" && call.args[0] === "api"),
    ).toBe(false);
    expect(
      calls.some((call) => call.name === "git" && call.args[0] === "push"),
    ).toBe(false);
    expect(
      calls.some((call) =>
        call.args.includes("expected-sha=" + "2".repeat(40)),
      ),
    ).toBe(true);
  });

  test("version commits retain the current Linear namespace and deterministic agent trailers", () => {
    const { calls, result } = runRelease("9.9.9", { linearIssue: "1GR-1896" });
    expect(result.status).toBe(0);
    const commit = calls.find(
      (call) => call.name === "git" && call.args[0] === "commit",
    );
    expect(commit?.args[2]).toContain("release: v9.9.9 (1GR-1896)");
    expect(commit?.args[2]).toContain(
      "\nAgent: OpenCodex release helper\nLinear: 1GR-1896\nRun-Id: local-release-9.9.9",
    );
  });
  test("Linux-only success cannot hide a failed full-platform preflight", () => {
    const { calls, result } = runRelease("9.9.9", { fullCiFails: true });
    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toContain("Cross-platform CI failed");
    expect(
      findCallIndex(
        calls,
        "gh",
        (call) =>
          call.args[0] === "workflow" &&
          call.args[1] === "run" &&
          call.args.includes("release.yml"),
      ),
    ).toBe(-1);
  });
  test("preflight runs typecheck, test suite, and privacy scan before version bump on main dry-runs", () => {
    const { calls, result } = runRelease("9.9.9");

    expect(result.status).toBe(0);

    const typecheckIndex = findCallIndex(
      calls,
      "bun",
      (call) => call.args.join(" ") === "x tsc --noEmit",
    );
    const testIndex = findCallIndex(
      calls,
      "bun",
      (call) => call.args.join(" ") === "run test",
    );
    const privacyIndex = findCallIndex(
      calls,
      "bun",
      (call) => call.args.join(" ") === "run privacy:scan",
    );
    const versionIndex = findCallIndex(
      calls,
      "npm",
      (call) =>
        call.args.join(" ") ===
        "version 9.9.9 --no-git-tag-version --ignore-scripts",
    );
    const dispatchIndex = findCallIndex(
      calls,
      "gh",
      (call) =>
        call.args[0] === "workflow" &&
        call.args[1] === "run" &&
        call.args.includes("release.yml") &&
        call.args.includes("tag=latest") &&
        call.args.includes("dry-run=true"),
    );
    const tagLookupIndex = findCallIndex(
      calls,
      "git",
      (call) =>
        call.args[0] === "ls-remote" &&
        call.args.includes("refs/tags/v9.9.9") &&
        call.args.includes("refs/tags/v9.9.9^{}"),
    );

    expect(typecheckIndex).toBeGreaterThanOrEqual(0);
    expect(testIndex).toBeGreaterThan(typecheckIndex);
    expect(privacyIndex).toBeGreaterThan(testIndex);
    expect(versionIndex).toBeGreaterThan(privacyIndex);
    expect(tagLookupIndex).toBeGreaterThanOrEqual(0);
    expect(dispatchIndex).toBeGreaterThan(versionIndex);
    const fullCiIndex = findCallIndex(
      calls,
      "gh",
      (call) => call.args.join(" ") === "workflow run ci.yml --ref main",
    );
    expect(fullCiIndex).toBeGreaterThan(versionIndex);
    expect(dispatchIndex).toBeGreaterThan(fullCiIndex);
  });

  test("uses provider run metadata around the full-platform dispatch watermark", () => {
    const { calls, result } = runRelease("9.9.9");
    expect(result.status).toBe(0);

    const dispatchIndex = findCallIndex(
      calls,
      "gh",
      (call) => call.args.join(" ") === "workflow run ci.yml --ref main",
    );
    const listIndex = findCallIndex(
      calls,
      "gh",
      (call) =>
        call.args[0] === "run" &&
        call.args[1] === "list" &&
        call.args.includes("ci.yml"),
    );
    expect(dispatchIndex).toBeGreaterThanOrEqual(0);
    const branchDispatchIndex = findCallIndex(
      calls,
      "gh",
      (call) =>
        call.args.join(" ") ===
        "workflow run ci.yml --ref release/v9.9.9-111111111111",
    );
    expect(branchDispatchIndex).toBeGreaterThanOrEqual(0);
    expect(listIndex).toBeLessThan(branchDispatchIndex);
    const postDispatchListIndex = calls.findIndex(
      (call, index) =>
        index > branchDispatchIndex &&
        call.name === "gh" &&
        call.args[0] === "run" &&
        call.args[1] === "list" &&
        call.args.includes("ci.yml"),
    );
    expect(postDispatchListIndex).toBeGreaterThan(branchDispatchIndex);
    const mainListIndex = calls.findIndex(
      (call, index) =>
        index > dispatchIndex &&
        call.name === "gh" &&
        call.args[0] === "run" &&
        call.args.includes("ci.yml"),
    );
    expect(mainListIndex).toBeGreaterThan(dispatchIndex);
    const jsonFields =
      calls[postDispatchListIndex]!.args[
        calls[postDispatchListIndex]!.args.indexOf("--json") + 1
      ];
    expect(jsonFields?.split(",")).toContain("event");
    expect(jsonFields?.split(",")).toContain("databaseId");

    const releaseDispatchIndex = findCallIndex(
      calls,
      "gh",
      (call) =>
        call.args[0] === "workflow" &&
        call.args[1] === "run" &&
        call.args.includes("release.yml"),
    );
    const releaseListIndexes = calls.flatMap((call, index) =>
      call.name === "gh" &&
      call.args[0] === "run" &&
      call.args[1] === "list" &&
      call.args.includes("release.yml")
        ? [index]
        : [],
    );
    const releaseWatermarkIndex = releaseListIndexes
      .filter((index) => index < releaseDispatchIndex)
      .at(-1);
    const postReleaseDispatchListIndex = releaseListIndexes.find(
      (index) => index > releaseDispatchIndex,
    );
    expect(releaseDispatchIndex).toBeGreaterThanOrEqual(0);
    expect(releaseWatermarkIndex).toBeGreaterThanOrEqual(0);
    expect(postReleaseDispatchListIndex).toBeGreaterThan(releaseDispatchIndex);
  });

  test("a newer failed exact CI run is not hidden by an older successful run", () => {
    const { calls, result } = runRelease("9.9.9", {
      freshCiFailsAfterStaleSuccess: true,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Cross-platform CI failed");
    expect(
      calls.some(
        (call) =>
          call.name === "gh" &&
          call.args[0] === "api" &&
          call.args.includes("--method") &&
          call.args.includes("PUT"),
      ),
    ).toBe(false);
  });

  test("a failed canonical test-runner preflight aborts before privacy scan or release mutations", () => {
    const { calls, result } = runRelease("9.9.9", { testExitCode: 1 });
    expect(result.status).not.toBe(0);
    expect(
      calls.filter((call) => call.name === "bun" && call.args[0] === "run"),
    ).toEqual([{ name: "bun", args: ["run", "test"] }]);
    expect(
      findCallIndex(calls, "npm", (call) => call.args[0] === "version"),
    ).toBe(-1);
    for (const command of ["add", "commit", "push"]) {
      expect(
        findCallIndex(calls, "git", (call) => call.args[0] === command),
      ).toBe(-1);
    }
  });

  test("failed privacy scan aborts before version bump, commit, and push", () => {
    const { calls, result } = runRelease("9.9.9", { privacyExitCode: 1 });

    expect(result.status).not.toBe(0);
    expect(
      findCallIndex(
        calls,
        "bun",
        (call) => call.args.join(" ") === "run privacy:scan",
      ),
    ).toBeGreaterThanOrEqual(0);
    expect(
      findCallIndex(calls, "npm", (call) => call.args[0] === "version"),
    ).toBe(-1);
    expect(
      findCallIndex(calls, "git", (call) => call.args[0] === "commit"),
    ).toBe(-1);
    expect(findCallIndex(calls, "git", (call) => call.args[0] === "push")).toBe(
      -1,
    );
  });

  test("preflight-only runs verification without any release mutation", () => {
    const { calls, result } = runRelease("9.9.9", {
      extraArgs: ["--preflight-only"],
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("release preflight complete");
    expect(result.stdout).toContain(
      "release metadata preflight deferred to the authenticated publish phase",
    );
    expect(
      findCallIndex(calls, "bun", (call) => call.args.join(" ") === "run test"),
    ).toBeGreaterThanOrEqual(0);
    for (const command of ["version", "add", "commit", "push"]) {
      const executable = command === "version" ? "npm" : "git";
      expect(
        findCallIndex(calls, executable, (call) => call.args[0] === command),
      ).toBe(-1);
    }
    expect(
      findCallIndex(
        calls,
        "gh",
        (call) => call.args[0] === "workflow" && call.args[1] === "run",
      ),
    ).toBe(-1);
  });

  test("prepare-only creates the release commit in trusted context without pushing", () => {
    const { calls, result } = runRelease("9.9.9", {
      extraArgs: ["--prepare-only"],
      trustedReleaseTrain: true,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("prepared release commit");
    expect(result.stdout).toContain(
      "release metadata preflight deferred to the authenticated publish phase",
    );
    expect(
      findCallIndex(
        calls,
        "bun",
        (call) =>
          call.args.join(" ") === "x tsc --noEmit" ||
          call.args.join(" ") === "run test" ||
          call.args.join(" ") === "run privacy:scan",
      ),
    ).toBe(-1);
    expect(
      findCallIndex(
        calls,
        "npm",
        (call) =>
          call.args.join(" ") ===
          "version 9.9.9 --no-git-tag-version --ignore-scripts",
      ),
    ).toBeGreaterThanOrEqual(0);
    expect(
      findCallIndex(calls, "git", (call) => call.args[0] === "commit"),
    ).toBeGreaterThanOrEqual(0);
    expect(findCallIndex(calls, "git", (call) => call.args[0] === "push")).toBe(
      -1,
    );
    expect(
      findCallIndex(
        calls,
        "gh",
        (call) => call.args[0] === "workflow" && call.args[1] === "run",
      ),
    ).toBe(-1);
  });

  test("prepare-only is rejected outside the exact trusted release train", () => {
    const { calls, result } = runRelease("9.9.9", {
      extraArgs: ["--prepare-only"],
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toContain(
      "restricted to the trusted release-train workflow",
    );
    expect(calls).toEqual([]);
  });

  test("verified-preflight requires the resume-only publish shape", () => {
    const { calls, result } = runRelease("9.9.9", {
      extraArgs: ["--verified-preflight"],
      publish: true,
      trustedReleaseTrain: true,
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toContain("only valid with --resume");
    expect(calls).toEqual([]);
  });

  test("verified-preflight is rejected outside the exact trusted release train", () => {
    const { calls, result } = runRelease("9.9.9", {
      extraArgs: ["--resume", "--verified-preflight"],
      publish: true,
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toContain(
      "restricted to the trusted release-train workflow",
    );
    expect(calls).toEqual([]);
  });

  test("trusted release-train publish phase admits an unpushed commit through a protected PR without rerunning repo-controlled tooling", () => {
    const { calls, result } = runRelease(currentPackageVersion, {
      extraArgs: ["--resume", "--verified-preflight"],
      publish: true,
      remoteHeadSha: "1111111111111111111111111111111111111111",
      trustedReleaseTrain: true,
    });

    expect(result.status).toBe(0);
    expect(
      findCallIndex(
        calls,
        "bun",
        (call) =>
          call.args.join(" ") === "x tsc --noEmit" ||
          call.args.join(" ") === "run test" ||
          call.args.join(" ") === "run privacy:scan",
      ),
    ).toBe(-1);
    expect(
      findCallIndex(calls, "npm", (call) => call.args[0] === "version"),
    ).toBe(-1);
    for (const command of ["add", "commit"]) {
      expect(
        findCallIndex(calls, "git", (call) => call.args[0] === command),
      ).toBe(-1);
    }
    expect(
      findCallIndex(calls, "git", (call) => call.args[0] === "push"),
    ).toBeGreaterThanOrEqual(0);
  });

  test("resume recovery skips a redundant push when origin already has the exact release commit", () => {
    const { calls, result } = runRelease(currentPackageVersion, {
      extraArgs: ["--resume", "--verified-preflight"],
      publish: true,
      trustedReleaseTrain: true,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("skipping redundant push");
    expect(findCallIndex(calls, "git", (call) => call.args[0] === "push")).toBe(
      -1,
    );
    expect(
      findCallIndex(
        calls,
        "gh",
        (call) => call.args.join(" ") === "workflow run ci.yml --ref main",
      ),
    ).toBeGreaterThanOrEqual(0);
  });

  test("a prerelease on main defaults to preview tag and dry-run dispatch", () => {
    const { calls, result } = runRelease("9.9.9-preview.1");

    expect(result.status).toBe(0);
    expect(
      findCallIndex(
        calls,
        "gh",
        (call) =>
          call.args[0] === "workflow" &&
          call.args[1] === "run" &&
          call.args.includes("release.yml") &&
          call.args.includes("tag=preview") &&
          call.args.includes("dry-run=true"),
      ),
    ).toBeGreaterThanOrEqual(0);
  });

  // release.yml only accepts refs/heads/main, so the helper must refuse anything else
  // instead of dispatching a run the workflow will reject.
  test("releasing from a branch other than main aborts before the bump", () => {
    const { calls, result } = runRelease("9.9.9-preview.1", {
      branch: "preview",
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toContain("must be on main");

    expect(
      findCallIndex(calls, "npm", (call) => call.args[0] === "version"),
    ).toBe(-1);
    expect(
      findCallIndex(
        calls,
        "gh",
        (call) => call.args[0] === "workflow" && call.args[1] === "run",
      ),
    ).toBe(-1);
  });

  // The update client only parses X.Y.Z-preview.N, so any other prerelease shape would
  // publish to the preview dist-tag and then never be seen as an available update.
  test("prerelease versions outside X.Y.Z-preview.N abort before the bump", () => {
    const { calls, result } = runRelease("9.9.9-alpha.1");

    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toContain("must be X.Y.Z-preview.N");
    expect(
      findCallIndex(calls, "npm", (call) => call.args[0] === "version"),
    ).toBe(-1);
  });

  test("dispatch pins the actual merged release SHA via expected-sha", () => {
    const { calls, result } = runRelease("9.9.9", {
      headSha: "d".repeat(40),
    });

    expect(result.status).toBe(0);
    expect(
      findCallIndex(
        calls,
        "gh",
        (call) =>
          call.args[0] === "workflow" &&
          call.args[1] === "run" &&
          call.args.includes("release.yml") &&
          call.args.includes("expected-sha=" + "4".repeat(40)),
      ),
    ).toBeGreaterThanOrEqual(0);
  });

  test("includes a validated Linear issue in the release commit", () => {
    const { calls, result } = runRelease("9.9.9", { linearIssue: "GRO-994" });

    expect(result.status).toBe(0);
    expect(
      findCallIndex(
        calls,
        "git",
        (call) =>
          call.args[0] === "commit" &&
          call.args.join(" ").includes("release: v9.9.9 (GRO-994)"),
      ),
    ).toBeGreaterThanOrEqual(0);
  });

  test("rejects malformed Linear issue identifiers before the bump", () => {
    const { calls, result } = runRelease("9.9.9", { linearIssue: "GRO- nope" });

    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toContain("Linear issue must use");
    expect(
      findCallIndex(calls, "npm", (call) => call.args[0] === "version"),
    ).toBe(-1);
  });

  test("aborts before release dispatch when the remote branch moved during the CI wait", () => {
    const { calls, result } = runRelease("9.9.9", {
      headSha: "2".repeat(40),
      remoteHeadShaAfterCi: "9999999999999999999999999999999999999999",
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toContain(
      "moved while waiting for CI",
    );
    expect(
      findCallIndex(
        calls,
        "gh",
        (call) =>
          call.args[0] === "workflow" &&
          call.args[1] === "run" &&
          call.args.includes("release.yml"),
      ),
    ).toBe(-1);
  });
});
