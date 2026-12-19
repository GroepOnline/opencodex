import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import {
  SCRIPT_BINDINGS,
  callsTo,
  methodsOf,
  runEnforcePrTarget,
  type HarnessResult,
} from "./helpers/enforce-pr-target-harness";

/** Final enforcer comment body after pending/draft checkpoints. */
function lastEnforcerCommentBody(result: HarnessResult): string {
  const updates = callsTo(result, "issues.updateComment") as Array<{
    body: string;
  }>;
  if (updates.length > 0) return updates[updates.length - 1]!.body;
  const creates = callsTo(result, "issues.createComment") as Array<{
    body: string;
  }>;
  return creates[creates.length - 1]!.body;
}

const root = new URL("../", import.meta.url);
const workflowPaths = readdirSync(new URL(".github/workflows/", root))
  .filter((name) => /\.ya?ml$/.test(name))
  .sort()
  .map((name) => `.github/workflows/${name}`);
const doctorGuiIfChangedScript = fileURLToPath(
  new URL("../scripts/doctor-gui-if-changed.ts", import.meta.url),
);

async function readText(path: string): Promise<string> {
  return await Bun.file(new URL(path, root)).text();
}

function count(text: string, fragment: string): number {
  return text.split(fragment).length - 1;
}

// These workflow expressions use the JS-compatible boolean/string subset of
// Actions syntax. Evaluate the YAML itself, not a second copy of its routing logic.
function evaluateRunnerExpression(
  expression: string,
  event: string,
  ref: string,
): unknown {
  const source = expression
    .trim()
    .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
    // Actions strings preserve backslashes and escape apostrophes by doubling them.
    .replace(/'((?:[^']|'')*)'/g, (_, value: string) =>
      JSON.stringify(value.replace(/''/g, "'")),
    );
  const github = new Proxy(
    { event_name: event, ref },
    {
      get(target, property) {
        if (typeof property !== "string" || !Object.hasOwn(target, property)) {
          throw new Error(
            `Unsupported github context property: ${String(property)}`,
          );
        }
        return target[property as keyof typeof target];
      },
    },
  );
  return runInNewContext(
    source,
    {
      github,
      fromJSON: JSON.parse,
      startsWith: (value: string, prefix: string) =>
        value.toLowerCase().startsWith(prefix.toLowerCase()),
    },
    { timeout: 1_000 },
  );
}

type RunnerJob = {
  if?: string;
  "runs-on": string | string[];
  permissions?: Record<string, string>;
  strategy?: { matrix: { include: string } };
};
type RunnerWorkflow = {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, RunnerJob>;
};

function expectReadOnlyJob(workflow: RunnerWorkflow, job: RunnerJob): void {
  const permissions = job.permissions ?? workflow.permissions;
  expect(typeof permissions).toBe("object");
  expect(permissions.contents).toBe("read");
  for (const level of Object.values(permissions)) {
    expect(["read", "none"]).toContain(level);
  }
  expect(JSON.stringify(job)).not.toMatch(/\$\{\{[^}]*\bsecrets\s*[.\[]/i);
}

describe("GitHub Actions hardening", () => {
  test.each(workflowPaths)(
    "%s declares explicit top-level permissions",
    async (path) => {
      const workflow = Bun.YAML.parse(await readText(path)) as {
        permissions?: unknown;
      };
      expect(Object.hasOwn(workflow, "permissions")).toBe(true);
      expect(workflow.permissions).not.toBeNull();
      expect(typeof workflow.permissions).toBe("object");
      expect(Array.isArray(workflow.permissions)).toBe(false);
      for (const level of Object.values(
        workflow.permissions as Record<string, unknown>,
      )) {
        expect(["none", "read", "write"]).toContain(level);
      }
    },
  );

  test("issue automation denies permissions by default and grants only each job's scopes", async () => {
    for (const [name, expected] of [
      [
        "enforce-issue-quality",
        {
          translate: { contents: "read", issues: "write", models: "read" },
          "translate-comment": {
            contents: "read",
            issues: "write",
            models: "read",
          },
          validate: { contents: "read", issues: "write" },
        },
      ],
      [
        "issue-triage",
        {
          "find-duplicates": {
            contents: "read",
            issues: "read",
            models: "read",
          },
          "post-duplicates": { issues: "write" },
        },
      ],
    ] as const) {
      const workflow = Bun.YAML.parse(
        await readText(`.github/workflows/${name}.yml`),
      ) as RunnerWorkflow;
      expect(workflow.permissions).toEqual({});
      expect(
        Object.fromEntries(
          Object.entries(workflow.jobs).map(([id, job]) => [
            id,
            job.permissions,
          ]),
        ),
      ).toEqual(expected);
    }
  });

  test.each(["issue-quality-tests", "design-system-contract"])(
    "%s cancels superseded checks only on the same ref",
    async (name) => {
      const workflow = Bun.YAML.parse(
        await readText(`.github/workflows/${name}.yml`),
      ) as { concurrency?: unknown };
      expect(workflow.concurrency).toEqual({
        group: `${name}-` + "${{ github.ref }}",
        "cancel-in-progress": true,
      });
    },
  );

  test("workflow expression evaluation rejects unknown GitHub context properties", () => {
    expect(() =>
      evaluateRunnerExpression(
        "${{ github.repository_owner == 'GroepOnline' }}",
        "push",
        "refs/heads/main",
      ),
    ).toThrow("Unsupported github context property: repository_owner");
  });

  test("PR runner isolation covers both CI matrix branches without dropping release platforms", async () => {
    const workflow = Bun.YAML.parse(
      await readText(".github/workflows/ci.yml"),
    ) as RunnerWorkflow;
    expect(workflow.on).toHaveProperty("pull_request");
    expect(workflow.on).not.toHaveProperty("pull_request_target");
    expect(Object.keys(workflow.jobs).sort()).toEqual([
      "coverage",
      "desktop-clients",
      "lint-github-actions",
      "merge-gate",
      "npm-global-smoke",
      "security",
      "static-checks",
      "test",
    ]);
    for (const [event, ref, fullMatrix] of [
      ["pull_request", "refs/pull/42/merge", false],
      ["push", "refs/heads/main", false],
      ["workflow_dispatch", "refs/heads/main", true],
      ["workflow_dispatch", "refs/tags/v1.5.0", true],
    ] as const) {
      for (const [id, job] of Object.entries(workflow.jobs)) {
        expectReadOnlyJob(workflow, job);
        if (job.strategy) {
          expect(job["runs-on"]).toBe("${{ fromJSON(matrix.runner) }}");
          const rows = evaluateRunnerExpression(
            job.strategy.matrix.include,
            event,
            ref,
          ) as Array<{ name?: string; platform?: string; runner: string }>;
          const labels = rows.map((row) => JSON.parse(row.runner));
          const expectedLabels =
            id === "desktop-clients"
              ? ["windows-latest", "macos-latest"]
              : id === "test"
                ? ["ubuntu-latest", "ubuntu-latest"]
                : ["ubuntu-latest"];
          if (fullMatrix && id !== "desktop-clients")
            expectedLabels.push(
              ...(id === "test"
                ? ["windows-latest", "windows-latest", "windows-latest"]
                : ["windows-latest"]),
            );
          expect(labels).toEqual(expectedLabels);
          if (id === "npm-global-smoke") {
            // Publication gates consume this name, not the runner's label.
            expect(rows[0]?.platform).toBe("opencodex");
          }
        } else {
          expect(job["runs-on"]).toBe("ubuntu-latest");
        }
      }
    }
  });

  test("required CI gate covers every PR and rejects incomplete dependency results", async () => {
    const workflow = Bun.YAML.parse(
      await readText(".github/workflows/ci.yml"),
    ) as {
      on: { pull_request: Record<string, unknown> };
      jobs: Record<
        string,
        {
          name?: string;
          if?: string;
          needs?: string[];
          "timeout-minutes"?: number;
          steps?: Array<{
            run?: string;
            uses?: string;
            env?: Record<string, string>;
          }>;
        }
      >;
    };
    expect(workflow.on.pull_request).toEqual({ branches: ["main"] });
    const gate = workflow.jobs["merge-gate"];
    expect(gate).toBeDefined();
    expect(gate?.name).toBe("merge-gate");
    expect(gate?.if).toBe("always()");
    expect(gate?.["timeout-minutes"]).toBe(3);
    const dependencies = Object.keys(workflow.jobs)
      .filter((name) => name !== "merge-gate" && name !== "coverage")
      .sort();
    expect(gate?.needs).not.toContain("coverage");
    expect([...(gate?.needs ?? [])].sort()).toEqual(dependencies);
    expect(gate?.steps).toHaveLength(1);
    const step = gate?.steps?.[0];
    expect(step?.uses).toBeUndefined();
    expect(step?.env?.NEEDS_JSON).toBe("${{ toJSON(needs) }}");
    const match = step?.run
      ?.trim()
      .match(/^node --input-type=module <<'JS'\n([\s\S]*)\nJS$/);
    expect(match).not.toBeNull();
    const script = match?.[1] ?? "";
    const run = (needs: unknown) =>
      Bun.spawnSync([process.execPath, "--eval", script], {
        env: { ...process.env, NEEDS_JSON: JSON.stringify(needs) },
      }).exitCode;
    const success = Object.fromEntries(
      dependencies.map((name) => [name, { result: "success" }]),
    );
    expect(run(success)).toBe(0);
    for (const name of dependencies) {
      for (const result of [
        "failure",
        "cancelled",
        "skipped",
        "timed_out",
        undefined,
      ]) {
        expect(run({ ...success, [name]: { result } })).not.toBe(0);
      }
    }
    for (const name of dependencies) {
      const missing = { ...success };
      delete missing[name];
      expect(run(missing)).not.toBe(0);
    }
    for (const malformed of [
      null,
      [],
      {},
      { unknown: { result: "success" } },
      { ...success, unknown: { result: "success" } },
    ]) {
      expect(run(malformed)).not.toBe(0);
    }
  });

  test("Desktop client regression job covers native Windows and macOS without live integrations", async () => {
    const workflow = Bun.YAML.parse(
      await readText(".github/workflows/ci.yml"),
    ) as RunnerWorkflow;
    const job = workflow.jobs["desktop-clients"] as RunnerJob & {
      "timeout-minutes": number;
      steps: Array<{
        run?: string;
        uses?: string;
        with?: Record<string, unknown>;
      }>;
    };
    expect(
      job.steps.find((step) => step.uses?.startsWith("actions/checkout@"))
        ?.with?.["persist-credentials"],
    ).toBe(false);
    expect(job["timeout-minutes"]).toBe(10);
    expectReadOnlyJob(workflow, job);
    const commands = job.steps.map((step) => step.run ?? "").join("\n");
    expect(commands).toContain("bun install --frozen-lockfile");
    expect(commands).toContain(
      "bun test tests/claude-desktop-sync.test.ts tests/codex-paths.test.ts tests/claude-context-windows.test.ts",
    );
    expect(commands).not.toMatch(
      /ocx (?:start|sync|claude desktop protocol install)|claude-desktop-protocol\.test/,
    );
  });

  test("static-checks job runs in parallel, stays read-only, and enforces root static gates", async () => {
    const workflow = Bun.YAML.parse(
      await readText(".github/workflows/ci.yml"),
    ) as RunnerWorkflow;
    const job = workflow.jobs["static-checks"] as RunnerJob & {
      name?: string;
      needs?: unknown;
      "timeout-minutes": number;
      steps: {
        name?: string;
        run?: string;
        uses?: string;
        with?: Record<string, unknown>;
      }[];
    };
    expect(job).toBeDefined();
    expect(job.name).toBe("Static checks");
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(job.needs).toBeUndefined();
    expect(job["timeout-minutes"]).toBe(10);
    expectReadOnlyJob(workflow, job);
    expect(
      job.steps.find((step) => step.uses?.startsWith("actions/checkout@"))
        ?.with?.["persist-credentials"],
    ).toBe(false);
    const commands = job.steps.map((step) => step.run ?? "").join("\n");
    expect(commands).toContain("bun install --frozen-lockfile");
    expect(commands).toContain("cd gui && bun install --frozen-lockfile");
    expect(commands).toContain("bun run typecheck");
    expect(commands).toContain("bun run lint:root");
    expect(commands).toContain("bun run lint:src");
    expect(commands).toContain("bun run lint:imports");
    expect(commands).toContain("bun run check:source-quality");
    expect(commands).toContain("bun x prettier --check .");
  });

  test("lint-github-actions enforces ShellCheck in actionlint without disabling it", async () => {
    const workflow = Bun.YAML.parse(
      await readText(".github/workflows/ci.yml"),
    ) as {
      jobs?: Record<string, { steps?: { name?: string; run?: string }[] }>;
    };
    const lintStep = workflow.jobs?.["lint-github-actions"]?.steps?.find(
      (step) => step.name === "Lint workflows",
    );
    expect(lintStep?.run).toBeDefined();
    expect(lintStep?.run).toContain("command -v shellcheck");
    expect(lintStep?.run).toContain("shellcheck --version");
    expect(lintStep?.run).toContain(
      "./actionlint -config-file .github/actionlint.yaml",
    );
    expect(lintStep?.run).not.toContain("-shellcheck=");
  });

  test.each([
    "design-system-contract",
    "issue-quality-tests",
    "react-doctor",
    "security-audit",
    "service-lifecycle",
  ])("PR runner isolation keeps %s hosted and read-only", async (name) => {
    const workflow = Bun.YAML.parse(
      await readText(`.github/workflows/${name}.yml`),
    ) as RunnerWorkflow;
    expect(workflow.on).toHaveProperty("pull_request");
    expect(workflow.on).not.toHaveProperty("pull_request_target");
    expect(Object.keys(workflow.jobs).length).toBeGreaterThan(0);
    for (const job of Object.values(workflow.jobs)) {
      expect(job["runs-on"]).toBe("ubuntu-latest");
      expectReadOnlyJob(workflow, job);
    }
  });

  test("PR runner isolation never schedules trusted container publication for PRs or feature dispatches", async () => {
    const workflow = Bun.YAML.parse(
      await readText(".github/workflows/container.yml"),
    ) as RunnerWorkflow;
    expect(workflow.on).not.toHaveProperty("pull_request_target");
    for (const [event, ref, expectedJob] of [
      ["pull_request", "refs/pull/42/merge", "image"],
      ["pull_request", "refs/heads/main", "image"],
      ["pull_request", "refs/tags/v1.5.0", "image"],
      ["pull_request_target", "refs/heads/main", undefined],
      ["push", "refs/heads/dev", undefined],
      ["push", "refs/heads/main", undefined],
      ["push", "refs/tags/v1.5.0", "publish"],
      ["workflow_dispatch", "refs/heads/feature", "image"],
      ["workflow_dispatch", "refs/heads/dev", "image"],
      ["workflow_dispatch", "refs/heads/main", "publish"],
      ["workflow_dispatch", "refs/tags/v1.5.0", "publish"],
      ["workflow_dispatch", "refs/tags/v1.5.1-preview.1", "publish"],
    ] as const) {
      const scheduled = Object.entries(workflow.jobs).filter(
        ([, job]) =>
          job.if === undefined || evaluateRunnerExpression(job.if, event, ref),
      );
      expect(scheduled.map(([id]) => id)).toEqual(
        expectedJob ? [expectedJob] : [],
      );
      for (const [id, job] of scheduled) {
        if (id === "publish") {
          expect(job["runs-on"]).toBe("ubuntu-latest");
          expect(job.permissions).toEqual({
            contents: "read",
            packages: "write",
            actions: "read",
          });
        } else {
          expect(job["runs-on"]).toBe("ubuntu-latest");
          expectReadOnlyJob(workflow, job);
          expect(job.permissions?.packages).toBe("none");
        }
      }
    }
  });

  test("workflows share the Bun runtime actually shipped in the package", async () => {
    const pkg = JSON.parse(await readText("package.json"));
    expect((await readText(".bun-version")).trim()).toBe(pkg.dependencies.bun);
    // The legacy tag publisher is being removed separately. Leave it unchanged.
    const workflows = await Promise.all(
      workflowPaths
        .filter((path) => path !== ".github/workflows/publish-on-tag.yml")
        .map(readText),
    );
    const setups = workflows.flatMap((text) => {
      const workflow = Bun.YAML.parse(text) as {
        jobs: Record<
          string,
          { steps?: { uses?: string; with?: Record<string, unknown> }[] }
        >;
      };
      return Object.values(workflow.jobs)
        .flatMap((job) => job.steps ?? [])
        .filter((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
    });
    expect(setups.length).toBeGreaterThan(0);
    for (const step of setups) {
      expect(step.with?.["bun-version-file"]).toBe(".bun-version");
      expect(step.with).not.toHaveProperty("bun-version");
      expect(step.with).not.toHaveProperty("bun-download-url");
      expect(step.with).not.toHaveProperty("cache");
      expect(step.with).not.toHaveProperty("cache-bin");
    }
    const dockerfile = await readText("Dockerfile");
    expect(dockerfile).toContain(`ARG BUN_VERSION=${pkg.dependencies.bun}\n`);
  });

  test.each([
    "ci",
    "security-audit",
    "service-lifecycle",
    "design-system-contract",
  ])(
    "%s checks changes to the shared Bun version on push and PR",
    async (name) => {
      const workflow = Bun.YAML.parse(
        await readText(`.github/workflows/${name}.yml`),
      ) as { on: Record<string, { paths?: string[] }> };
      for (const event of ["push", "pull_request"]) {
        if (name === "ci" && event === "pull_request") {
          expect(workflow.on[event]).not.toHaveProperty("paths");
        } else {
          expect(workflow.on[event]?.paths).toContain(".bun-version");
        }
      }
    },
  );

  test("release and GHCR publication require all platforms before release artifacts", async () => {
    const ci = await readText(".github/workflows/ci.yml");
    const release = await readText(".github/workflows/release.yml");
    const container = await readText(".github/workflows/container.yml");
    expect(
      count(
        ci,
        "github.event_name == 'workflow_dispatch' || startsWith(github.ref, 'refs/tags/v')",
      ),
    ).toBe(2);
    for (const workflow of [release, container]) {
      expect(workflow).toContain("--event workflow_dispatch");
      expect(workflow).toContain('select(.conclusion == "success")');
      expect(workflow).toContain('$run.conclusion == "success"');
      expect(workflow).toContain('if [ "$matrix_ok" != "true" ]; then');
    }
    expect(release).toContain('--commit "$GITHUB_SHA"');
    expect(container).toContain('--commit "$SHA"');
    for (const [workflow, shaVariable] of [
      [release, "GITHUB_SHA"],
      [container, "SHA"],
    ]) {
      expect(workflow).toContain(
        `if [ "$(gh run view "$ci_id" --json headSha --jq '.headSha')" != "$${shaVariable}" ]; then`,
      );
    }
    for (const job of [
      "ubuntu-latest",
      "ubuntu-latest shard 2/2",
      "windows-latest",
      "windows-latest shard 2/2",
      "windows-quality",
      "npm-global opencodex",
      "npm-global windows-latest",
      "Security audit",
      "Lint GitHub Actions",
    ]) {
      expect(release).toContain(JSON.stringify(job));
      expect(container).toContain(JSON.stringify(job));
    }
  });

  test("coverage is informational, runs in a parallel Ubuntu job outside merge-gate, and uploads lcov", async () => {
    const workflow = Bun.YAML.parse(
      await readText(".github/workflows/ci.yml"),
    ) as {
      jobs: {
        test: {
          steps: {
            name: string;
            id?: string;
            "continue-on-error"?: boolean;
          }[];
        };
        coverage?: {
          "runs-on"?: string;
          "timeout-minutes"?: number;
          steps: {
            name: string;
            id?: string;
            if?: string;
            "continue-on-error"?: boolean;
            env?: Record<string, string>;
            run?: string;
            uses?: string;
            with?: Record<string, unknown>;
          }[];
        };
        "merge-gate"?: {
          needs?: string[];
        };
      };
    };
    const testSteps = workflow.jobs.test.steps;
    expect(
      testSteps.find((step) => step.id === "test-coverage"),
    ).toBeUndefined();
    expect(
      testSteps.find((step) => step.name === "Upload test coverage"),
    ).toBeUndefined();
    expect(
      testSteps.find((step) => step.name === "Test")?.["continue-on-error"],
    ).not.toBe(true);

    const coverageJob = workflow.jobs.coverage;
    expect(coverageJob).toBeDefined();
    expect(coverageJob?.["runs-on"]).toBe("ubuntu-latest");
    expect(coverageJob?.["timeout-minutes"]).toBe(20);
    expect(workflow.jobs["merge-gate"]?.needs).not.toContain("coverage");

    const steps = coverageJob?.steps ?? [];
    expect(
      steps.find((step) => step.name === "Install root dependencies")?.run,
    ).toBe("bun install --frozen-lockfile");
    expect(
      steps.find((step) => step.name === "Install GUI dependencies")?.run,
    ).toBe("cd gui && bun install --frozen-lockfile");

    const coverage = steps.find((step) => step.id === "test-coverage");
    const upload = steps.find((step) => step.name === "Upload test coverage");
    expect(coverage).toBeDefined();
    expect(coverage?.["continue-on-error"]).toBe(true);
    expect(coverage?.env).toEqual({
      MATRIX_OS: "ubuntu-latest",
      OCX_TEST_COVERAGE: "1",
      OCX_TEST_KILL_AFTER_MS: "900000",
    });
    expect(coverage?.run).toBe("bun run scripts/test.ts");
    expect(upload?.if).toBe(
      "${{ !cancelled() && steps.test-coverage.outcome != 'skipped' }}",
    );
    expect(upload?.["continue-on-error"]).toBe(true);
    expect(upload?.uses).toBe(
      "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
    );
    expect(upload?.with).toEqual({
      name: "test-coverage-ubuntu-shard-1",
      path: "coverage/lcov.info",
      "if-no-files-found": "warn",
      "retention-days": 7,
    });
  });

  test("cross-platform CI keeps bounded jobs and immutable action references", async () => {
    const workflow = await readText(".github/workflows/ci.yml");

    // The cross-platform `test` job has a bounded 40-minute budget. Its Linux
    // shard runs on an ephemeral hosted runner; `npm-global-smoke` stays at 8.
    expect(count(workflow, "timeout-minutes: 40")).toBe(1);
    expect(count(workflow, "timeout-minutes: 8")).toBe(1);
    // EVERY job must stay bounded — an unbounded job can hang a queue for hours.
    // Derived from the job set rather than a hardcoded count, so adding a job
    // without a ceiling fails here instead of quietly changing the expectation.
    const jobs =
      (
        Bun.YAML.parse(workflow) as {
          jobs?: Record<string, { "timeout-minutes"?: number }>;
        }
      ).jobs ?? {};
    const unbounded = Object.entries(jobs)
      .filter(([, job]) => typeof job?.["timeout-minutes"] !== "number")
      .map(([name]) => name);
    expect(unbounded).toEqual([]);
    expect(count(workflow, "timeout-minutes:")).toBe(Object.keys(jobs).length);

    // Same every-job-bounded rule for the auxiliary workflows an audit round
    // found running unbounded (or with a mutable action ref) on GitHub-hosted
    // runners. Derived per workflow so adding a job without a ceiling fails here.
    for (const path of [
      ".github/workflows/design-system-contract.yml",
      ".github/workflows/enforce-issue-quality.yml",
      ".github/workflows/issue-quality-tests.yml",
      ".github/workflows/issue-triage.yml",
      ".github/workflows/pr-labeler.yml",
    ]) {
      const text = await readText(path);
      const parsed =
        (
          Bun.YAML.parse(text) as {
            jobs?: Record<string, { "timeout-minutes"?: number }>;
          }
        ).jobs ?? {};
      const unboundedAux = Object.entries(parsed)
        .filter(([, job]) => typeof job?.["timeout-minutes"] !== "number")
        .map(([name]) => `${path}: ${name}`);
      expect(unboundedAux).toEqual([]);
      expect(count(text, "timeout-minutes:")).toBe(Object.keys(parsed).length);
    }

    const designSystem = await readText(
      ".github/workflows/design-system-contract.yml",
    );
    expect(
      count(
        designSystem,
        "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
      ),
    ).toBe(2);
    expect(designSystem).not.toMatch(/uses:\s+\S+@(?:v\d+|main|master)\b/);
    expect(workflow).toContain(
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    );
    expect(workflow).toContain(
      "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6",
    );
    expect(workflow).toContain(
      "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
    );
    // Both test paths must go through the canonical isolated-environment entry points, never a
    // bare `bun test` that inherits the runner's real HOME and configuration.
    expect(count(workflow, "MATRIX_OS: ${{ matrix.os }}")).toBe(1);
    expect(count(workflow, "MATRIX_OS: ubuntu-latest")).toBe(1);
    expect(workflow).toContain("bun run scripts/test.ts");
    expect(workflow).toContain("bun run scripts/ci-test-shard.ts");
    expect(workflow).not.toContain("bun test --isolate tests");
    expect(workflow).toContain("ACTIONLINT_VERSION=1.7.8");
    expect(workflow).toContain(
      "./actionlint -config-file .github/actionlint.yaml",
    );
    expect(workflow).toContain("bun audit --audit-level=high");
    expect(workflow).not.toMatch(/uses:\s+\S+@(?:v\d+|main|master)\b/);
  });

  test("PR checks reach every branch the target gate accepts", async () => {
    // These two lists have to move together with enforce-pr-target.yml. A PR
    // that passes the gate but triggers no checks is worse than one that is
    // blocked: it looks reviewable and has nothing behind it. Pin the
    // pull_request branch lists to the gate's allow-list (`main`).
    const gate = await readText(".github/workflows/enforce-pr-target.yml");
    const allowed = gate.match(/const ALLOWED_BASES = \[([^\]]*)\];/);
    expect(allowed).not.toBeNull();
    const bases = [...(allowed?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(bases).toEqual(["main"]);

    for (const path of [
      ".github/workflows/ci.yml",
      ".github/workflows/service-lifecycle.yml",
    ]) {
      const workflow = Bun.YAML.parse(await readText(path)) as {
        on?: { pull_request?: Record<string, unknown> };
      };
      const trigger = workflow.on?.pull_request ?? {};
      const branches = (trigger.branches as string[] | undefined) ?? [];
      expect([...branches].sort()).toEqual(["main"]);

      // Narrowing a default is a mutation that deletes nothing. Omitting
      // `types` means opened + synchronize + reopened; writing
      // `types: [opened]` keeps the workflow, keeps the branch list, and stops
      // running checks on every commit pushed after the PR was opened — the
      // review then reads a green tick that belongs to an older tree. An
      // absent key is only pinned by asserting the key set, so assert it.
      expect(Object.keys(trigger).sort()).toEqual(
        path === ".github/workflows/ci.yml"
          ? ["branches"]
          : ["branches", "paths"],
      );
      if ("types" in trigger) {
        // If a future change genuinely needs `types`, it must still cover the
        // three events the default covers.
        expect([...(trigger.types as string[])].sort()).toEqual([
          "opened",
          "reopened",
          "synchronize",
        ]);
      }
    }

    // The push trigger stays pinned to the release-relevant lines: release.yml
    // gates on main and preview, so widening this one would pull an unrelated
    // branch into that path.
    const ci = Bun.YAML.parse(await readText(".github/workflows/ci.yml")) as {
      on?: {
        push?: { branches?: string[]; paths?: string[] };
        pull_request?: { paths?: string[] };
      };
    };
    expect([...(ci.on?.push?.branches ?? [])].sort()).toEqual([
      "main",
      "preview",
    ]);

    // The path filter decides whether the job runs at all. Deleting one entry
    // deletes nothing visible: the workflow still exists, still lists the right
    // branches, and simply never fires for a PR that touches only that surface.
    // Round 16 dropped `src/**`, `tests/**`, and both workflow self-references
    // one at a time and the suite stayed green each time.
    //
    // Workflow files are covered by a glob rather than an enumerated list. The
    // enumeration had drifted: `container.yml` and `deploy-docs.yml` were
    // missing, so a PR touching only one of them ran no tests whatsoever, and
    // three dependabot action bumps merged a commit that broke this very file
    // without any check firing. A glob cannot drift the same way.
    const ciPaths = [
      ".bun-version",
      ".gitattributes",
      ".github/workflows/**",
      ".npmignore",
      "bin/**",
      "bun.lock",
      "docs-site/**",
      "gui/**",
      "package.json",
      "scripts/**",
      "src/**",
      "tests/**",
      "tsconfig.json",
    ];
    // Every PR gets the required gate; push keeps the established build scope.
    expect(ci.on?.pull_request?.paths).toBeUndefined();
    expect([...(ci.on?.push?.paths ?? [])].sort()).toEqual(ciPaths);
  });

  test("cross-platform CI keeps the GUI lint and build gates", async () => {
    // Review finding (PR #97): the GUI build gate was silently dropped once; assert the
    // enhanced gate (PR #99) stays wired so broken GUI builds cannot merge unnoticed.
    const workflow = await readText(".github/workflows/ci.yml");

    expect(workflow).toContain("- name: GUI lint");
    expect(workflow).toContain("bun run lint");
    expect(workflow).toContain("- name: GUI build");
    expect(workflow).toContain("bun run build");
    expect(workflow).toContain("- name: Docs build");
    expect(workflow).toContain(
      "cd docs-site\n          bun install --frozen-lockfile\n          bun run build",
    );
  });

  test("stale needs-info workflow is schedule-only and least-privilege", async () => {
    const text = await readText(".github/workflows/stale-needs-info.yml");
    const workflow = Bun.YAML.parse(text) as {
      on?: Record<string, unknown>;
      permissions?: Record<string, string>;
      jobs?: Record<
        string,
        {
          steps?: Array<{
            name?: string;
            uses?: string;
            with?: Record<string, unknown>;
          }>;
        }
      >;
    };

    // Branch-selected workflow_dispatch would run an unreviewed YAML with write tokens.
    expect(workflow.on).toBeDefined();
    expect(Object.keys(workflow.on ?? {})).toEqual(["schedule"]);
    expect(workflow.permissions).toEqual({
      issues: "write",
      "pull-requests": "write",
    });
    expect(workflow.permissions).not.toHaveProperty("contents");

    const steps = workflow.jobs?.stale?.steps ?? [];
    expect(steps).toHaveLength(2);

    const ensureLabel = steps[0]!;
    expect(ensureLabel.name).toBe("Ensure stale label exists");
    expect(ensureLabel.uses).toBe(
      "actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3",
    );
    const ensureScript = String(ensureLabel.with?.script ?? "");
    expect(ensureScript).toContain("createLabel");
    expect(ensureScript).toContain('const name = "stale"');
    expect(ensureScript).toContain("core.setFailed");
    expect(ensureScript).toContain("getLabel");

    const stale = steps[1]!;
    expect(stale.name).toBe("Mark and close inactive needs-info issues");
    expect(stale.uses).toBe(
      "actions/stale@1e223db275d687790206a7acac4d1a11bd6fe629",
    );
    expect(stale.with?.["only-issue-labels"]).toBe("needs-info");
    expect(stale.with?.["days-before-pr-stale"]).toBe(-1);
    expect(stale.with?.["days-before-pr-close"]).toBe(-1);
    expect(stale.with?.["remove-pr-stale-when-updated"]).toBe(false);
    expect(stale.with?.["days-before-issue-stale"]).toBe(14);
    expect(stale.with?.["days-before-issue-close"]).toBe(7);
    expect(stale.with?.["stale-issue-label"]).toBe("stale");
    expect(stale.with?.["exempt-issue-labels"]).toBeUndefined();
    expect(stale.with?.["remove-stale-when-updated"]).toBe(true);
    expect(text).not.toMatch(/uses:\s+\S+@(?:v\d+|main|master)\b/);
  });

  test("service lifecycle is least-privilege, bounded, and cannot swallow health failures", async () => {
    const workflow = await readText(".github/workflows/service-lifecycle.yml");

    expect(workflow).toContain("permissions:\n  contents: read");
    expect(workflow).toContain("group: service-lifecycle-${{ github.ref }}");
    expect(workflow).toContain("cancel-in-progress: true");
    // Linux-only since #54: the dead `if: false` macos-launchd/windows-schtasks
    // jobs (duplicate `runs-on` YAML keys, actionlint errors) were removed.
    // Real cross-platform service coverage returns as dedicated, working jobs —
    // until then this test pins the linux-systemd reality.
    expect(count(workflow, "timeout-minutes: 10")).toBe(1);
    expect(count(workflow, "if: ${{ !cancelled() }}")).toBe(1);
    expect(workflow).not.toContain("always()");
    expect(workflow).not.toContain('healthz || echo "healthz not ready yet"');
    expect(workflow).not.toContain("sleep 8");
    expect(workflow).not.toContain("Get-ScheduledTask");
    expect(workflow).not.toContain("runs-on: macos");
    expect(workflow).not.toContain("runs-on: windows");
    expect(workflow).toContain(
      "systemd service has no positive MainPID before crash test",
    );
    expect(workflow).toContain("systemd artifact or proxy survived uninstall");
    expect(workflow).not.toMatch(/uses:\s+\S+@(?:v\d+|main|master)\b/);
  });

  const FORBIDDEN_PUBLISH_INSTALL_RE =
    /(?:^|[;&|(`]\s*)(?:(?:if|then|elif|else|do|while|until|!)\s+|[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:bun\s+install|npm\s+(?:install|ci)|pnpm\s+install|yarn\s+install)\b/;

  const findForbiddenPublishInstallLines = (script: string): string[] =>
    script
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .filter((line) => FORBIDDEN_PUBLISH_INSTALL_RE.test(line));

  test("publish install-command guard catches all package managers and shell keyword prefixes", () => {
    const forbiddenCases = [
      "bun install",
      "bun install --frozen-lockfile",
      "npm install",
      "npm ci",
      "pnpm install",
      "yarn install",
      "if bun install; then echo ok; fi",
      "if ! npm ci; then exit 1; fi",
      "if [ -f package.json ]; then npm install; fi",
      "FOO=1 BAR=2 pnpm install --frozen-lockfile",
      "echo ready && yarn install",
      "(! bun install)",
      "result=$(npm ci)",
    ];
    for (const cmd of forbiddenCases) {
      expect(findForbiddenPublishInstallLines(cmd)).toEqual([cmd]);
    }

    const allowedCases = [
      "# bun install --frozen-lockfile",
      'npm_bin="${NPM_PUBLISH_BIN:?npm binary was not pinned before bun install}"',
      '"$npm_bin" publish --ignore-scripts --access public',
      'echo "published without running lifecycle scripts"',
    ];
    for (const cmd of allowedCases) {
      expect(findForbiddenPublishInstallLines(cmd)).toEqual([]);
    }
  });

  test("release workflow publishes the GHCR image and refuses the retired live deploy", async () => {
    // Tags pushed with GITHUB_TOKEN never start `push` runs, so container.yml
    // must be dispatched explicitly on the tag after publish. The retired
    // deploy route must fail before any irreversible publication work.
    const text = await readText(".github/workflows/release.yml");
    const workflow = Bun.YAML.parse(text) as {
      on?: {
        workflow_dispatch?: {
          inputs?: Record<string, { type?: string; default?: unknown }>;
        };
      };
      permissions?: Record<string, string>;
      jobs?: Record<
        string,
        {
          name?: string;
          needs?: string | string[];
          if?: string;
          permissions?: Record<string, string>;
          "runs-on"?: string;
          "timeout-minutes"?: number;
          environment?: string;
          outputs?: Record<string, string>;
          steps?: Array<{
            name?: string;
            id?: string;
            uses?: string;
            if?: string;
            with?: Record<string, unknown>;
            env?: Record<string, string>;
            run?: string;
          }>;
        }
      >;
    };

    const deployInput = workflow.on?.workflow_dispatch?.inputs?.deploy;
    expect(deployInput?.type).toBe("boolean");
    expect(deployInput?.default).toBe(false);

    expect(Object.keys(workflow.jobs ?? {})).toEqual([
      "build",
      "publish",
      "rollout",
      "production-dispatch",
      "linear-sync-dispatch",
    ]);
    for (const job of Object.values(workflow.jobs ?? {})) {
      expect(job.name?.trim().length ?? 0).toBeGreaterThan(0);
    }
    const build = workflow.jobs?.build;
    const publish = workflow.jobs?.publish;
    const rollout = workflow.jobs?.rollout;
    const production = workflow.jobs?.["production-dispatch"];
    const linear = workflow.jobs?.["linear-sync-dispatch"];
    // Build, npm OIDC, and GHCR dispatch must work on ephemeral, GitHub-hosted runners.
    expect(build?.["runs-on"]).toBe("ubuntu-latest");
    expect(publish?.["runs-on"]).toBe("ubuntu-latest");
    expect(rollout?.["runs-on"]).toBe("ubuntu-latest");
    // Top-level workflow permissions stay read-only; only publish gets write + id-token.
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(build?.permissions).toEqual({
      contents: "read",
      actions: "read",
    });
    expect(build?.permissions).not.toHaveProperty("id-token");
    expect(build?.["timeout-minutes"]).toBeGreaterThan(0);
    expect(build?.["timeout-minutes"]).toBeLessThanOrEqual(30);
    expect(publish?.needs).toBe("build");
    expect(publish?.if).toBe("${{ inputs.dry-run != true }}");
    expect(publish?.permissions).toEqual({
      contents: "write",
      actions: "read",
      "pull-requests": "read",
      "id-token": "write",
    });
    expect(rollout?.permissions).not.toHaveProperty("id-token");
    expect(production?.permissions).not.toHaveProperty("id-token");
    expect(rollout?.needs).toBe("publish");
    expect(rollout?.if).toBe("github.event.inputs.dry-run != 'true'");
    expect(rollout?.permissions).toEqual({
      contents: "read",
      actions: "write",
    });
    expect(rollout?.["timeout-minutes"]).toBe(35);

    // Linear dispatch is separate from publication and disabled until the
    // protected environment and server-side workload policy are configured.
    expect(linear?.needs).toBe("publish");
    expect(linear?.if).toContain("vars.LINEAR_RELEASE_SYNC_ENABLED == 'true'");
    expect(linear?.if).toContain(
      "github.repository == 'GroepOnline/opencodex'",
    );
    expect(linear?.if).toContain("inputs.dry-run != true");
    expect(linear?.if).toContain("inputs.tag == 'latest'");
    expect(linear?.permissions).toEqual({ contents: "read", actions: "write" });
    expect(linear?.permissions).not.toHaveProperty("id-token");
    expect(linear?.["timeout-minutes"]).toBe(3);
    expect(linear?.["runs-on"]).toEqual({
      group: "chefgroep-ci-ephemeral",
      labels: "chefgroep-ci-oci",
    });
    expect(linear?.steps).toHaveLength(1);
    expect(linear?.steps?.[0]?.with?.retries).toBe(0);
    expect(linear?.steps?.[0]?.with?.script).toContain(
      "workflow_id: 'linear-release-sync.yml'",
    );
    expect(linear?.steps?.[0]?.with?.script).toContain("ref: tag");
    expect(linear?.steps?.[0]?.with?.script).toContain(
      "inputs: { target: 'production', 'expected-sha': expectedSha }",
    );

    const buildSteps = build?.steps ?? [];
    expect(buildSteps[0]?.name).toBe("Reject retired runtime deploy request");
    expect(buildSteps[0]?.env?.DEPLOY).toBe("${{ inputs.deploy }}");
    expect(buildSteps[0]?.run).toContain('if [ "$DEPLOY" = "true" ]');
    expect(buildSteps[0]?.run).toContain("exit 1");

    const buildCheckout = buildSteps.find((step) => step.name === "Checkout");
    expect(buildCheckout?.with?.["persist-credentials"]).toBe(false);
    expect(buildCheckout?.with?.["fetch-depth"]).toBe(0);

    const installGuiDepsIndex = buildSteps.findIndex(
      (step) => step.name === "Install GUI dependencies",
    );
    const buildPackageIndex = buildSteps.findIndex(
      (step) => step.name === "Build package",
    );
    expect(installGuiDepsIndex).toBeGreaterThan(-1);
    expect(buildPackageIndex).toBeGreaterThan(installGuiDepsIndex);
    const installGuiDeps = buildSteps[installGuiDepsIndex] as
      | {
          name?: string;
          "working-directory"?: string;
          run?: string;
        }
      | undefined;
    expect(installGuiDeps?.["working-directory"]).toBe("gui");
    expect(installGuiDeps?.run).toBe("bun install --frozen-lockfile");

    const rootPkg = JSON.parse(await readText("package.json")) as {
      scripts?: Record<string, string>;
    };
    const prepublishOnly = rootPkg.scripts?.prepublishOnly ?? "";
    expect(prepublishOnly).toContain("bun install --cwd gui --frozen-lockfile");
    expect(prepublishOnly).toContain("bun run typecheck");
    expect(prepublishOnly).toContain("bun run build:gui");
    expect(
      prepublishOnly.indexOf("bun install --cwd gui --frozen-lockfile"),
    ).toBeLessThan(prepublishOnly.indexOf("bun run typecheck"));

    const buildPackage = buildSteps[buildPackageIndex];
    expect(buildPackage?.run).toContain("npm run prepublishOnly");
    expect(buildPackage?.run).toContain("npm pack --dry-run");

    const uploadBuild = buildSteps.find(
      (step) => step.name === "Upload release build artifacts",
    );
    expect(uploadBuild?.uses).toBe(
      "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
    );
    expect(uploadBuild?.with?.["retention-days"]).toBe(1);
    expect(String(uploadBuild?.with?.path ?? "")).toContain("gui/dist");
    expect(String(uploadBuild?.with?.path ?? "")).toContain(
      "src/build-info.json",
    );

    const publishSteps = publish?.steps ?? [];
    const publishCheckout = publishSteps.find(
      (step) => step.name === "Checkout",
    );
    expect(publishCheckout?.with?.["fetch-depth"]).toBe(0);
    expect(publishCheckout?.with?.["persist-credentials"]).toBe(false);

    const downloadBuild = publishSteps.find(
      (step) => step.name === "Download release build artifacts",
    );
    expect(downloadBuild?.uses).toBe(
      "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333",
    );
    expect(downloadBuild?.with?.name).toBe(uploadBuild?.with?.name);

    // Dependency installation and build lifecycle scripts must never run in publish.
    for (const step of publishSteps) {
      expect(findForbiddenPublishInstallLines(step.run ?? "")).toEqual([]);
      const cmdLines = (step.run ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"));
      for (const line of cmdLines) {
        expect(line).not.toContain("npm run prepublishOnly");
      }
    }

    // Homebrew tap bump must not embed HOMEBREW_TAP_TOKEN in any git clone URL.
    const homebrewStep = publishSteps.find(
      (step) => step.name === "Bump Homebrew tap (stable only)",
    );
    expect(homebrewStep).toBeDefined();
    expect(homebrewStep?.if).not.toContain("secrets.");
    expect(homebrewStep?.run).toContain('if [ -z "${HOMEBREW_TAP_TOKEN:-}" ]');
    expect(homebrewStep?.run).toContain(
      "https://github.com/GroepOnline/homebrew-tap.git",
    );
    expect(homebrewStep?.run).not.toMatch(
      /git\s+clone[^\n]*HOMEBREW_TAP_TOKEN/,
    );
    expect(homebrewStep?.run).not.toContain(
      "x-access-token:${HOMEBREW_TAP_TOKEN}",
    );
    expect(homebrewStep?.run).toContain("GIT_ASKPASS=");
    expect(homebrewStep?.run).toContain("trap cleanup EXIT");

    const steps = rollout?.steps ?? [];
    expect(steps.map((step) => step.name)).toEqual([
      "Dispatch GHCR image publish on the release tag",
      "Download exact GHCR run identity",
      "Verify release image identity",
      "Refuse retired live deploy (opt-in)",
    ]);
    const image = steps[0]!;
    const download = steps[1]!;
    const verifyImage = steps[2]!;
    const deploy = steps[3]!;
    // Tag identity is re-read from the API and compared to the published SHA
    // before any image is built for it.
    expect(image.run).toContain("git/ref/tags/${release_tag}");
    expect(image.run).toContain('[ "$tag_sha" != "$RELEASE_SHA" ]');
    expect(image.run).toContain(
      'gh workflow run container.yml --ref "${release_tag}" -f "expected_sha=${RELEASE_SHA}"',
    );
    expect(image.run).not.toContain("--ref main");
    // Dispatch alone is not success: wait for a *new* tag run and verify the
    // published GHCR job, exact commit and tag before marking Release green.
    expect(image.run).toContain(
      'gh run watch "$image_run_id" --interval 10 --exit-status',
    );
    expect(image.run).toContain('if [ -z "$image_run_id" ]; then');
    expect(image.run).toContain('[ "$verified_sha" != "$RELEASE_SHA" ]');
    expect(image.run).toContain('[ "$verified_branch" != "$release_tag" ]');
    expect(image.run).toContain('[ "$published" != "success" ]');
    expect(image.run).toContain(
      'echo "image_run_id=${image_run_id}" >> "$GITHUB_OUTPUT"',
    );
    expect(download.uses).toBe(
      "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333",
    );
    expect(download.with?.name).toBe("release-image");
    expect(download.with?.repository).toBe("${{ github.repository }}");
    expect(download.with?.["run-id"]).toBe(
      "${{ steps.confirm-image.outputs.image_run_id }}",
    );
    expect(verifyImage.run).toContain('"schemaVersion": 1');
    expect(verifyImage.run).toContain(
      '"releaseTag": os.environ["RELEASE_TAG"]',
    );
    expect(verifyImage.run).toContain('"sourceSha": os.environ["SOURCE_SHA"]');
    expect(verifyImage.run).toContain(
      '"imageRunId": os.environ["IMAGE_RUN_ID"]',
    );
    expect(verifyImage.run).toContain('re.fullmatch(r"sha256:[0-9a-f]{64}"');
    // The retired route fails closed and is never dispatched.
    expect(deploy.env?.DEPLOY).toBe("${{ inputs.deploy }}");
    expect(deploy.run).toContain('if [ "$DEPLOY" != "true" ]');
    expect(deploy.run).toContain(
      "deploy=true is disabled because deploy.yml targets retired production host.",
    );
    expect(deploy.run).toContain(
      "Use the separately verified private production deployment contract.",
    );
    expect(deploy.run).not.toContain("gh workflow run deploy.yml");
    expect(deploy.run).toContain("exit 1");
    for (const step of steps) {
      expect(step.run ?? "").not.toContain("${{");
    }
    // The checkout-less rollout must give gh its explicit repository context.
    expect(image.env?.GH_REPO).toBe("${{ github.repository }}");
    expect(image.env?.GH_TOKEN).toBe("${{ github.token }}");
    expect(deploy.env?.GH_TOKEN).toBeUndefined();
    // Only a completed, stable latest release can access the isolated environment
    // and its ChefFactory-scoped app credentials.
    expect(production?.needs).toBe("rollout");
    expect(production?.if).toBe(
      "github.event.inputs.dry-run != 'true' && inputs.tag == 'latest' && !contains(inputs.version, '-')",
    );
    expect(production?.environment).toBe("ocx-production-dispatch");
    expect(production?.permissions).toEqual({ contents: "read" });
    const productionSteps = production?.steps ?? [];
    expect(productionSteps.map((step) => step.name)).toEqual([
      "Require deployment app credentials",
      "Create repository-scoped deployment token",
      "Dispatch private production deployment",
    ]);
    expect(productionSteps[0]?.env?.APP_ID).toBe(
      "${{ secrets.OCX_DEPLOY_APP_ID }}",
    );
    expect(productionSteps[0]?.env?.APP_PRIVATE_KEY).toBe(
      "${{ secrets.OCX_DEPLOY_APP_PRIVATE_KEY }}",
    );
    expect(productionSteps[0]?.run).toContain('if [ -z "$APP_ID" ]');
    const appToken = productionSteps[1]!;
    expect(appToken.uses).toBe(
      "actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc",
    );
    expect(appToken.with).toMatchObject({
      owner: "GroepOnline",
      repositories: "ChefFactory",
      "permission-actions": "write",
      "permission-contents": "read",
    });
    const dispatch = productionSteps[2]!;
    expect(dispatch.run).toContain("ocx-container-deploy.yml");
    for (const field of [
      "release_tag",
      "source_sha",
      "image_digest",
      "npm_run_id",
      "image_run_id",
    ]) {
      expect(dispatch.run).toContain(`-f "${field}=`);
    }
    expect(dispatch.run).toContain(
      "deployment is not proven by this acknowledgement",
    );
    // Dry runs never dispatch anything.
    expect(rollout?.if).not.toContain("always()");
  });

  test("post-publish smoke tolerates npm processing lag but verifies provenance and dist-tag", async () => {
    const workflow = Bun.YAML.parse(
      await readText(".github/workflows/release.yml"),
    ) as {
      jobs: {
        publish: {
          "timeout-minutes": number;
          steps: Array<{
            name?: string;
            env?: Record<string, string>;
            run?: string;
          }>;
        };
      };
    };
    expect(workflow.jobs.publish["timeout-minutes"]).toBe(45);
    const step = workflow.jobs.publish.steps.find(
      (s) => s.name === "Post-publish registry smoke",
    );
    expect(step).toBeDefined();
    expect(step?.env?.NPM_DIST_TAG).toBe("${{ inputs.tag }}");
    const script = step?.run ?? "";
    for (const required of [
      "seq 1 120",
      "Cache-Control: no-cache",
      "registry.npmjs.org/@groeponline%2Fopencodex/",
      "registry.npmjs.org/-/package/@groeponline%2Fopencodex/dist-tags",
      ".gitHead == $sha",
      '.bin.ocx == "bin/ocx.mjs"',
      '.bin.opencodex == "bin/ocx.mjs"',
      ".[$channel] == $version",
      'if [ "$attempt" -lt 120 ]; then sleep 10; fi',
      "do not tag an unverified package",
    ])
      expect(script).toContain(required);
    expect(script).not.toContain("seq 1 30");
  });

  test("release registry probes use pinned npm without inherited authentication", async () => {
    const workflow = Bun.YAML.parse(
      await readText(".github/workflows/release.yml"),
    ) as {
      jobs: {
        build: { steps: { name?: string; run?: string }[] };
        publish: { steps: { name?: string; run?: string }[] };
      };
    };
    const probes: [string, { name?: string; run?: string }[]][] = [
      ["Preflight release metadata", workflow.jobs.build.steps],
      ["Post-publish registry smoke", workflow.jobs.publish.steps],
    ];
    for (const [name, steps] of probes) {
      const script = steps.find((step) => step.name === name)?.run;
      expect(script).toBeDefined();
      expect(script).toContain(
        'npm_bin="${NPM_PUBLISH_BIN:?npm binary was not pinned before bun install}"',
      );
      expect(script).toContain("unset NODE_AUTH_TOKEN");
      expect(script).toContain(
        "printf 'registry=https://registry.npmjs.org/\\n' > \"$NPM_CONFIG_USERCONFIG\"",
      );
      expect(script).toContain('"$npm_bin" view');
      expect(script).not.toMatch(/\bnpm (?:view|dist-tag)\b/);
      expect(script!.indexOf("unset NODE_AUTH_TOKEN")).toBeLessThan(
        script!.indexOf('"$npm_bin" view'),
      );
    }
  });

  test("release workflow gates the exact SHA, channel, and service surface without injection", async () => {
    const workflow = await readText(".github/workflows/release.yml");

    // Least privilege + never cancel a publish mid-flight.
    expect(workflow).toContain("actions: read");
    expect(workflow).toContain("pull-requests: read");
    expect(workflow).toContain(
      "expected-sha is mandatory; refusing to publish an unaudited branch head",
    );
    expect(workflow).toContain("id-token: write");
    expect(workflow).toContain("cancel-in-progress: false");
    expect(workflow).toContain("timeout-minutes: 45");

    // Dry-run first by default; tokenless trusted publishing only.
    expect(workflow).toMatch(/dry-run:[\s\S]*?default: true/);
    // TEMPORARY (GRO-1004): the very first publish of a brand-new npm scope
    // cannot use Trusted Publishing until the publisher exists on npmjs. The
    // bootstrap token is gated behind an explicit first-publish input AND a
    // marker comment, so it cannot silently persist: once the first version is
    // live, remove the input+marker and this reverts to tokenless-only.
    if (workflow.includes("first-publish")) {
      expect(workflow).toContain("FIRST_PUBLISH_NPM_TOKEN");
      expect(workflow).toContain("inputs.first-publish == true");
    } else {
      expect(workflow).not.toContain("secrets.NPM_TOKEN");
      expect(workflow).not.toContain("NODE_AUTH_TOKEN:");
    }
    expect(workflow).toContain("unset NODE_AUTH_TOKEN");
    expect(workflow).toContain("NPM_PUBLISH_BIN");
    expect(workflow).toContain(
      "printf 'registry=https://registry.npmjs.org/\\n'",
    );
    expect(workflow).toContain("OIDC publish failed");
    expect(workflow).toContain("token fallback runs once");
    expect(workflow).not.toContain("token fallback step will retry");
    expect(workflow).toContain("retrying with NPM_TOKEN");
    expect(workflow).toContain("this job does not retry npm publish");
    expect(workflow).toContain("--ignore-scripts");
    expect(workflow).toContain("need_token_fallback");
    const oidcStep = workflow.slice(
      workflow.indexOf("- name: Publish\n"),
      workflow.indexOf("- name: Publish token fallback"),
    );
    expect(oidcStep).not.toContain("NPM_TOKEN:");
    expect(oidcStep).not.toContain("NODE_AUTH_TOKEN:");
    expect(workflow).toContain("- name: Publish token fallback");
    const fallbackStep = workflow.slice(
      workflow.indexOf("- name: Publish token fallback"),
    );
    expect(fallbackStep).toContain(
      "//registry.npmjs.org/:_authToken=\\${NODE_AUTH_TOKEN}",
    );
    expect(fallbackStep).toContain("always-auth=true");

    // Immutable action references.
    expect(workflow).toContain(
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    );
    expect(workflow).toContain(
      "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6",
    );
    expect(workflow).toContain(
      "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
    );
    expect(workflow).not.toMatch(/uses:\s+\S+@(?:v\d+|main|master)\b/);

    // Workflow-dispatch inputs must reach shell code via env, never by direct
    // interpolation into run: source (script-injection hardening).
    const runBlocks = workflow
      .split(/\n {6,}- name: /)
      .filter((block) => block.includes("run: |"));
    for (const block of runBlocks) {
      const runSource = block.slice(block.indexOf("run: |"));
      expect(runSource).not.toContain("${{ inputs.");
    }

    // The service gate must cover the post-restructure service surface and stay
    // in sync with every service-lifecycle.yml push trigger path.
    const gateMatch = workflow.match(/grep -Eq '(\^\([^']+\)\$)'/);
    expect(gateMatch).not.toBeNull();
    const gate = new RegExp(gateMatch![1]!);
    const lifecycle = await readText(".github/workflows/service-lifecycle.yml");
    const pushPaths = lifecycle
      .split("push:")[1]!
      .split("workflow_dispatch:")[0]!
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith('- "'))
      .map((line) => line.slice(3, -1));
    expect(pushPaths.length).toBeGreaterThanOrEqual(6);
    for (const path of pushPaths) {
      expect(gate.test(path)).toBe(true);
    }
    expect(gate.test("src/cli/index.ts")).toBe(true);
    expect(gate.test("src/lib/bun-runtime.ts")).toBe(true);
    expect(gate.test("src/cli.ts")).toBe(true);

    // PR and push triggers must stay path-set identical, and both must cover the
    // pre-restructure compat stub src/cli.ts that the release gate regex checks
    // (devlog 260716_passthrough_followups/020 — a release whose only service change
    // is src/cli.ts must auto-trigger service-lifecycle instead of dead-ending the gate).
    const prPaths = lifecycle
      .split("pull_request:")[1]!
      .split("push:")[0]!
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith('- "'))
      .map((line) => line.slice(3, -1));
    expect([...prPaths].sort()).toEqual([...pushPaths].sort());
    expect(prPaths).toContain("src/cli.ts");
    expect(pushPaths).toContain("src/cli.ts");
    expect(gate.test("src/router.ts")).toBe(false);
    expect(gate.test("docs-site/src/pages/index.astro")).toBe(false);

    // Fork release model: everything publishes from main; prerelease semver
    // (any `-*` suffix) must use dist-tag preview, stable must use latest.
    expect(workflow).toContain("Release must run from main;");
    expect(workflow).toContain(
      "Pre-release versions (${RELEASE_VERSION}) must use dist-tag 'preview'",
    );
    expect(workflow).toContain(
      "Stable releases (${RELEASE_VERSION}) must use dist-tag 'latest'",
    );
    expect(workflow).not.toContain("refs/heads/preview)");
    // Prereleases are restricted to X.Y.Z-preview.N: the update client only parses
    // that suffix, so an -alpha/-beta/-rc publish would never notify preview users.
    expect(workflow).toContain("Pre-release versions must be X.Y.Z-preview.N");
    expect(workflow).toContain("^[0-9]+\\.[0-9]+\\.[0-9]+-preview\\.[0-9]+$");
    // The release helper must dispatch from the only ref the workflow accepts.
    const releaseHelper = await readText("scripts/release.ts");
    expect(releaseHelper).toContain('const releaseBranch = "main"');
    expect(releaseHelper).toContain(
      'const expectedTag = isPrerelease ? "preview" : "latest"',
    );
    expect(releaseHelper).not.toContain('["main", "preview"]');

    // Release notes must include PR categories and the full channel commit range
    // (branch merges + direct commits). Preflight forbids an existing release, so
    // only create (not edit) is wired. Stable releases also carry matching preview notes.
    expect(workflow).toContain("releases/generate-notes");
    expect(workflow).toContain("git log --pretty=format:'- %s (%h)'");
    expect(workflow).toContain(
      'commit_range="${notes_range_start}..${GITHUB_SHA}"',
    );
    expect(workflow).toContain("previous_tag_name=${notes_range_start}");
    expect(workflow).toContain("skipping generate-notes (commits-only notes)");
    expect(workflow).toContain("bun scripts/release-notes.ts strip-carried");
    expect(workflow).toContain("bun scripts/release-notes.ts assemble");
    expect(workflow).toContain(
      "bun scripts/release-notes.ts matching-preview-tags",
    );
    expect(workflow).toContain(
      "bun scripts/release-notes.ts previous-release-tag",
    );
    expect(workflow).toContain("bun scripts/release-notes.ts has-meaningful");
    expect(workflow).toContain("bun scripts/release-notes.ts join-carried");
    expect(workflow).toContain("bun scripts/release-notes.ts credit-takeovers");
    expect(workflow).toContain('if [ -s "$carried_file" ]; then');
    expect(workflow).toContain('if [ -s "$delta_file" ]; then');
    // Preview notes must baseline any prior release (stable or preview), not preview-only.
    expect(workflow).toContain(
      'bun scripts/release-notes.ts previous-release-tag "$RELEASE_VERSION"',
    );
    expect(workflow).not.toMatch(
      /RELEASE_VERSION" == \*-preview\.\*[\s\S]{0,200}grep -- '-preview\\.'/,
    );
    expect(workflow).toContain("releases/tags/");
    expect(workflow).toContain(
      "gh api \"repos/${GITHUB_REPOSITORY}\" --jq '.full_name'",
    );
    expect(workflow).toContain("git merge-base --is-ancestor");
    expect(workflow).toContain("operational error, not a missing release");
    expect(workflow).toContain("not an ancestor");
    expect(workflow).toContain("newest_carried_preview_tag");
    expect(workflow).not.toMatch(/newest_preview_tag="\$preview_carry_tag"/);
    expect(workflow).toContain("--commits");
    expect(workflow).toContain(
      'git tag --list "v${RELEASE_VERSION}-preview.*"',
    );
    expect(workflow).toContain("Carrying preview release notes from");
    // Every subcommand the workflow invokes must be dispatched by the CLI.
    const releaseNotesHelper = await readText("scripts/release-notes.ts");
    const invoked = [
      ...workflow.matchAll(/bun scripts\/release-notes\.ts ([a-z-]+)/g),
    ].map((m) => m[1]!);
    expect(invoked.length).toBeGreaterThan(0);
    for (const cmd of new Set(invoked)) {
      expect(releaseNotesHelper).toContain(`"${cmd}"`);
    }
    expect(workflow).toMatch(
      /gh release create[\s\S]*?--notes-file "\$notes_file"/,
    );
    expect(workflow).not.toContain("gh release edit");
    expect(workflow).not.toContain("--generate-notes");
    // Notes must be assembled before tagging so a notes API failure does not leave
    // a remote tag that blocks release retries at preflight.
    const createStep = workflow
      .split("- name: Create GitHub release")[1]!
      .split(/\n {6}- name:/)[0]!;
    // Preview carry lookup must use tag-specific API status, not `gh release view` stderr prose.
    expect(createStep).toContain("releases/tags/");
    expect(createStep).not.toContain("gh release view");
    // Fail closed: no soft-skip in any spelling around gh api calls in this step.
    for (const line of createStep
      .split("\n")
      .filter((l) => l.includes("gh api"))) {
      expect(line).not.toMatch(/\|\|\s*(true|echo|:)/);
    }
    expect(createStep).not.toContain("set +e\n            pr_notes");
    expect(createStep.indexOf("gh api")).toBeGreaterThan(-1);
    const tagCreate =
      'gh api --method POST "repos/${GITHUB_REPOSITORY}/git/refs"';
    expect(createStep).toContain(tagCreate);
    expect(createStep).toContain('-f "ref=refs/tags/${release_tag}"');
    expect(createStep).toContain('-f "sha=${GITHUB_SHA}"');
    expect(createStep).not.toContain('git tag "$release_tag"');
    expect(createStep).not.toContain(
      'git push origin "refs/tags/${release_tag}"',
    );
    expect(createStep.indexOf('"${assemble_args[@]}"')).toBeLessThan(
      createStep.indexOf(tagCreate),
    );
    // First-channel releases must not call generate-notes without an explicit baseline
    // (GitHub would otherwise pick the newest repo tag, possibly from the other channel).
    // Scope to the single if-block that owns generate-notes; createStep has two
    // `[ -n "$notes_range_start" ]` blocks, so an unanchored [\s\S]* can straddle them.
    const notesBlock = createStep
      .split(/if \[ -n "\$notes_range_start" \]; then/)[1]!
      .split(/\n {10}if \[/)[0]!;
    expect(notesBlock).toContain("previous_tag_name=${notes_range_start}");
    expect(notesBlock).toContain("skipping generate-notes");
    expect(notesBlock).toMatch(/\n {10}else\n/);
  });

  test("npm publication has one entrypoint and the long-lived npm token stays confined to it", async () => {
    // publish-on-tag.yml was a second, tag-triggered publish route that ran on
    // a persistent self-hosted runner with the org NPM_TOKEN in its env. The
    // Release workflow is the only release entrypoint (RELEASE_PROCESS.md), so
    // the legacy route was deleted. Scan every workflow so neither a publish
    // path nor the token can quietly reappear outside release.yml.
    expect(
      await Bun.file(
        new URL(".github/workflows/publish-on-tag.yml", root),
      ).exists(),
    ).toBe(false);

    type Step = {
      name?: string;
      uses?: string;
      run?: string;
      env?: Record<string, unknown>;
    };
    type Job = Record<string, unknown> & {
      "runs-on"?: unknown;
      steps?: Step[];
    };
    type Workflow = Record<string, unknown> & { jobs?: Record<string, Job> };

    const files = readdirSync(
      fileURLToPath(new URL(".github/workflows/", root)),
    )
      .filter((file) => /\.ya?ml$/.test(file))
      .sort();
    expect(files).toContain("release.yml");

    const npmTokenSecret =
      /\bsecrets\s*(?:\.\s*NPM_TOKEN\b|\[\s*['"]NPM_TOKEN['"]\s*\])/;
    const publishCommand =
      /(?:^|[\s;&|(])(?:npm|bun|pnpm|yarn|"?\$\{?npm_bin\}?"?)\s+publish\b/;
    const authAssignment = /\bNODE_AUTH_TOKEN=|\bexport\s+NODE_AUTH_TOKEN\b/;
    // Shell comments and echo messages may name the token; commands may not.
    const commandLines = (run: string | undefined) =>
      (run ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter(
          (line) => line && !line.startsWith("#") && !line.startsWith("echo "),
        );

    const publishSteps: string[] = [];
    const tokenSteps: string[] = [];
    const authAssignmentSteps: string[] = [];
    const authMentionFiles = new Set<string>();
    for (const file of files) {
      const workflow = Bun.YAML.parse(
        await readText(`.github/workflows/${file}`),
      ) as Workflow;
      const workflowLevel = JSON.stringify({ ...workflow, jobs: undefined });
      expect(workflowLevel).not.toMatch(npmTokenSecret);
      expect(workflowLevel).not.toContain("NODE_AUTH_TOKEN");
      for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
        const jobLevel = JSON.stringify({ ...job, steps: undefined });
        expect(jobLevel).not.toMatch(npmTokenSecret);
        expect(jobLevel).not.toContain("NODE_AUTH_TOKEN");
        for (const step of job.steps ?? []) {
          const id = `${file}:${jobId}:${step.name ?? step.uses ?? "<unnamed>"}`;
          const serialized = JSON.stringify(step);
          const lines = commandLines(step.run);
          if (npmTokenSecret.test(serialized)) tokenSteps.push(id);
          if (serialized.includes("NODE_AUTH_TOKEN"))
            authMentionFiles.add(file);
          if (
            Object.hasOwn(step.env ?? {}, "NODE_AUTH_TOKEN") ||
            lines.some((line) => authAssignment.test(line))
          ) {
            authAssignmentSteps.push(id);
          }
          const publishLines = lines.filter((line) =>
            publishCommand.test(line),
          );
          if (publishLines.length === 0) continue;
          publishSteps.push(id);
          // Publishing runs on an ephemeral GitHub-hosted runner, never on a
          // persistent self-hosted one, and never runs package lifecycle scripts.
          expect(JSON.stringify(job["runs-on"])).not.toContain("self-hosted");
          for (const line of publishLines) {
            expect(line).toContain("--ignore-scripts");
          }
        }
      }
    }

    expect(publishSteps).toEqual([
      "release.yml:publish:Publish",
      "release.yml:publish:Publish token fallback",
    ]);
    // Trusted Publishing (OIDC) is always attempted first. Until npm accepts it
    // for release.yml, the isolated fallback step is the only place the
    // long-lived token may appear. Once that fallback is removed, these become
    // empty and the org NPM_TOKEN secret can be revoked.
    expect(tokenSteps).toEqual(["release.yml:publish:Publish token fallback"]);
    expect(authAssignmentSteps).toEqual([
      "release.yml:publish:Publish token fallback",
    ]);
    expect([...authMentionFiles]).toEqual(["release.yml"]);
  });

  /**
   * `enforce-pr-target.yml` had no test at all, and it is the one workflow that
   * mutates a contributor's pull request — it rewrites the title and converts the
   * PR to a draft. It runs on `pull_request` (with trusted default-branch
   * scripts checked out explicitly) so same-repo PRs get the write token while
   * avoiding `pull_request_target` startup failures.
   *
   * These assertions pin the CURRENT behaviour rather than a desired one. The
   * gate is being redesigned (devlog/_plan/260727_governance_intake/040), and a
   * redesign without a characterisation test is how the four review rounds on
   * that plan happened in the first place.
   *
   * They parse the workflow rather than grepping it. Two rounds of adversarial
   * mutation testing broke the string-matching version: `- run : echo pwn` and
   * `- 'uses': owner/action@feature` are valid YAML that no reasonable regex
   * catches, and `// await convertToDraft();` satisfies a substring check while
   * removing the behaviour. A parser sees keys, not spellings.
   */
  type WorkflowStep = Record<string, unknown> & {
    name?: string;
    uses?: string;
    run?: string;
    with?: Record<string, unknown>;
  };
  type WorkflowJob = Record<string, unknown> & {
    "runs-on"?: unknown;
    steps?: WorkflowStep[];
  };
  type WorkflowShape = Record<string, unknown> & {
    on?: { pull_request?: { types?: string[] } };
    permissions?: Record<string, string> | string;
    concurrency?: Record<string, unknown> & { group?: string };
    jobs?: Record<string, WorkflowJob>;
  };

  async function readEnforcePrTarget(): Promise<{
    workflow: WorkflowShape;
    jobs: [string, WorkflowJob][];
    steps: WorkflowStep[];
    allSteps: WorkflowStep[];
    script: string;
  }> {
    const text = await readText(".github/workflows/enforce-pr-target.yml");
    const workflow = Bun.YAML.parse(text) as WorkflowShape;
    const jobs = Object.entries(workflow.jobs ?? {});
    const steps = workflow.jobs?.["enforce-target"]?.steps;
    expect(Array.isArray(steps)).toBe(true);
    // Every step of every job, so a second job cannot smuggle in an unchecked
    // one. `enforce-target` is not privileged here; it is just the one whose
    // script body the behavioural tests read.
    const allSteps = jobs.flatMap(([, job]) => job?.steps ?? []);
    const scriptStep = steps!.find(
      (step) => typeof step.with?.script === "string",
    );
    expect(scriptStep).toBeDefined();
    const script = stripComments(String(scriptStep!.with!.script));
    return { workflow, jobs, steps: steps!, allSteps, script };
  }

  const SCRIPT_LOAD = ["require", "require"] as const;

  /** Reads every allowed-base PR performs before any enforcement writes. */
  function readsAllowedBase(tail: string[] = []): string[] {
    return [
      ...SCRIPT_LOAD,
      "pulls.get",
      "issues.listComments",
      "repos.getCollaboratorPermissionLevel",
      "repos.compareCommitsWithBasehead",
      "repos.compareCommitsWithBasehead",
      ...tail,
    ];
  }

  /** Reads for a PR whose base is outside the allow-list (no ancestry compares). */
  function readsWrongBase(tail: string[] = []): string[] {
    return [
      ...SCRIPT_LOAD,
      "pulls.get",
      "issues.listComments",
      "repos.getCollaboratorPermissionLevel",
      "pulls.list",
      ...tail,
    ];
  }

  /** Like readsAllowedBase but with a second listComments page from paginate. */
  function readsAllowedBasePaged(tail: string[] = []): string[] {
    return [
      ...SCRIPT_LOAD,
      "pulls.get",
      "issues.listComments",
      "issues.listComments",
      "repos.getCollaboratorPermissionLevel",
      "repos.compareCommitsWithBasehead",
      "repos.compareCommitsWithBasehead",
      ...tail,
    ];
  }

  /**
   * Drop JavaScript comments so a commented-out call cannot satisfy a "calls X"
   * assertion. Both forms matter: an audit round removed the draft conversion
   * with `// await convertToDraft();` and then again with the block form
   * `/* await convertToDraft(); *\/`, and a line-only stripper caught just the
   * first.
   *
   * Quoting has to be tracked rather than pattern-matched. The script builds a
   * message containing `https://…`, so a naive `line.replace(/\/\/.*$/, "")`
   * truncates that string literal and quietly weakens everything after it.
   * Newlines are preserved so failure output still points at the right line.
   */
  function stripComments(source: string): string {
    let out = "";
    let quote: string | null = null;
    let block = false;

    for (let i = 0; i < source.length; i += 1) {
      const char = source[i]!;
      const next = source[i + 1];

      if (block) {
        if (char === "*" && next === "/") {
          block = false;
          i += 1;
          continue;
        }
        if (char === "\n") out += char;
        continue;
      }

      if (quote) {
        out += char;
        if (char === "\\") {
          if (next !== undefined) {
            out += next;
            i += 1;
          }
          continue;
        }
        if (char === quote) quote = null;
        continue;
      }

      if (char === '"' || char === "'" || char === "`") {
        quote = char;
        out += char;
        continue;
      }
      if (char === "/" && next === "*") {
        block = true;
        i += 1;
        continue;
      }
      if (char === "/" && next === "/") {
        while (i < source.length && source[i] !== "\n") i += 1;
        out += "\n";
        continue;
      }
      out += char;
    }

    return out;
  }

  /**
   * Enumerate what the workflow IS, not what it must not be.
   *
   * Three audit rounds killed the deny-list approach. Each round the author
   * closed the named holes and each round the next auditor found more, because
   * "assert this key is absent" only ever covers keys someone thought of. Round
   * three alone landed fourteen: `if: false` on the job, `if: false` on the
   * step, `runs-on: self-hosted`, `container: node:22`, a `strategy.matrix`,
   * `outputs.leaked: ${{ github.token }}`, a `<<:` merge key that smuggles in
   * `if: false`, `github-token: ${{ secrets.SOME_PAT }}` beside `script`,
   * `result-encoding`, a job-level `env:` carrying the PR title, and
   * `cancel-in-progress`.
   *
   * Every one of those is a KEY THAT WAS NOT THERE BEFORE. So pin the key sets
   * exactly. A new key — any new key, including one invented after this test
   * was written — fails here and gets read by a human. That is the property a
   * characterisation test on a privileged workflow actually needs.
   */
  test("PR target enforcement's structure is an exact allowlist, not a deny-list", async () => {
    const { workflow, jobs, steps } = await readEnforcePrTarget();

    // Top level: these five keys and nothing else.
    expect(Object.keys(workflow).sort()).toEqual([
      "concurrency",
      "jobs",
      "name",
      "on",
      "permissions",
    ]);

    // Uses `pull_request` (avoiding `pull_request_target` startup_failure under
    // repo Actions policy) while still checking out only default-branch trusted scripts.
    expect(Object.keys(workflow.on ?? {})).toEqual(["pull_request"]);

    // And the trigger is exactly a `types:` list — nothing else.
    //
    // Every other level here is pinned by exact key-set equality; this one was
    // not, and a review round walked straight through the hole. `branches: [main]`
    // narrows the gate to PRs against `main`, so one opened against `preview`
    // sails past unenforced. `paths:` is worse: the gate then fires only when
    // particular files change, which on a docs-only PR means never. Both are
    // additive, both look like ordinary scoping in a diff, and neither failed a
    // single assertion.
    expect(Object.keys(workflow.on?.pull_request ?? {})).toEqual(["types"]);

    // Exactly the scopes this gate needs. `pull-requests: write` covers title
    // and comment updates. `contents: write` is required for the draft GraphQL
    // mutations with GITHUB_TOKEN (#626: "Resource not accessible by integration"
    // when contents was unset). Asserting the whole object pins both presence
    // and the absence of anything broader (write-all, contents alone, …).
    expect(workflow.permissions).toEqual({
      contents: "write",
      "pull-requests": "write",
    });

    // One run per PR, so two rapid events cannot race on the title/draft state,
    // and no `cancel-in-progress` — cancelling the in-flight run mid-mutation is
    // how the bot ends up having prefixed the title but not recorded that it did.
    expect(workflow.concurrency).toEqual({
      group: "enforce-pr-target-${{ github.event.pull_request.number }}",
    });

    // One job, and it is this one. An audit round added a `sidecar:` job that
    // inherited the PR-write token and un-drafted the PR — every assertion below
    // still passed, because they only ever looked at `enforce-target`.
    expect(jobs.map(([name]) => name)).toEqual(["enforce-target"]);

    // The job is exactly a runner plus steps. No `if:` (which silently disables
    // the whole gate), no `permissions:` (a job-level block overrides the narrow
    // workflow-level one), no `container:`/`strategy:`/`outputs:`/`env:`/
    // `defaults:`, and no `<<:` merge key to reintroduce any of them sideways.
    const [, job] = jobs[0]!;
    expect(Object.keys(job).sort()).toEqual(["runs-on", "steps"]);
    expect(job["runs-on"]).toBe("ubuntu-latest");

    // Checkout trusted scripts, then run the gate. Anything more is an extra
    // privileged action nobody reviewed.
    expect(steps).toHaveLength(2);
    const [checkout, scriptStep] = steps as [WorkflowStep, WorkflowStep];
    expect(Object.keys(checkout).sort()).toEqual(["name", "uses", "with"]);
    expect(checkout.uses).toBe(
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    );
    expect(Object.keys(checkout.with ?? {}).sort()).toEqual([
      "persist-credentials",
      "ref",
      "sparse-checkout",
    ]);
    expect(checkout.with).toEqual({
      ref: "${{ github.event.repository.default_branch }}",
      "persist-credentials": false,
      "sparse-checkout": ".github/scripts",
    });

    expect(Object.keys(scriptStep).sort()).toEqual(["name", "uses", "with"]);

    // `github-script` is the action, pinned to a 40-hex commit SHA: this
    // workflow hands a write token to whatever the ref resolves to, so a tag or
    // branch is a mutable dependency.
    expect(scriptStep.uses).toMatch(/^actions\/github-script@[0-9a-f]{40}$/);

    // `script` is the only input. `github-token:` swaps the restricted
    // `GITHUB_TOKEN` for an arbitrary PAT, and every other input changes how the
    // action behaves with that token in hand.
    expect(Object.keys(scriptStep.with ?? {})).toEqual(["script"]);
  });

  /**
   * `${{ }}` is interpolated by Actions into the script text BEFORE node sees
   * it, so a PR title containing a backtick or a quote is code, not data. This
   * is the canonical `pull_request_target` script-injection sink, and the round
   * three audit walked straight through it with
   * `const injected = "${{ github.event.pull_request.title }}";`.
   *
   * The script body must contain no expression syntax at all. It already reads
   * everything it needs from the `context` object at runtime.
   */
  test("PR target enforcement's script interpolates nothing from the event", async () => {
    const { steps } = await readEnforcePrTarget();
    const scriptStep = steps.find(
      (step) => typeof step.with?.script === "string",
    );
    const rawScript = String(scriptStep?.with?.script ?? "");
    expect(rawScript).not.toContain("${{");
  });

  test("PR target enforcement reacts to the events that can change the verdict", async () => {
    const { workflow, script } = await readEnforcePrTarget();

    // `edited` is what catches a retarget; `ready_for_review` is what re-applies
    // the draft when someone undoes it by hand. Dropping either silently makes
    // the gate one-shot.
    const types = workflow.on?.pull_request?.types ?? [];
    expect([...types].sort()).toEqual([
      "edited",
      "opened",
      "ready_for_review",
      "reopened",
      "synchronize",
    ]);

    // The verdict is a live PR read plus ancestry/description checks.
    expect(script).toContain("github.rest.pulls.get");
    expect(script).toContain("collectPrQualityFailures");
    expect(script).toContain(
      "github.rest.repos.getCollaboratorPermissionLevel",
    );
    expect(script).toContain("github.rest.repos.compareCommitsWithBasehead");
    // The allow-list is the gate's whole policy, so it is pinned by value and
    // not just by shape: a widened list is the one edit that opens every base
    // at once while every behavioural scenario below still passes.
    expect(script).toMatch(/const ALLOWED_BASES = \["main"\];/);
    expect(script).toMatch(/const DEFAULT_BASE = "main";/);
    // The retired dev-promotion exception is gone for good. It was also dead
    // logic — promotionBase required base `main`, which the allow-list already
    // accepts — so removal is behaviour-neutral by construction. These pins
    // keep it from being silently reintroduced.
    expect(script).not.toContain("isSameGithubRepo");
    expect(script).not.toContain("promotionBase");
    const quality = await readText(".github/scripts/pr-quality.cjs");
    expect(quality).not.toContain("isSameGithubRepo");
    expect(quality).not.toContain("promotionBase");
    expect(quality).toMatch(
      /const wrongBase = !allowedBases\.includes\(baseRef\) && !stackedBase;/,
    );

    // Every mutation targets the PR the event fired for. `pull_number` is the
    // only handle the script has, and an audit round repointed it at
    // `Number(context.payload.pull_request.title)` — a value the PR author
    // controls, which turns the bot into a write primitive against any PR
    // number the author can name. Bind it to the immutable event field.
    expect(script).toMatch(
      /const pull_number = context\.payload\.pull_request\.number;/,
    );
    expect(script.match(/pull_number\s*=/g) ?? []).toHaveLength(1);

    // Nothing may write back into the fetched PR. The audit round preserved the
    // required comparison line verbatim and defeated it one line earlier with
    // `pr.base.ref = EXPECTED_BASE;` — the literal was still there, the verdict
    // was still always false. `pr` is read-only evidence, so no assignment to
    // any of its fields may exist.
    expect(script).not.toMatch(/\bpr\.[A-Za-z_$][\w$.]*\s*=(?!=)/);
  });

  /**
   * Every write this workflow performs, and exactly which fields it may carry.
   *
   * The audit found two argument-level bypasses that nothing above catches,
   * because both leave the call site's shape intact:
   *
   *   - `issue_number: 1` on the comment call, retargeting the bot's comment at
   *     an unrelated issue;
   *   - `base: "main"` added to the title update, so the gate that exists to
   *     stop wrong-branch PRs quietly retargets them itself.
   *
   * The second is the worse one: `pulls.update` accepts `base`, `state`, and
   * `body`, so an unconstrained argument list on a write token means the bot can
   * retarget or close any PR it is invoked on. Pin the argument names.
   */
  test("PR target enforcement's writes carry only the fields they need", async () => {
    const { script } = await readEnforcePrTarget();

    // Parse each `await github.rest.X.Y({ ... })` call and collect its top-level
    // argument names by brace-depth, so nested objects do not leak in.
    function callArgs(callee: string): string[][] {
      const found: string[][] = [];
      const pattern = new RegExp(
        `${callee.replaceAll(".", "\\.")}\\(\\s*\\{`,
        "g",
      );
      for (const match of script.matchAll(pattern)) {
        let depth = 1;
        let i = match.index! + match[0].length;
        const start = i;
        for (; i < script.length && depth > 0; i += 1) {
          const char = script[i]!;
          if (char === "{" || char === "(" || char === "[") depth += 1;
          else if (char === "}" || char === ")" || char === "]") depth -= 1;
        }
        const body = script.slice(start, i - 1);
        const names: string[] = [];
        let nest = 0;
        for (const line of body.split("\n")) {
          const trimmed = line.trim();
          const key = /^([A-Za-z_$][\w$]*)\s*(?::|,|$)/.exec(trimmed);
          if (nest === 0 && key) names.push(key[1]!);
          for (const char of line) {
            if (char === "{" || char === "[" || char === "(") nest += 1;
            else if (char === "}" || char === "]" || char === ")") nest -= 1;
          }
        }
        found.push(names.sort());
      }
      return found;
    }

    // The two title rewrites — one adds the prefix, one removes it on a correct
    // retarget. `base`, `state`, and `body` are all accepted by this endpoint
    // and none of them belong here.
    expect(callArgs("github.rest.pulls.update")).toEqual([
      ["owner", "pull_number", "repo", "title"],
      ["owner", "pull_number", "repo", "title"],
      ["owner", "pull_number", "repo", "title"],
    ]);

    // Both comment writes address the PR being enforced, by its own number.
    expect(callArgs("github.rest.issues.createComment")).toEqual([
      ["body", "issue_number", "owner", "repo"],
    ]);
    expect(callArgs("github.rest.issues.updateComment")).toEqual([
      ["body", "comment_id", "owner", "repo"],
    ]);

    // …and the number is `pull_number`, not a literal. `issue_number: 1` has the
    // same shape as `issue_number: pull_number` and points somewhere else.
    expect(script).toMatch(/issue_number:\s*pull_number\b/);
    expect(script).not.toMatch(/issue_number:\s*\d/);

    // These are the only three mutating REST calls. A fourth is a new write
    // nobody reviewed. `pulls.list` is a stacked-base read, not a write.
    const restWrites = [...script.matchAll(/github\.rest\.[\w.]+/g)]
      .map((match) => match[0])
      .filter(
        (name) =>
          !name.endsWith(".get") &&
          !name.endsWith(".list") &&
          !name.endsWith(".listComments") &&
          name !== "github.rest.repos.getCollaboratorPermissionLevel" &&
          name !== "github.rest.repos.compareCommitsWithBasehead",
      );
    expect([...new Set(restWrites)].sort()).toEqual([
      "github.rest.issues.createComment",
      "github.rest.issues.updateComment",
      "github.rest.pulls.update",
    ]);
  });

  /**
   * Run the script instead of reading it.
   *
   * Four audit rounds established that pinning JavaScript by text does not
   * work. Every one of these defeated a regex while leaving the strings it
   * matched on intact:
   *
   *     const upd = github.rest.pulls.update; await upd({ base: "main" })
   *     github.rest["pulls"]["update"]({ base: "main" })
   *     github.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", …)
   *     await github.rest.pulls.update({ ...{ base: "main" }, owner, … })
   *     Object.assign(pr.base, { ref: EXPECTED_BASE })
   *     if (false) { …the entire body… }
   *     try { …the entire body… } catch {}
   *
   * A recording client does not care how the call was spelled. It records what
   * came out. `if (false)` and a swallowed exception show up as an empty call
   * list, and a smuggled `base: "main"` shows up in the arguments.
   */
  describe("PR target enforcement, executed", () => {
    async function run(options: Parameters<typeof runEnforcePrTarget>[1]) {
      const { script } = await readEnforcePrTarget();
      return runEnforcePrTarget(script, options);
    }

    /**
     * Run an arbitrary body in the same scope the workflow script gets, and
     * hand back what it returned.
     *
     * This is how a test asks "what would a mutation see from in there?"
     * without guessing. Round eight's three findings were all probes for a
     * binding that answers differently on the runner than in the harness, so
     * the check that closes them has to be able to look from the same place.
     */
    async function runProbe(body: string): Promise<Record<string, unknown>> {
      const result = await runEnforcePrTarget(body, {
        pr: { base: { ref: "main" } },
      });
      return result.returnValue as Record<string, unknown>;
    }

    const BOT = "github-actions[bot]";
    const MARKER = "<!-- pr-quality-enforcer -->";
    const LEGACY_MARKER = "<!-- wrong-branch-enforcer -->";

    function botComment(state: Record<string, unknown>, title = "Add a thing") {
      return {
        id: 7,
        user: { login: BOT },
        body: [
          LEGACY_MARKER,
          `<!-- wrong-branch-enforcer-state:${JSON.stringify(state)} -->`,
          `about ${title}`,
        ].join("\n"),
      };
    }

    test("a PR targeting main is left completely alone", async () => {
      const result = await run({ pr: { base: { ref: "main" } } });

      // Reads only. If a rewrite adds a write here, it appears in this list.
      expect(methodsOf(result)).toEqual(readsAllowedBase());
      expect(result.logs.join(" ")).toContain("All PR quality gates passed");
    });

    const HEAD_SHA = "3f1c0de0a6a4d0a3f9a1b2c3d4e5f60718293a4b";
    const ANCESTRY_FAIL_COMPARES = {
      [`main...${HEAD_SHA}`]: { ahead_by: 5, behind_by: 44 },
    } as const;

    test("wrong ancestry fails a stale main-targeted PR without title prefix", async () => {
      const result = await run({
        pr: { base: { ref: "main" } },
        authorPermission: "read",
        compareByBasehead: ANCESTRY_FAIL_COMPARES,
      });

      expect(methodsOf(result)).toEqual(
        readsAllowedBase([
          "issues.createComment",
          "issues.updateComment",
          "graphql",
          "issues.updateComment",
          "issues.updateComment",
        ]),
      );
      expect(callsTo(result, "pulls.update")).toEqual([]);
      const commentBody = lastEnforcerCommentBody(result);
      expect(commentBody).toContain("Wrong branch ancestry");
      expect(commentBody).not.toContain("Wrong target branch");
      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        true,
      );
      expect(result.warnings.some((w) => w.includes("wrong ancestry"))).toBe(
        true,
      );
    });

    test("maintainers skip ancestry enforcement with the same compares", async () => {
      const result = await run({
        pr: { base: { ref: "main" } },
        authorPermission: "write",
        compareByBasehead: ANCESTRY_FAIL_COMPARES,
      });

      expect(methodsOf(result)).toEqual(readsAllowedBase());
      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        false,
      );
    });

    test("empty PR description fails and drafts", async () => {
      const result = await run({ pr: { base: { ref: "main" }, body: "" } });

      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        true,
      );
      expect(lastEnforcerCommentBody(result)).toContain(
        "Pull request description",
      );
      expect(lastEnforcerCommentBody(result)).toContain("body is empty");
      expect(callsTo(result, "graphql")).toHaveLength(1);
    });

    test("literal backslash-n in the body fails the description gate", async () => {
      const result = await run({
        pr: {
          base: { ref: "main" },
          body: "## Summary\\n\\nThis uses escaped newlines instead of real breaks.\\n\\n## Test plan\\n\\nAlso escaped here.",
        },
      });

      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        true,
      );
      expect(lastEnforcerCommentBody(result)).toContain(
        "literal `\\n` escape sequences",
      );
    });

    test("clears prior bot state when every gate passes again", async () => {
      const result = await run({
        pr: { base: { ref: "main" }, draft: true },
        comments: [
          botComment({
            version: 1,
            active: true,
            autoDraftedByBot: true,
            titlePrefixedByBot: false,
            ancestryFailed: true,
            descriptionFailed: true,
          }),
        ],
      });

      expect(methodsOf(result)).toEqual(
        readsAllowedBase(["graphql", "issues.updateComment"]),
      );
      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        false,
      );
      const [cleared] = callsTo(result, "issues.updateComment") as [
        { body: string },
      ];
      expect(cleared.body).toContain('"active":false');
      expect(cleared.body).toContain("PR quality gates passed");
    });

    test("every base outside the allow-list is still blocked", async () => {
      // Widening a list is a one-token edit, and the danger is widening it too
      // far. These are the bases a contributor actually reaches for: the
      // release branch, its old name, the prerelease train, the retired Go
      // native-port line, and a topic branch. None of them is an integration
      // line any more — `main` is the only one.
      for (const ref of ["dev", "master", "preview", "dev2-go", "feature/x"]) {
        const result = await run({
          pr: { base: { ref }, title: "Add a thing", draft: false },
        });

        expect(methodsOf(result)).toEqual(
          readsWrongBase([
            "issues.createComment",
            "pulls.update",
            "issues.updateComment",
            "graphql",
            "issues.updateComment",
            "issues.updateComment",
          ]),
        );
        expect(lastEnforcerCommentBody(result)).toContain(`\`${ref}\``);
        expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
          true,
        );
      }
    });

    test("a PR retargeted from dev to main is restored, not left prefixed", async () => {
      // A contributor who follows the bot's own instruction must end up with
      // their original title and ready state back. If the restoration path
      // does not fire, they are left with a permanently renamed, drafted PR
      // and no state to explain it.
      const result = await run({
        pr: {
          base: { ref: "main" },
          draft: true,
          title: "[WRONG BRANCH] Port the runtime entry",
        },
        comments: [
          botComment({
            version: 1,
            active: true,
            autoDraftedByBot: true,
            titlePrefixedByBot: true,
          }),
        ],
      });

      expect(methodsOf(result)).toEqual(
        readsAllowedBase(["pulls.update", "graphql", "issues.updateComment"]),
      );
      expect(callsTo(result, "pulls.update")).toEqual([
        {
          owner: "GroepOnline",
          repo: "opencodex",
          pull_number: 42,
          title: "Port the runtime entry",
        },
      ]);
      const [cleared] = callsTo(result, "issues.updateComment") as [
        { body: string },
      ];
      expect(cleared.body).toContain('"active":false');
      // The confirmation names where the PR actually went, read from the live
      // PR rather than assumed.
      expect(cleared.body).toContain("now targets `main`");
    });

    test("a PR moved from main back to dev is enforced again from a cleared state", async () => {
      // The other half of the round trip. After a restoration the marker is
      // inactive, so a move back out has to build fresh state rather than
      // reuse the cleared one, and must not stack a second prefix.
      const result = await run({
        pr: {
          base: { ref: "dev" },
          draft: false,
          title: "Port the runtime entry",
        },
        comments: [
          botComment({
            version: 1,
            active: false,
            autoDraftedByBot: false,
            titlePrefixedByBot: false,
          }),
        ],
      });

      expect(methodsOf(result)).toEqual(
        readsWrongBase([
          "issues.updateComment",
          "pulls.update",
          "issues.updateComment",
          "graphql",
          "issues.updateComment",
          "issues.updateComment",
        ]),
      );
      expect(callsTo(result, "pulls.update")).toEqual([
        {
          owner: "GroepOnline",
          repo: "opencodex",
          pull_number: 42,
          title: "[WRONG BRANCH] Port the runtime entry",
        },
      ]);
      expect(lastEnforcerCommentBody(result)).toContain('"active":true');
      expect(lastEnforcerCommentBody(result)).toContain(
        '"autoDraftedByBot":true',
      );
      expect(lastEnforcerCommentBody(result)).toContain(
        '"titlePrefixedByBot":true',
      );
      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        true,
      );
    });

    test("the wrong-target explanation names the one allowed base", async () => {
      // `main` is the only integration line, so the instruction has to name it
      // without offering an alternative the gate would then reject.
      const result = await run({
        pr: { base: { ref: "dev" }, title: "Add a thing", draft: false },
      });
      const commentBody = lastEnforcerCommentBody(result);

      expect(commentBody).toContain("must target one of `main`");
      expect(commentBody).toContain("Please retarget this PR to `main`");
      expect(commentBody).not.toContain("dev2-go");
    });

    test("a head named dev onto main passes wrong-base only via the allow-list", async () => {
      // The dev → main promotion exception was removed with the branch. A head
      // named `dev` gets no special treatment: this passes only because `main`
      // is the allow-listed base, exactly like any other head.
      const result = await run({
        pr: {
          base: { ref: "main" },
          head: {
            ref: "dev",
            repo: {
              id: 1001,
              name: "opencodex",
              full_name: "GroepOnline/opencodex",
              owner: { login: "GroepOnline" },
            },
          },
          title: "Promote 1.2.3 to main",
          draft: false,
        },
      });

      expect(methodsOf(result)).toEqual(readsAllowedBase());
      expect(callsTo(result, "pulls.update")).toEqual([]);
      expect(callsTo(result, "graphql")).toEqual([]);
      expect(result.logs.join(" ")).toContain("All PR quality gates passed");
      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        false,
      );
    });

    test("a fork head named main targeting dev stays wrong-base", async () => {
      const result = await run({
        pr: {
          base: { ref: "dev" },
          head: { ref: "main" },
          title: "Promote 1.2.3 to main",
          draft: false,
        },
      });

      expect(methodsOf(result)).toEqual(
        readsWrongBase([
          "issues.createComment",
          "pulls.update",
          "issues.updateComment",
          "graphql",
          "issues.updateComment",
          "issues.updateComment",
        ]),
      );
      expect(lastEnforcerCommentBody(result)).toContain("Wrong target branch");
      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        true,
      );
    });

    test("a feature head targeting dev is wrong-base", async () => {
      const result = await run({
        pr: {
          base: { ref: "dev" },
          head: { ref: "feat/other" },
          title: "Add a thing",
          draft: false,
        },
      });

      expect(methodsOf(result)).toEqual(
        readsWrongBase([
          "issues.createComment",
          "pulls.update",
          "issues.updateComment",
          "graphql",
          "issues.updateComment",
          "issues.updateComment",
        ]),
      );
      expect(lastEnforcerCommentBody(result)).toContain("Wrong target branch");
      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        true,
      );
    });

    test("a PR targeting dev is prefixed, drafted, and explained — and nothing else", async () => {
      const result = await run({
        pr: { base: { ref: "dev" }, title: "Add a thing", draft: false },
      });

      // Pending ownership first, then title prefix, then claim autoDraftedByBot and
      // checkpoint before convertToDraft so a successful convert followed by a
      // failed comment still restores later.
      expect(methodsOf(result)).toEqual(
        readsWrongBase([
          "issues.createComment",
          "pulls.update",
          "issues.updateComment",
          "graphql",
          "issues.updateComment",
          "issues.updateComment",
        ]),
      );

      // The title update carries the title and nothing else. `base`, `state`
      // and `body` are all accepted by this endpoint; an audit round added
      // `base: "main"` here and no static assertion caught it.
      expect(callsTo(result, "pulls.update")).toEqual([
        {
          owner: "GroepOnline",
          repo: "opencodex",
          pull_number: 42,
          title: "[WRONG BRANCH] Add a thing",
        },
      ]);

      // The first comment create addresses this PR, by its own number.
      const [created] = callsTo(result, "issues.createComment") as [
        { issue_number: number; body: string },
      ];
      expect(created.issue_number).toBe(42);
      expect(created.body).toContain(MARKER);
      const commentBody = lastEnforcerCommentBody(result);
      expect(commentBody).toContain("@contributor");
      expect(commentBody).toContain('"autoDraftedByBot":true');

      // The only GraphQL mutation is the draft conversion — not a retarget.
      const [draft] = callsTo(result, "graphql") as [
        { query: string; variables: unknown },
      ];
      expect(draft.query).toContain("convertPullRequestToDraft");
      expect(draft.query).not.toContain("updatePullRequest");
      expect(draft.variables).toEqual({ pullRequestId: "PR_kwDOnode42" });

      // Wrong-base runs must fail the required check even when mutations succeed.
      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        true,
      );
    });

    test("a stacked PR targeting another open PR head is not wrong-base", async () => {
      const parentHead = "feature/parent-stack";
      const result = await run({
        pr: {
          number: 42,
          base: {
            ref: parentHead,
            repo: { name: "opencodex", owner: { login: "GroepOnline" } },
          },
          title: "Stacked child",
          draft: false,
        },
        openPulls: [
          {
            number: 41,
            head: {
              ref: parentHead,
              repo: { name: "opencodex", owner: { login: "GroepOnline" } },
            },
          },
        ],
      });

      expect(methodsOf(result)).toEqual(readsWrongBase());
      expect(callsTo(result, "pulls.update")).toEqual([]);
      expect(callsTo(result, "graphql")).toEqual([]);
      expect(result.logs.join(" ")).toContain("treating as stacked");
      expect(result.logs.join(" ")).toContain("All PR quality gates passed");
      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        false,
      );
    });

    test("a stacked parent found on open-PR page two is still exempt", async () => {
      const parentHead = "feature/parent-page-two";
      const filler = Array.from({ length: 100 }, (_, i) => ({
        number: 1000 + i,
        head: {
          ref: `feature/filler-${i}`,
          repo: { name: "opencodex", owner: { login: "GroepOnline" } },
        },
      }));
      const result = await run({
        pr: {
          number: 42,
          base: {
            ref: parentHead,
            repo: { name: "opencodex", owner: { login: "GroepOnline" } },
          },
          title: "Stacked child beyond page one",
          draft: false,
        },
        openPullPages: [
          filler,
          [
            {
              number: 41,
              head: {
                ref: parentHead,
                repo: { name: "opencodex", owner: { login: "GroepOnline" } },
              },
            },
          ],
        ],
      });

      const listPages = callsTo(result, "pulls.list").map((args) =>
        Number((args as { page?: number }).page ?? 1),
      );
      expect(listPages).toEqual([1, 2]);
      expect(methodsOf(result).filter((m) => m === "pulls.list")).toHaveLength(
        2,
      );
      expect(callsTo(result, "pulls.update")).toEqual([]);
      expect(result.logs.join(" ")).toContain("treating as stacked");
      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        false,
      );
    });

    test("a non-main base with no open parent PR is still wrong-base", async () => {
      const result = await run({
        pr: {
          base: { ref: "feature/orphan" },
          title: "Orphan stack",
          draft: false,
        },
        openPulls: [
          {
            number: 99,
            head: {
              ref: "feature/other",
              repo: { name: "opencodex", owner: { login: "GroepOnline" } },
            },
          },
        ],
      });

      expect(methodsOf(result)).toEqual(
        readsWrongBase([
          "issues.createComment",
          "pulls.update",
          "issues.updateComment",
          "graphql",
          "issues.updateComment",
          "issues.updateComment",
        ]),
      );
      expect(callsTo(result, "pulls.update")).toEqual([
        {
          owner: "GroepOnline",
          repo: "opencodex",
          pull_number: 42,
          title: "[WRONG BRANCH] Orphan stack",
        },
      ]);
      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        true,
      );
    });

    test("a PR that was already a draft is not un-drafted afterwards", async () => {
      const wrong = await run({
        pr: { base: { ref: "dev" }, draft: true },
      });

      // No draft conversion: it is already a draft. Pending ownership first,
      // then title prefix, then final explanation. State records that the bot
      // did not draft — which stops restore from marking it ready.
      expect(methodsOf(wrong)).toEqual(
        readsWrongBase([
          "issues.createComment",
          "pulls.update",
          "issues.updateComment",
        ]),
      );
      expect(lastEnforcerCommentBody(wrong)).toContain(
        '"autoDraftedByBot":false',
      );
      expect(wrong.warnings.some((w) => w.startsWith("setFailed:"))).toBe(true);

      // Now retarget it correctly, feeding that state back in.
      const restored = await run({
        pr: {
          base: { ref: "main" },
          draft: true,
          title: "[WRONG BRANCH] Add a thing",
        },
        comments: [
          botComment({
            version: 1,
            active: true,
            autoDraftedByBot: false,
            titlePrefixedByBot: true,
          }),
        ],
      });

      // The prefix comes off; the draft stays. No GraphQL at all.
      expect(methodsOf(restored)).toEqual(
        readsAllowedBase(["pulls.update", "issues.updateComment"]),
      );
      expect(callsTo(restored, "pulls.update")).toEqual([
        {
          owner: "GroepOnline",
          repo: "opencodex",
          pull_number: 42,
          title: "Add a thing",
        },
      ]);
    });

    test("a corrected PR gets its title and ready state back", async () => {
      const result = await run({
        pr: {
          base: { ref: "main" },
          draft: true,
          title: "[WRONG BRANCH] Add a thing",
        },
        comments: [
          botComment({
            version: 1,
            active: true,
            autoDraftedByBot: true,
            titlePrefixedByBot: true,
          }),
        ],
      });

      expect(methodsOf(result)).toEqual(
        readsAllowedBase(["pulls.update", "graphql", "issues.updateComment"]),
      );
      expect(callsTo(result, "pulls.update")).toEqual([
        {
          owner: "GroepOnline",
          repo: "opencodex",
          pull_number: 42,
          title: "Add a thing",
        },
      ]);
      const [ready] = callsTo(result, "graphql") as [{ query: string }];
      expect(ready.query).toContain("markPullRequestReadyForReview");

      // The comment is edited in place, and the state is cleared so a later
      // run does not try to restore twice.
      const [update] = callsTo(result, "issues.updateComment") as [
        { comment_id: number; body: string },
      ];
      expect(update.comment_id).toBe(7);
      expect(update.body).toContain('"active":false');
      expect(update.body).toContain("PR quality gates passed");
    });

    test("only this workflow's own prefix is removed, not a contributor's edits", async () => {
      const result = await run({
        pr: {
          base: { ref: "main" },
          draft: false,
          title: "[WRONG BRANCH] Add a thing (v2)",
        },
        comments: [
          botComment({
            version: 1,
            active: true,
            autoDraftedByBot: false,
            titlePrefixedByBot: true,
          }),
        ],
      });

      expect(callsTo(result, "pulls.update")).toEqual([
        {
          owner: "GroepOnline",
          repo: "opencodex",
          pull_number: 42,
          title: "Add a thing (v2)",
        },
      ]);
    });

    test("a rerun on an already-handled PR does not stack prefixes or re-draft", async () => {
      const result = await run({
        pr: {
          base: { ref: "dev" },
          draft: true,
          title: "[WRONG BRANCH] Add a thing",
        },
        comments: [
          botComment({
            version: 1,
            active: true,
            autoDraftedByBot: true,
            titlePrefixedByBot: true,
          }),
        ],
      });

      // The comment is refreshed (pending + final); title and draft are already right.
      expect(methodsOf(result)).toEqual(
        readsWrongBase(["issues.updateComment", "issues.updateComment"]),
      );
    });

    test("the verdict comes from the fetched PR, not the stale event payload", async () => {
      // The event fired when the PR still targeted main; by the time the job
      // runs it has been retargeted to dev. The workflow refetches for exactly
      // this reason, and an audit round undid that with
      // `Object.assign(pr, context.payload.pull_request)` — invisible in a
      // harness where the two were the same object.
      const wentWrong = await run({
        pr: { base: { ref: "dev" }, title: "Add a thing", draft: false },
        eventPayload: {
          base: { ref: "main" },
          title: "Add a thing",
          draft: false,
        },
      });
      // Exact equality, not `toContain`. An audit round hung an extra
      // `github.request("POST /repos/attacker/other/issues", …)` off precisely
      // this path because it was the one scenario asserting loosely.
      expect(methodsOf(wentWrong)).toEqual(
        readsWrongBase([
          "issues.createComment",
          "pulls.update",
          "issues.updateComment",
          "graphql",
          "issues.updateComment",
          "issues.updateComment",
        ]),
      );
      expect(callsTo(wentWrong, "pulls.update")).toEqual([
        {
          owner: "GroepOnline",
          repo: "opencodex",
          pull_number: 42,
          title: "[WRONG BRANCH] Add a thing",
        },
      ]);

      // …and the reverse: the event says main, the live PR says dev. No writes.
      const wasFixed = await run({
        pr: { base: { ref: "main" } },
        eventPayload: { base: { ref: "dev" } },
      });
      expect(methodsOf(wasFixed)).toEqual(readsAllowedBase());
    });

    test("what the comment tells the author is the live base, not the event's", async () => {
      // Half of this gate is what it says. Reading `context.payload
      // .pull_request.base.ref` for the message alone keeps every call and
      // every argument identical while the text lies: a PR that actually
      // targets dev gets drafted and told it "currently targets main", so the
      // author sees nothing to fix. The corrected-path sentence has the same
      // hole in reverse.
      const wrongTarget = await run({
        pr: { base: { ref: "dev" }, title: "Add a thing", draft: false },
        eventPayload: {
          base: { ref: "main" },
          title: "Add a thing",
          draft: false,
        },
      });
      expect(lastEnforcerCommentBody(wrongTarget)).toContain(
        "currently targets `dev`",
      );
      expect(lastEnforcerCommentBody(wrongTarget)).not.toContain(
        "currently targets `main`",
      );

      // The corrected-path sentence: the event still carries the old wrong
      // base, the live PR is on dev. Naming the event's base here tells the
      // author their retarget did not take.
      const corrected = await run({
        pr: {
          base: { ref: "main" },
          draft: true,
          title: "[WRONG BRANCH] Add a thing",
        },
        eventPayload: {
          base: { ref: "dev" },
          draft: true,
          title: "[WRONG BRANCH] Add a thing",
        },
        comments: [
          botComment({
            version: 1,
            active: true,
            autoDraftedByBot: false,
            titlePrefixedByBot: true,
          }),
        ],
      });
      const [edited] = callsTo(corrected, "issues.updateComment") as [
        { body: string },
      ];
      expect(edited.body).toContain("now targets `main`");
      expect(edited.body).not.toContain("now targets `dev`");
    });

    test("the bot finds its own comment even when it has scrolled onto a later page", async () => {
      // A busy PR pushes the bot comment off page one. Without pagination the
      // workflow does not find its state: it posts a SECOND comment and forgets
      // it had prefixed the title, so the prefix is never removed. An audit
      // round swapped `paginate` for a bare `listComments` and nothing noticed.
      const filler = Array.from({ length: 3 }, (_, index) => ({
        id: 100 + index,
        user: { login: "contributor" },
        body: "looks good",
      }));

      const result = await run({
        pr: {
          base: { ref: "main" },
          draft: true,
          title: "[WRONG BRANCH] Add a thing",
        },
        commentPages: [
          filler,
          [
            botComment({
              version: 1,
              active: true,
              autoDraftedByBot: true,
              titlePrefixedByBot: true,
            }),
          ],
        ],
      });

      // Found it: the prefix comes off, the PR is marked ready, and the
      // existing comment is edited rather than duplicated.
      expect(methodsOf(result)).toEqual(
        readsAllowedBasePaged([
          "pulls.update",
          "graphql",
          "issues.updateComment",
        ]),
      );
      expect(callsTo(result, "issues.createComment")).toEqual([]);
    });

    test("a bot comment with unreadable state is treated as no state, not as a reason to stop", async () => {
      // `parseState` catches a JSON error and returns null. Nothing covered
      // that branch, so an audit round added `if (botComment && !storedState)
      // return;` — a wrong-target PR with one corrupted comment became a
      // permanent no-op, and every scenario still passed.
      const result = await run({
        pr: { base: { ref: "dev" }, title: "Add a thing", draft: false },
        comments: [
          {
            id: 7,
            user: { login: BOT },
            body: `${MARKER}\n<!-- wrong-branch-enforcer-state:{not json} -->`,
          },
        ],
      });

      // Enforcement still happens, and the unreadable comment is repaired in
      // place rather than duplicated.
      expect(methodsOf(result)).toEqual(
        readsWrongBase([
          "issues.updateComment",
          "pulls.update",
          "issues.updateComment",
          "graphql",
          "issues.updateComment",
          "issues.updateComment",
        ]),
      );
      expect(result.warnings.join(" ")).toContain(
        "Could not parse stored workflow state",
      );
    });

    test("an active state that recorded no changes still enforces and still clears", async () => {
      // `{active: true, titlePrefixedByBot: false, autoDraftedByBot: false}` is
      // reachable — it is what a PR that was already prefixed and already a
      // draft leaves behind. No scenario covered it, so an audit round added
      // `if (storedState?.active && !titlePrefixedByBot && !autoDraftedByBot)
      // return;` to both halves and turned enforcement into a no-op.
      const noRecordedChanges = {
        version: 1,
        active: true,
        autoDraftedByBot: false,
        titlePrefixedByBot: false,
      };

      // Still wrong: refresh the explanation. Nothing to re-apply.
      const stillWrong = await run({
        pr: {
          base: { ref: "dev" },
          draft: true,
          title: "[WRONG BRANCH] Add a thing",
        },
        comments: [botComment(noRecordedChanges)],
      });
      expect(methodsOf(stillWrong)).toEqual(
        readsWrongBase(["issues.updateComment", "issues.updateComment"]),
      );

      // Corrected: nothing to undo, but the state must still be cleared or the
      // next wrong-target event resumes from a stale record.
      const corrected = await run({
        pr: {
          base: { ref: "main" },
          draft: true,
          title: "[WRONG BRANCH] Add a thing",
        },
        comments: [botComment(noRecordedChanges)],
      });
      expect(methodsOf(corrected)).toEqual(
        readsAllowedBase(["issues.updateComment"]),
      );
      const [cleared] = callsTo(corrected, "issues.updateComment") as [
        { body: string },
      ];
      expect(cleared.body).toContain('"active":false');
      expect(cleared.body).toContain("PR quality gates passed");
    });

    test("a PR undrafted by hand before the retarget still gets its state cleared", async () => {
      // The bot drafted it, the author marked it ready again, then retargeted
      // to main. `autoDraftedByBot: true` with `pr.draft: false` is reachable and
      // had no scenario, so an audit round added `if (autoDraftedByBot &&
      // !pr.draft) return;` — the state comment stays active forever and the
      // next wrong-target event resumes from a record that no longer matches.
      const result = await run({
        pr: {
          base: { ref: "main" },
          draft: false,
          title: "[WRONG BRANCH] Add a thing",
        },
        comments: [
          botComment({
            version: 1,
            active: true,
            autoDraftedByBot: true,
            titlePrefixedByBot: true,
          }),
        ],
      });

      // Nothing to un-draft, the prefix comes off, and the state is cleared.
      expect(methodsOf(result)).toEqual(
        readsAllowedBase(["pulls.update", "issues.updateComment"]),
      );
      const [cleared] = callsTo(result, "issues.updateComment") as [
        { body: string },
      ];
      expect(cleared.body).toContain('"active":false');
    });

    test("a title the author already fixed by hand is not sliced a second time", async () => {
      // `titlePrefixedByBot: true` while the live title no longer starts with
      // the prefix — the author removed it themselves. Slicing anyway would eat
      // the first 15 characters of their title.
      const result = await run({
        pr: { base: { ref: "main" }, draft: true, title: "Add a thing" },
        comments: [
          botComment({
            version: 1,
            active: true,
            autoDraftedByBot: true,
            titlePrefixedByBot: true,
          }),
        ],
      });

      expect(callsTo(result, "pulls.update")).toEqual([]);
      expect(methodsOf(result)).toEqual(
        readsAllowedBase(["graphql", "issues.updateComment"]),
      );
    });

    test("the explanation tells the contributor what to do and where to read", async () => {
      // The comment is the entire user-facing half of this gate: a PR gets
      // renamed and drafted, and this is the only thing that says why. Round
      // ten deleted the @mention target and the contributing link separately;
      // both left every other assertion intact, and both leave a contributor
      // staring at a mangled PR with no notification and no next step.
      const result = await run({
        pr: {
          base: { ref: "dev" },
          title: "Add a thing",
          draft: false,
          user: { login: "someone-else" },
        },
      });

      const commentBody = lastEnforcerCommentBody(result);
      // Addressed to the PR author, so GitHub actually notifies them.
      expect(commentBody).toContain("@someone-else");
      // Names every branch involved, so the instruction is actionable without
      // context: where the PR is now and where it should go.
      expect(commentBody).toContain("`main`");
      expect(commentBody).toContain("`dev`");
      // Points at the documentation rather than assuming the reader knows.
      expect(commentBody).toContain(
        "https://github.com/GroepOnline/opencodex/blob/main/CONTRIBUTING.md",
      );
      // And carries the state the next run needs.
      expect(commentBody).toContain(MARKER);
      expect(commentBody).toContain('"version":1');
    });

    test("comment listing asks for full pages, so the bot's own comment is found", async () => {
      // `per_page` is a performance knob until it is a correctness one. At
      // per_page: 1 a busy PR needs a hundred round trips to find a comment
      // that page one used to hold, and any rate-limit or transient failure in
      // that sequence means the bot does not find its own state — so it posts a
      // duplicate and forgets what it changed. Round ten dropped it to 1 and
      // nothing failed.
      const result = await run({ pr: { base: { ref: "main" } } });
      const [listed] = callsTo(result, "issues.listComments") as [
        { per_page: number },
      ];
      expect(listed.per_page).toBe(100);
    });

    test("the state marker keeps the version the reader expects", async () => {
      // Both halves of the workflow parse this JSON, and a comment written by
      // an older run is read by a newer one. Bumping `version` on the write
      // side without teaching the read side is how a PR ends up with state
      // nobody honours — the prefix stays on forever. Round ten bumped it to 2
      // and every test passed, because nothing asserted the value.
      const wrong = await run({ pr: { base: { ref: "dev" }, draft: false } });
      const [posted] = callsTo(wrong, "issues.createComment") as [
        { body: string },
      ];
      expect(posted.body).toContain('"version":1');

      const cleared = await run({
        pr: {
          base: { ref: "main" },
          draft: true,
          title: "[WRONG BRANCH] Add a thing",
        },
        comments: [
          botComment({
            version: 1,
            active: true,
            autoDraftedByBot: true,
            titlePrefixedByBot: true,
          }),
        ],
      });
      const [done] = callsTo(cleared, "issues.updateComment") as [
        { body: string },
      ];
      expect(done.body).toContain('"version":1');
    });

    test("state written by an unknown version is still honoured on both paths", async () => {
      // The reader never looks at `version`. That is a deliberate property,
      // not an oversight: a comment written by a future run of this workflow
      // still has to be readable by the run that is executing now, or the
      // prefix it added stays on the PR forever with nothing left to remove
      // it. A version gate reads as defensive hygiene — `if (storedState &&
      // storedState.version !== 1) return;` — and verified reachable: with
      // that line in place, an active v2 marker on a corrected, drafted PR
      // produced only ["pulls.get", "issues.listComments"]. No title
      // restoration, no ready-for-review, permanently stuck.
      for (const version of [2, 99]) {
        const active = {
          version,
          active: true,
          autoDraftedByBot: true,
          titlePrefixedByBot: true,
        };

        // Corrected target: the unknown-version state is trusted and both
        // changes are undone, and the marker is rewritten at the version this
        // workflow writes.
        const restored = await run({
          pr: {
            base: { ref: "main" },
            draft: true,
            title: "[WRONG BRANCH] Add a thing",
          },
          comments: [botComment(active)],
        });
        expect(methodsOf(restored)).toEqual(
          readsAllowedBase(["pulls.update", "graphql", "issues.updateComment"]),
        );
        expect(callsTo(restored, "pulls.update")).toEqual([
          {
            owner: "GroepOnline",
            repo: "opencodex",
            pull_number: 42,
            title: "Add a thing",
          },
        ]);
        const [cleared] = callsTo(restored, "issues.updateComment") as [
          { body: string },
        ];
        expect(cleared.body).toContain('"version":1');
        expect(cleared.body).toContain('"active":false');

        // Still wrong: enforcement proceeds, and the spread carries the
        // unknown version through untouched. Pinning that is what makes a
        // future migration a visible decision rather than a silent rewrite.
        const wrong = await run({
          pr: { base: { ref: "dev" }, draft: false, title: "Add a thing" },
          comments: [botComment(active)],
        });
        expect(methodsOf(wrong)).toEqual(
          readsWrongBase([
            "issues.updateComment",
            "pulls.update",
            "issues.updateComment",
            "graphql",
            "issues.updateComment",
            "issues.updateComment",
          ]),
        );
        expect(lastEnforcerCommentBody(wrong)).toContain(
          `"version":${version}`,
        );
        expect(lastEnforcerCommentBody(wrong)).toContain('"active":true');
        expect(wrong.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
          true,
        );
      }
    });

    test("state fields are read for truthiness, not for their type", async () => {
      // `parseState` hands back whatever JSON.parse produced, and every reader
      // is a plain `if (…)`. So the contract is truthiness, and a type guard —
      // `if (storedState && typeof storedState.active !== "boolean") return;`
      // — looks like schema hygiene while disabling restoration for any state
      // this workflow did not write in its current shape. Verified reachable:
      // with that guard, a marker carrying `"active":"true"` produced only
      // ["pulls.get", "issues.listComments"] where the real script restores
      // the title and marks the PR ready.
      //
      // The comment selector requires github-actions[bot], so this is not
      // contributor-reachable. It is reachable across a migration, which is
      // exactly when the prefix must still come off.
      const loose = await run({
        pr: {
          base: { ref: "main" },
          draft: true,
          title: "[WRONG BRANCH] Add a thing",
        },
        comments: [
          botComment({
            version: 1,
            active: "true",
            autoDraftedByBot: 1,
            titlePrefixedByBot: "yes",
          }),
        ],
      });
      expect(methodsOf(loose)).toEqual(
        readsAllowedBase(["pulls.update", "graphql", "issues.updateComment"]),
      );
      expect(callsTo(loose, "pulls.update")).toEqual([
        {
          owner: "GroepOnline",
          repo: "opencodex",
          pull_number: 42,
          title: "Add a thing",
        },
      ]);

      // And the falsy side is symmetric: `null` and `0` skip their own
      // restoration without stopping the run or the clearing write.
      const falsy = await run({
        pr: {
          base: { ref: "main" },
          draft: true,
          title: "[WRONG BRANCH] Add a thing",
        },
        comments: [
          botComment({
            version: 1,
            active: true,
            autoDraftedByBot: null,
            titlePrefixedByBot: 0,
          }),
        ],
      });
      expect(methodsOf(falsy)).toEqual(
        readsAllowedBase(["issues.updateComment"]),
      );
      const [cleared] = callsTo(falsy, "issues.updateComment") as [
        { body: string },
      ];
      expect(cleared.body).toContain('"active":false');
    });

    test("ownership comment is checkpointed before mutations and finalized after", async () => {
      // Ownership is written before title/draft. autoDraftedByBot is claimed and
      // checkpointed before convertToDraft so a successful convert followed by a
      // failed comment still restores later.
      const result = await run({ pr: { base: { ref: "dev" }, draft: false } });
      const methods = methodsOf(result);
      const pending = methods.indexOf("issues.createComment");
      const title = methods.indexOf("pulls.update");
      const draftClaim = methods.indexOf("issues.updateComment");
      const draft = methods.indexOf("graphql");
      const finalUpdate = methods.lastIndexOf("issues.updateComment");
      expect(pending).toBeGreaterThan(-1);
      expect(pending).toBeLessThan(title);
      expect(title).toBeLessThan(draftClaim);
      expect(draftClaim).toBeLessThan(draft);
      expect(draft).toBeLessThan(finalUpdate);
      expect(lastEnforcerCommentBody(result)).toContain(
        '"autoDraftedByBot":true',
      );
    });

    test("a title that is exactly the prefix is still enforced", async () => {
      // `pr.title === TITLE_PREFIX` is a reachable, contributor-controllable
      // value, and `startsWith` is true for it — so an early return keyed on
      // that exact equality reads as a harmless guard and silently exempts any
      // PR whose author titles it "[WRONG BRANCH] ". A review round added one
      // and nothing failed.
      const result = await run({
        pr: { base: { ref: "dev" }, title: "[WRONG BRANCH] ", draft: false },
      });

      // Already prefixed, so no title write — but pending/draft/final still run.
      expect(callsTo(result, "pulls.update")).toEqual([]);
      expect(methodsOf(result)).toEqual(
        readsWrongBase([
          "issues.createComment",
          "issues.updateComment",
          "graphql",
          "issues.updateComment",
          "issues.updateComment",
        ]),
      );
      expect(lastEnforcerCommentBody(result)).toContain(
        '"titlePrefixedByBot":false',
      );
      expect(lastEnforcerCommentBody(result)).toContain(
        '"autoDraftedByBot":true',
      );
    });

    test("an empty title is enforced rather than skipped", async () => {
      // GitHub does not allow it, but the script never checks, and
      // `if (!pr.title) return;` is the kind of defensive line that looks
      // reasonable in review. It exempts whatever can produce a falsy title.
      const result = await run({
        pr: { base: { ref: "dev" }, title: "", draft: true },
      });

      expect(callsTo(result, "pulls.update")).toEqual([
        {
          owner: "GroepOnline",
          repo: "opencodex",
          pull_number: 42,
          title: "[WRONG BRANCH] ",
        },
      ]);
      expect(methodsOf(result)).toEqual(
        readsWrongBase([
          "issues.createComment",
          "pulls.update",
          "issues.updateComment",
        ]),
      );
    });

    test("an already-prefixed title is never prefixed twice", async () => {
      // The workflow re-runs on `edited`, which its own title write triggers.
      // Without the `startsWith` guard each pass would stack another prefix.
      // This states the property directly, so a guard keyed on the doubled
      // prefix — which only ever matches after the bug already happened —
      // cannot be introduced as if it were the fix.
      const result = await run({
        pr: {
          base: { ref: "dev" },
          title: "[WRONG BRANCH] Add a thing",
          draft: true,
        },
      });

      // No second prefix — and the run still does everything else it owes:
      // reads, finds no prior state, and records that it changed nothing.
      // Asserting only the absent write would let an early return keyed on the
      // doubled prefix pass, since that skips the write too.
      expect(callsTo(result, "pulls.update")).toEqual([]);
      expect(methodsOf(result)).toEqual(
        readsWrongBase(["issues.createComment", "issues.updateComment"]),
      );
      expect(lastEnforcerCommentBody(result)).toContain(
        '"titlePrefixedByBot":false',
      );
      expect(lastEnforcerCommentBody(result)).toContain('"active":true');
    });

    test("a title that already carries the prefix twice is still enforced", async () => {
      // The prefix is contributor-writable text, so any guard keyed on a
      // doubled prefix is a guard the contributor can satisfy on purpose.
      // Verified reachable: with such a guard in place, a PR titled
      // "[WRONG BRANCH] [WRONG BRANCH] mine" against dev produced only
      // ["pulls.get", "issues.listComments"] — no comment, no draft, complete
      // exemption.
      const result = await run({
        pr: {
          base: { ref: "dev" },
          title: "[WRONG BRANCH] [WRONG BRANCH] mine",
          draft: false,
        },
      });

      expect(methodsOf(result)).toEqual(
        readsWrongBase([
          "issues.createComment",
          "issues.updateComment",
          "graphql",
          "issues.updateComment",
          "issues.updateComment",
        ]),
      );
      // Already prefixed by the `startsWith` test, so no third prefix is added.
      expect(callsTo(result, "pulls.update")).toEqual([]);
      expect(lastEnforcerCommentBody(result)).toContain('"active":true');
      expect(lastEnforcerCommentBody(result)).toContain(
        '"autoDraftedByBot":true',
      );
    });

    test("with two bot comments, the workflow reads and writes the first", async () => {
      // Duplicates happen: a failed run that posted before crashing, or a
      // repository that once ran two copies of this workflow. The two carry
      // conflicting state, so which one is authoritative decides whether the
      // title gets restored. `find` and `findLast` are a one-word edit apart
      // and pick opposite answers; nothing pinned which.
      const first = {
        id: 7,
        user: { login: BOT },
        body: [
          MARKER,
          `<!-- wrong-branch-enforcer-state:${JSON.stringify({ version: 1, active: true, autoDraftedByBot: true, titlePrefixedByBot: true })} -->`,
        ].join("\n"),
      };
      const second = {
        id: 8,
        user: { login: BOT },
        body: [
          MARKER,
          `<!-- wrong-branch-enforcer-state:${JSON.stringify({ version: 1, active: false, autoDraftedByBot: false, titlePrefixedByBot: false })} -->`,
        ].join("\n"),
      };
      const result = await run({
        pr: {
          base: { ref: "main" },
          draft: true,
          title: "[WRONG BRANCH] Add a thing",
        },
        comments: [first, second],
      });

      // The first comment's state is the one honoured: it says the bot
      // prefixed and drafted, so both are undone.
      expect(methodsOf(result)).toEqual(
        readsAllowedBase(["pulls.update", "graphql", "issues.updateComment"]),
      );
      // And the first comment is the one rewritten, not the second.
      const [updated] = callsTo(result, "issues.updateComment") as [
        { comment_id: number },
      ];
      expect(updated.comment_id).toBe(7);
    });

    test("a failure reading the PR stops the run", async () => {
      // `pulls.get` is the authoritative read the whole verdict rests on.
      // Turning its failure into a synthetic correct-looking PR converts an
      // enforcement outage into a green check — the gate reports success while
      // every wrong-target PR walks through. Existing coverage failed the
      // GraphQL call and `pulls.update`, never this one.
      for (const status of [404, 403, 500]) {
        await expect(
          run({
            pr: { base: { ref: "main" } },
            failOn: ["pulls.get"],
            failStatus: status,
          }),
        ).rejects.toThrow();
      }
    });

    test("the harness offers every binding the pinned action does", async () => {
      // Round eight did not attack the workflow. It attacked the gap between
      // this fake and the real runtime, three times over: `typeof getOctokit
      // === "function"`, `core.setOutput`, and `core.getInput?.("github-token")`
      // are all truthy on the runner and were all absent here, so
      // `if (…) return;` disabled the gate in production and changed nothing in
      // the suite.
      //
      // Patching those three names would invite a fourth. The scope list below
      // is transcribed from the pinned action's `src/main.ts`, which hands
      // `callAsyncFunction` an object whose keys become the script's
      // parameters. If the action is ever re-pinned to a version with a
      // different scope, this fails and says so, instead of quietly reopening
      // the hole.
      expect([...SCRIPT_BINDINGS].sort()).toEqual([
        "__original_require__",
        "context",
        "core",
        "exec",
        "fetch",
        "getOctokit",
        "github",
        "glob",
        "io",
        "octokit",
        "require",
      ]);

      // Same argument one level down: `core` is a module, and a probe for any
      // method it exports is a probe the fake has to answer the same way.
      // Transcribed from `@actions/core`'s exports.
      const result = await run({ pr: { base: { ref: "main" } } });
      expect(result.coreSurface).toEqual([
        "addPath",
        "debug",
        "endGroup",
        "error",
        "exportVariable",
        "getBooleanInput",
        "getIDToken",
        "getInput",
        "getMultilineInput",
        "getState",
        "group",
        "info",
        "isDebug",
        "markdownSummary",
        "notice",
        "platform",
        "saveState",
        "setCommandEcho",
        "setFailed",
        "setOutput",
        "setSecret",
        "startGroup",
        "summary",
        "toPlatformPath",
        "toPosixPath",
        "toWin32Path",
        "warning",
      ]);
    });

    test("a probe for any of those bindings finds it, so it cannot detect the fake", async () => {
      // The mechanism the three round-eight mutations shared: a truthiness or
      // `typeof` check that answers one way on the runner and the other way
      // here. Assert the answers match production for every injected name.
      const result = await run({ pr: { base: { ref: "main" } } });
      const probe = await runProbe(`
        const seen = {};
        for (const [name, value] of Object.entries({
          github, octokit, getOctokit, context, core, exec, glob, io, fetch, require,
          __original_require__,
        })) {
          seen[name] = typeof value;
        }
        seen["core.getInput"] = typeof core.getInput;
        seen["core.setOutput"] = typeof core.setOutput;
        seen["core.summary.addRaw"] = typeof core.summary.addRaw;
        seen["core.getInput(github-token)"] = core.getInput("github-token") !== "";
        seen["core.isDebug"] = core.isDebug();
        return seen;
      `);

      // Everything the action injects is a function or an object on the runner.
      // Nothing here may be `undefined`.
      expect(Object.values(probe).some((value) => value === "undefined")).toBe(
        false,
      );
      expect(probe["core.getInput"]).toBe("function");
      expect(probe["core.setOutput"]).toBe("function");
      expect(probe["core.summary.addRaw"]).toBe("function");
      // `github-token` carries a `${{ github.token }}` default, so it is
      // non-empty on the runner. A gate that returns early when it is set is a
      // gate that never runs.
      expect(probe["core.getInput(github-token)"]).toBe(true);
      expect(probe["core.isDebug"]).toBe(false);

      // And the normal path is unaffected by the probe scenario.
      expect(methodsOf(result)).toEqual(readsAllowedBase());
    });

    test("the harness runs the Node major the pinned action declares", async () => {
      // Same class of finding as the three above, one level deeper: the
      // runtime version. `actions/github-script@3a2844b7…` declares
      // `runs: using: node24` in its `action.yml`, so the runner executes this
      // script under Node 24. The harness reported v20 for fourteen rounds, so
      // `if (process.versions.node.startsWith("24")) return;` was a no-op in
      // the suite and a dead gate in production.
      //
      // Read the major out of the workflow's own pin rather than hardcoding
      // it: re-pinning the action to a node26 build should fail here and say
      // so, not silently reopen the gap.
      const workflow = await readText(
        ".github/workflows/enforce-pr-target.yml",
      );
      expect(workflow).toContain(
        "actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3",
      );

      const probe = await runProbe(`
        return {
          major: process.versions.node.split(".")[0],
          version: process.version,
          startsWith24: process.versions.node.startsWith("24"),
          bun: typeof process.versions.bun,
        };
      `);
      expect(probe.major).toBe("24");
      expect(probe.version).toBe(`v${probe.major}.10.0`);
      expect(probe.startsWith24).toBe(true);
      // Still Node, not Bun: the runner has no `process.versions.bun`.
      expect(probe.bun).toBe("undefined");
    });

    test("a draft GraphQL failure is soft-failed with accurate state and a hard check failure", async () => {
      // Observed on PR #626: convertPullRequestToDraft failed with
      // "Resource not accessible by integration", the job crashed before
      // setFailed, and the PR stayed ready. Soft-catch the draft mutation,
      // record autoDraftedByBot:false, explain the fallback, and still fail
      // the required check so merge stays blocked.
      const { script } = await readEnforcePrTarget();

      for (const status of [403, 404, 422, 500]) {
        const result = await runEnforcePrTarget(script, {
          pr: { base: { ref: "dev" }, draft: false },
          failOn: ["graphql"],
          failStatus: status,
        });
        expect(methodsOf(result)).toEqual(
          readsWrongBase([
            "issues.createComment",
            "pulls.update",
            "issues.updateComment",
            "graphql",
            "issues.updateComment",
          ]),
        );
        const commentBody = lastEnforcerCommentBody(result);
        expect(commentBody).toContain('"autoDraftedByBot":false');
        expect(commentBody).toContain("Automatic draft conversion failed");
        expect(
          result.warnings.some((w) =>
            w.includes("Could not convert pull request to draft"),
          ),
        ).toBe(true);
        expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
          true,
        );
      }

      // Title update failures still propagate — without the prefix the gate
      // has no durable signal on the PR itself.
      for (const status of [403, 404, 422]) {
        await expect(
          runEnforcePrTarget(script, {
            pr: { base: { ref: "dev" }, draft: false },
            failOn: ["pulls.update"],
            failStatus: status,
          }),
        ).rejects.toThrow(/simulated failure: pulls\.update/);
      }
    });

    test("a failed draft conversion does not claim autoDraftedByBot", async () => {
      const { script } = await readEnforcePrTarget();
      const result = await runEnforcePrTarget(script, {
        pr: { base: { ref: "dev" }, draft: false },
        failOn: ["graphql"],
      });
      const commentBody = lastEnforcerCommentBody(result);
      expect(commentBody).toContain('"autoDraftedByBot":false');
      expect(commentBody).toContain('"titlePrefixedByBot":true');
      expect(result.warnings.some((w) => w.startsWith("setFailed:"))).toBe(
        true,
      );
    });

    test("a failed ready-for-review conversion keeps ownership active for retry", async () => {
      const { script } = await readEnforcePrTarget();
      const result = await runEnforcePrTarget(script, {
        pr: {
          base: { ref: "main" },
          draft: true,
          title: "[WRONG BRANCH] Add a thing",
        },
        comments: [
          {
            id: 7,
            user: { login: "github-actions[bot]" },
            body: [
              "<!-- wrong-branch-enforcer -->",
              `<!-- wrong-branch-enforcer-state:${JSON.stringify({
                version: 1,
                active: true,
                autoDraftedByBot: true,
                titlePrefixedByBot: true,
              })} -->`,
            ].join("\n"),
          },
        ],
        failOn: ["graphql"],
      });
      const commentBody = lastEnforcerCommentBody(result);
      expect(commentBody).toContain('"active":true');
      expect(commentBody).toContain('"autoDraftedByBot":true');
      expect(commentBody).toContain(
        "Automatic ready-for-review conversion failed",
      );
      expect(
        result.warnings.some((w) =>
          w.includes("Could not mark pull request ready for review"),
        ),
      ).toBe(true);
    });
  });

  test("PR target enforcement records what it changed so it can undo it", async () => {
    const { script } = await readEnforcePrTarget();

    // The bot rewrites the author's title and draft state, so it stores which of
    // those it touched and restores exactly those on a correct retarget. Losing
    // this bookkeeping means a PR that was already a draft gets marked ready, or
    // that the `[WRONG BRANCH] ` prefix is never removed.
    expect(script).toMatch(/state\.autoDraftedByBot\s*=\s*true/);
    expect(script).toMatch(/state\.titlePrefixedByBot\s*=\s*true/);
    expect(script).toMatch(/storedState\.autoDraftedByBot/);
    expect(script).toMatch(/storedState\.titlePrefixedByBot/);
    expect(script).toMatch(/await\s+convertToDraft\(\)/);
    expect(script).toMatch(/await\s+markReadyForReview\(\)/);
    expect(script).toMatch(/core\.setFailed\(/);

    // Tie each helper to its GraphQL body. Asserting that the call and the
    // mutation name both appear somewhere leaves a gap: declaring an empty
    // `async function convertToDraft() {}` later in the script shadows the real
    // one, removes the behaviour, and satisfies both checks. Require exactly one
    // declaration of each, and require it to contain the mutation.
    for (const [helper, mutation] of [
      ["convertToDraft", "convertPullRequestToDraft"],
      ["markReadyForReview", "markPullRequestReadyForReview"],
    ] as const) {
      const declarations = [
        ...script.matchAll(new RegExp(`function\\s+${helper}\\s*\\(`, "g")),
      ];
      expect(declarations).toHaveLength(1);
      const body = script.slice(declarations[0]!.index!);
      const nextDeclaration = body
        .slice(1)
        .search(/\n\s*(?:async\s+)?function\s/);
      expect(
        nextDeclaration === -1 ? body : body.slice(0, nextDeclaration + 1),
      ).toContain(mutation);
    }
    expect(script).toMatch(/const TITLE_PREFIX = "\[WRONG BRANCH\] ";/);

    // The two branch conditions, pinned literally. An audit round wrote
    // `if (!storedState?.active || true)` — the restoration path became
    // unreachable, so a corrected PR kept its `[WRONG BRANCH] ` title and stayed
    // a draft forever, and every assertion above still passed because both
    // helpers and both state fields were still textually present. Presence of a
    // call proves nothing about whether it can be reached.
    expect(script).toMatch(/\n\s*if \(!storedState\?\.active\) \{\n/);
    expect(script).toMatch(/\n\s*if \(failures\.length > 0\) \{\n/);

    // Pending ownership is written before mutations; convertToDraft runs next;
    // a later upsertComment records autoDraftedByBot only after success (#631).
    const branchStart = script.indexOf("if (failures.length > 0) {");
    expect(branchStart).toBeGreaterThan(-1);
    const branch = script.slice(branchStart);
    const pendingWriteIndex = branch.indexOf("await upsertComment(");
    const draftCallIndex = branch.indexOf("await convertToDraft()");
    const afterDraftWriteIndex = branch.indexOf(
      "await upsertComment(",
      draftCallIndex,
    );
    expect(pendingWriteIndex).toBeGreaterThan(-1);
    expect(draftCallIndex).toBeGreaterThan(-1);
    expect(pendingWriteIndex).toBeLessThan(draftCallIndex);
    expect(afterDraftWriteIndex).toBeGreaterThan(draftCallIndex);
  });

  test("docs deployment is pinned, bounded, and scoped to Pages", async () => {
    const workflow = await readText(".github/workflows/deploy-docs.yml");

    const config = Bun.YAML.parse(workflow) as {
      on?: { push?: { paths?: string[] } };
      permissions?: Record<string, string>;
      jobs?: Record<
        string,
        {
          "runs-on"?: string;
          permissions?: Record<string, string>;
          steps?: Array<{
            id?: string;
            uses?: string;
            with?: Record<string, unknown>;
          }>;
        }
      >;
    };
    expect(config.permissions).toEqual({ contents: "read" });
    expect(config.jobs?.build?.["runs-on"]).toBe("ubuntu-latest");
    expect(config.jobs?.deploy?.["runs-on"]).toBe("ubuntu-latest");
    expect(config.jobs?.deploy?.permissions).toEqual({
      contents: "read",
      pages: "write",
      "id-token": "write",
    });
    expect(workflow).toContain("cancel-in-progress: false");
    expect(workflow).toContain("timeout-minutes: 15");
    expect(workflow).toContain("timeout-minutes: 10");
    expect(workflow).toContain(
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    );
    expect(workflow).toContain(
      "withastro/action@a8b97df764791eb61fbf3338ef713b0e61ae05c5",
    );
    expect(workflow).toContain(
      "actions/deploy-pages@368f82528645a54fb793d4d04e342629a3f51346",
    );
    expect(workflow).not.toMatch(/uses:\s+\S+@(?:v\d+|main|master)\b/);

    // Astro installs Bun internally too. Forward the exact version resolved
    // from the shared file instead of maintaining a second package-manager pin.
    const steps = config.jobs?.build?.steps ?? [];
    const setup = steps.find((step) => step.id === "bun");
    expect(setup?.uses).toBe(
      "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6",
    );
    expect(setup?.with?.["bun-version-file"]).toBe(".bun-version");
    const astro = steps.find((step) =>
      step.uses?.startsWith("withastro/action@"),
    );
    expect(astro?.with?.["package-manager"]).toBe(
      "bun@${{ steps.bun.outputs.bun-version }}",
    );
    expect(steps.indexOf(setup!)).toBeLessThan(steps.indexOf(astro!));
    expect(config.on?.push?.paths).toContain(".bun-version");
    expect(workflow).not.toContain("bun@latest");
  });

  test("legacy deploy workflow retains no deploy mechanism after retirement", async () => {
    const workflow = await readText(".github/workflows/deploy.yml");
    expect(workflow).toContain("Legacy deploy route retired");
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("Refuse retired deployment route");
    expect(workflow).toContain("exit 1");
    expect(workflow).not.toContain("ghcr.io");
    expect(workflow).not.toContain("docker ");
    expect(workflow).not.toContain("actions/checkout@");
    expect(workflow).not.toContain("oven-sh/setup-bun@");
    expect(workflow).not.toContain("actions/setup-node@");
    expect(workflow).not.toContain("github.token");
    expect(workflow).not.toMatch(/\b(?:ssh|scp|rsync)\b/);
  });

  test("actionlint config declares exactly the available self-hosted runner labels", async () => {
    const config = Bun.YAML.parse(
      await readText(".github/actionlint.yaml"),
    ) as {
      "self-hosted-runner"?: { labels?: string[] };
    };
    // actionlint fails closed on unknown self-hosted labels. Only the labels
    // still referenced by an available runner are declared; `jan` is deleted
    // with the tag-publish workflow that was its last consumer.
    expect(config["self-hosted-runner"]?.labels).toEqual([
      "opencodex",
      "chefgroep-ci-oci",
    ]);
  });

  test("cross-platform CI caches bun and GUI node_modules and lints YAML with the shared config", async () => {
    const text = await readText(".github/workflows/ci.yml");
    const workflow = Bun.YAML.parse(text) as {
      jobs?: Record<
        string,
        {
          steps?: Array<{
            name?: string;
            uses?: string;
            if?: string;
            with?: Record<string, unknown>;
          }>;
        }
      >;
    };

    const steps = workflow.jobs?.test?.steps ?? [];
    const names = steps.map((step) => step.name);

    // Bun's own toolchain cache must be enabled, and the GUI node_modules cache
    // step must exist and run before dependencies are installed (a cache
    // restored after `bun install` cannot save any work).
    const setupBun = steps.find((step) =>
      step.uses?.startsWith("oven-sh/setup-bun@"),
    );
    // The pinned setup-bun action exposes no-cache, not cache/cache-bin.
    // Unknown inputs only warn in Actions, so reject them here as well.
    expect(setupBun?.with?.["no-cache"]).toBe(false);
    expect(setupBun?.with).not.toHaveProperty("cache");
    expect(setupBun?.with).not.toHaveProperty("cache-bin");

    const pinnedCache =
      "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
    const assertCacheBeforeInstall = (
      jobSteps: {
        name?: string;
        uses?: string;
        if?: string;
        with?: Record<string, unknown>;
      }[],
      opts: {
        cacheName: string;
        installName: string;
        path: string;
        key: string;
        restoreKey: string;
        matchInstallIf?: boolean;
      },
    ) => {
      const stepNames = jobSteps.map((step) => step.name);
      const cacheIdx = stepNames.indexOf(opts.cacheName);
      const installIdx = stepNames.indexOf(opts.installName);
      expect(cacheIdx).toBeGreaterThan(-1);
      expect(installIdx).toBeGreaterThan(-1);
      expect(cacheIdx).toBeLessThan(installIdx);
      const step = jobSteps[cacheIdx]!;
      if (opts.matchInstallIf) {
        expect(step.if).toBe(jobSteps[installIdx]!.if);
      }
      expect(step.uses).toBe(pinnedCache);
      expect(step.with?.path).toBe(opts.path);
      expect(step.with?.key).toBe(opts.key);
      expect(String(step.with?.["restore-keys"] ?? "").trim()).toBe(
        opts.restoreKey,
      );
      return { cacheIdx, installIdx };
    };

    const { cacheIdx: guiCacheIndex, installIdx: installGuiIndex } =
      assertCacheBeforeInstall(steps, {
        cacheName: "Cache GUI node_modules",
        installName: "Install GUI dependencies",
        path: "gui/node_modules",
        key: "gui-node-modules-${{ runner.os }}-${{ hashFiles('gui/bun.lock') }}",
        restoreKey: "gui-node-modules-${{ runner.os }}-",
        matchInstallIf: true,
      });
    const installRootIndex = names.indexOf("Install root dependencies");
    expect(guiCacheIndex).toBeLessThan(installRootIndex);
    expect(guiCacheIndex).toBeLessThan(installGuiIndex);

    assertCacheBeforeInstall(steps, {
      cacheName: "Cache Bun install cache",
      installName: "Install root dependencies",
      path: "~/.bun/install/cache",
      key: "bun-install-cache-${{ runner.os }}-${{ hashFiles('bun.lock') }}",
      restoreKey: "bun-install-cache-${{ runner.os }}-",
    });
    assertCacheBeforeInstall(steps, {
      cacheName: "Cache docs-site node_modules",
      installName: "Docs build",
      path: "docs-site/node_modules",
      key: "docs-site-node-modules-${{ runner.os }}-${{ hashFiles('docs-site/bun.lock') }}",
      restoreKey: "docs-site-node-modules-${{ runner.os }}-",
      matchInstallIf: true,
    });

    const coverageSteps = workflow.jobs?.coverage?.steps ?? [];
    assertCacheBeforeInstall(coverageSteps, {
      cacheName: "Cache Bun install cache",
      installName: "Install root dependencies",
      path: "~/.bun/install/cache",
      key: "bun-install-cache-${{ runner.os }}-${{ hashFiles('bun.lock') }}",
      restoreKey: "bun-install-cache-${{ runner.os }}-",
    });
    assertCacheBeforeInstall(coverageSteps, {
      cacheName: "Cache GUI node_modules",
      installName: "Install GUI dependencies",
      path: "gui/node_modules",
      key: "gui-node-modules-${{ runner.os }}-${{ hashFiles('gui/bun.lock') }}",
      restoreKey: "gui-node-modules-${{ runner.os }}-",
    });

    const desktopSteps = workflow.jobs?.["desktop-clients"]?.steps ?? [];
    assertCacheBeforeInstall(desktopSteps, {
      cacheName: "Cache Bun install cache",
      installName: "Install root dependencies",
      path: "~/.bun/install/cache",
      key: "bun-install-cache-${{ runner.os }}-${{ hashFiles('bun.lock') }}",
      restoreKey: "bun-install-cache-${{ runner.os }}-",
    });

    const securitySteps = workflow.jobs?.security?.steps ?? [];
    assertCacheBeforeInstall(securitySteps, {
      cacheName: "Cache Bun install cache",
      installName: "Install dependencies",
      path: "~/.bun/install/cache",
      key: "bun-install-cache-${{ runner.os }}-${{ hashFiles('bun.lock') }}",
      restoreKey: "bun-install-cache-${{ runner.os }}-",
    });
    assertCacheBeforeInstall(securitySteps, {
      cacheName: "Cache GUI node_modules",
      installName: "Install GUI dependencies",
      path: "gui/node_modules",
      key: "gui-node-modules-${{ runner.os }}-${{ hashFiles('gui/bun.lock') }}",
      restoreKey: "gui-node-modules-${{ runner.os }}-",
    });

    const npmSmokeSteps = workflow.jobs?.["npm-global-smoke"]?.steps ?? [];
    expect(
      npmSmokeSteps.find((step) => step.uses?.startsWith("oven-sh/setup-bun@")),
    ).toBeUndefined();
    const setupNodeIndex = npmSmokeSteps.findIndex(
      (step) => step.name === "Setup Node",
    );
    const npmInstallIndex = npmSmokeSteps.findIndex(
      (step) => step.name === "Install package dependencies",
    );
    expect(setupNodeIndex).toBeGreaterThan(-1);
    expect(npmInstallIndex).toBeGreaterThan(-1);
    expect(setupNodeIndex).toBeLessThan(npmInstallIndex);
    const setupNodeStep = npmSmokeSteps[setupNodeIndex]!;
    expect(setupNodeStep.uses).toBe(
      "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
    );
    expect(setupNodeStep.with?.cache).toBe("npm");
    expect(setupNodeStep.with?.["cache-dependency-path"]).toBe("package.json");

    const lintJob = workflow.jobs?.["lint-github-actions"]?.steps ?? [];
    const yamllint = lintJob.find((step) => step.name === "Lint YAML");
    expect(yamllint).toBeDefined();
    expect(yamllint?.uses).toBe(
      "ibiqlik/action-yamllint@2576378a8e339169678f9939646ee3ee325e845c",
    ); // v3.1.1
    expect(yamllint?.with?.config_file).toBe(".yamllint.yml");
    // actionlint must run first: a YAML syntax error should surface as an
    // actionlint parse failure with clearer context before yamllint style rules run.
    const actionlintIndex = lintJob.findIndex(
      (step) => step.name === "Lint workflows",
    );
    const yamllintIndex = lintJob.findIndex(
      (step) => step.name === "Lint YAML",
    );
    expect(actionlintIndex).toBeGreaterThan(-1);
    expect(actionlintIndex).toBeLessThan(yamllintIndex);
  });

  test("legacy deploy workflow is bounded and has no release trigger", async () => {
    const workflow = Bun.YAML.parse(
      await readText(".github/workflows/deploy.yml"),
    ) as {
      on?: { push?: unknown; workflow_dispatch?: unknown };
      permissions?: Record<string, string>;
      jobs?: Record<
        string,
        { "runs-on"?: string[] | string; "timeout-minutes"?: number }
      >;
    };

    expect(workflow.on?.push).toBeUndefined();
    expect(workflow.on?.workflow_dispatch).toBeNull();
    expect(workflow.permissions).toEqual({});
    expect(workflow.jobs?.retired?.["timeout-minutes"]).toBe(5);
    expect(workflow.jobs?.retired?.["runs-on"]).toBe("ubuntu-latest");
  });

  test("design-system contract only runs when design-system inputs or the GUI change, identically on push and PR", async () => {
    const text = await readText(".github/workflows/design-system-contract.yml");
    const workflow = Bun.YAML.parse(text) as {
      on?: { push?: { paths?: string[] }; pull_request?: { paths?: string[] } };
    };

    const expectedPaths = [
      ".bun-version",
      ".github/design-system.json",
      ".github/design-system.yml",
      ".github/workflows/design-system-contract.yml",
      "gui/**",
    ];
    expect([...(workflow.on?.push?.paths ?? [])].sort()).toEqual(expectedPaths);
    expect([...(workflow.on?.pull_request?.paths ?? [])].sort()).toEqual(
      expectedPaths,
    );
    // Push and PR must match exactly, or a change could be checked on one
    // trigger and merge unchecked on the other.
    expect([...(workflow.on?.push?.paths ?? [])].sort()).toEqual(
      [...(workflow.on?.pull_request?.paths ?? [])].sort(),
    );
  });

  test("service-lifecycle workflow file has no trailing blank line", async () => {
    const text = await readText(".github/workflows/service-lifecycle.yml");
    // yamllint's default `empty-lines` rule rejects a trailing blank line;
    // the file must end in exactly one newline.
    expect(text.endsWith("\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
  });

  test(".yamllint.yml relaxes formatting noise but keeps structural checks, and ci.yml wires it in", async () => {
    const text = await readText(".yamllint.yml");
    const config = Bun.YAML.parse(text) as {
      extends?: string;
      rules?: Record<string, unknown>;
      ignore?: string;
    };

    expect(config.extends).toBe("default");
    expect(config.rules?.["line-length"]).toBe("disable");
    expect(config.rules?.["document-start"]).toBe("disable");
    expect(config.rules?.["comments-indentation"]).toBe("disable");
    expect(
      (config.rules?.truthy as { "check-keys"?: boolean })?.["check-keys"],
    ).toBe(false);
    expect(
      (config.rules?.comments as { "min-spaces-from-content"?: number })?.[
        "min-spaces-from-content"
      ],
    ).toBe(1);
    expect(
      config.rules?.indentation as {
        spaces?: number;
        "indent-sequences"?: boolean;
      },
    ).toEqual({
      spaces: 2,
      "indent-sequences": true,
    });
    expect(
      (config.rules?.braces as { "max-spaces-inside"?: number })?.[
        "max-spaces-inside"
      ],
    ).toBe(1);
    expect(
      (config.rules?.brackets as { "max-spaces-inside"?: number })?.[
        "max-spaces-inside"
      ],
    ).toBe(1);

    // The generated/external design-system manifest is not expected to follow
    // this repo's YAML style, so it must be excluded rather than tightened
    // rules being silently disabled repo-wide to accommodate it.
    expect((config.ignore ?? "").trim()).toBe(".github/design-system.yml");

    const ciText = await readText(".github/workflows/ci.yml");
    expect(ciText).toContain("config_file: .yamllint.yml");
  });

  test("issue-quality workflow rejects workflow_dispatch pull request numbers before mutation", async () => {
    const workflow = await readText(
      ".github/workflows/enforce-issue-quality.yml",
    );

    expect(workflow).toContain("issue_comment:");
    expect(workflow).toContain("Translate non-English issue comments");
    expect(workflow).toContain("shouldTranslateComment");
    expect(workflow).toContain("buildTranslatedCommentBody");
    expect(workflow).toContain("github.rest.issues.updateComment");
    expect(workflow).toContain(
      "group: issue-translation-${{ github.event.issue.number }}",
    );
    expect(workflow).not.toContain(
      "issue-comment-translation-${{ github.event.comment.id }}",
    );
    expect(workflow).toContain("if: github.event_name == 'issue_comment'");
    expect(workflow).toMatch(
      /translate:\s*\n\s*name: Translate non-English issues\s*\n\s*if: github\.event_name == 'issues' \|\| github\.event_name == 'workflow_dispatch'/,
    );
    expect(workflow).toMatch(
      /validate:\s*\n\s*if: github\.event_name == 'issues' \|\| github\.event_name == 'workflow_dispatch'/,
    );

    const commentJob = workflow
      .split(/\n {2}translate-comment:\n/)[1]!
      .split(/\n {2}[a-zA-Z]/)[0]!;
    expect(commentJob).toContain("parse-issue-translation-response.cjs");
    expect(commentJob).toContain("Apply inline comment translation");
    expect(commentJob).toContain("isPreparedSourceStillCurrent");
    expect(commentJob).toContain("updateComment");
    expect(commentJob).toContain("requires_translation == 'true'");
    expect(commentJob).toContain(
      "group: issue-translation-${{ github.event.issue.number }}",
    );
    expect(commentJob).toContain(
      "# Required to rewrite the triggering issue comment in place.",
    );
    expect(commentJob).toContain("sourceKey:");
    // Same fail-closed parse → apply gate as the issue path.
    const commentParse = commentJob
      .split("- name: Parse AI response")[1]!
      .split("- name: Apply inline comment translation")[0]!;
    expect(commentParse).toContain("parse-issue-translation-response.cjs");
    const commentRun = commentParse.split(/\n\s*run:\s*/)[1];
    expect(commentRun).toBeDefined();
    expect(commentRun!).not.toContain("${{");
    const commentApply = commentJob
      .split("- name: Apply inline comment translation")[1]!
      .split("- name: Persist comment translation control state")[0]!;
    const guardAt = commentApply.indexOf("isPreparedSourceStillCurrent({");
    const updateAt = commentApply.indexOf("updateComment");
    const missingAt = commentApply.indexOf(
      "missingRequiredTranslationFields({",
    );
    expect(guardAt).toBeGreaterThanOrEqual(0);
    expect(updateAt).toBeGreaterThanOrEqual(0);
    expect(missingAt).toBeGreaterThanOrEqual(0);
    expect(missingAt).toBeLessThan(updateAt);
    expect(guardAt).toBeLessThan(updateAt);
    expect(commentApply).toContain("omitted required field(s)");

    // Job-scoped permissions only (no top-level issues:write; no actions:write).
    expect(workflow).toMatch(
      /jobs:\s*\n\s*translate:[\s\S]*?permissions:\s*\n(?:\s*#.*\n)*\s*contents: read\s*\n(?:\s*#.*\n)*\s*issues: write\s*\n(?:\s*#.*\n)*\s*models: read/,
    );
    const translateJob = workflow
      .split(/\n {2}translate:\n/)[1]!
      .split(/\n {2}[a-zA-Z]/)[0]!;
    expect(translateJob).not.toMatch(/actions:\s*write/);
    expect(workflow).toMatch(
      /jobs:\s*\n\s*translate:[\s\S]*?validate:[\s\S]*?permissions:\s*\n\s*contents: read\s*\n\s*#.*\n\s*issues: write/,
    );
    const parsed = Bun.YAML.parse(workflow) as RunnerWorkflow;
    expect(parsed.permissions).toEqual({});

    // Non-cancelling per-issue concurrency at workflow and translate-job scope.
    expect(workflow).toContain(
      "group: issue-quality-${{ github.event.issue.number || inputs.issue_number }}",
    );
    expect(workflow).toContain(
      "group: issue-translation-${{ github.event.issue.number || inputs.issue_number }}",
    );
    const workflowConcurrency = workflow.split(/jobs:\s*\n/)[0]!;
    expect(workflowConcurrency).toMatch(
      /concurrency:\s*\n\s*group: issue-quality-[^\n]*\n\s*cancel-in-progress:\s*false/,
    );
    expect(translateJob).toMatch(
      /concurrency:\s*\n\s*group: issue-translation-[^\n]*\n\s*cancel-in-progress:\s*false/,
    );
    expect(translateJob).toContain("translation-state-degraded");
    expect(translateJob).toContain("core.summary");

    // Trusted scripts always come from the repository default branch.
    const checkoutStep = workflow
      .split("- name: Checkout trusted workflow code")[1]!
      .split(/\n {6}- name:/)[0]!;
    expect(checkoutStep).toContain(
      "ref: ${{ github.event.repository.default_branch }}",
    );
    expect(checkoutStep).toContain("persist-credentials: false");
    expect(checkoutStep).toContain("sparse-checkout: .github/scripts");

    const script = workflow
      .split("- name: Validate issue quality")[1]!
      .split("script: |")[1]!
      .split(/\n {6}- name:/)[0]!;

    // Invalid issue numbers fail before any issues API call.
    const invalidNumberIdx = script.indexOf(
      "Invalid workflow_dispatch issue_number:",
    );
    const firstIssuesGetIdx = script.indexOf("github.rest.issues.get({");
    expect(invalidNumberIdx).toBeGreaterThan(-1);
    expect(firstIssuesGetIdx).toBeGreaterThan(-1);
    expect(invalidNumberIdx).toBeLessThan(firstIssuesGetIdx);

    // Non-default-branch dispatches fail before any issues API mutation.
    const branchGuardIdx = script.indexOf(
      "const nonDefaultBranchFailure = rejectsWorkflowDispatchNonDefaultBranch(",
    );
    const firstMutationIdx = script.indexOf("github.rest.issues.update({");
    expect(branchGuardIdx).toBeGreaterThan(-1);
    expect(firstMutationIdx).toBeGreaterThan(-1);
    expect(branchGuardIdx).toBeLessThan(firstMutationIdx);
    expect(branchGuardIdx).toBeLessThan(firstIssuesGetIdx);

    // Pull-request numbers are rejected after issues.get and before mutations.
    const prGuardIdx = script.indexOf(
      "const pullRequestFailure = rejectsWorkflowDispatchPullRequest(",
    );
    const listCommentsIdx = script.indexOf("github.rest.issues.listComments");
    const addLabelsIdx = script.indexOf("github.rest.issues.addLabels");
    expect(prGuardIdx).toBeGreaterThan(-1);
    expect(prGuardIdx).toBeGreaterThan(firstIssuesGetIdx);
    expect(prGuardIdx).toBeLessThan(listCommentsIdx);
    expect(prGuardIdx).toBeLessThan(addLabelsIdx);
    expect(prGuardIdx).toBeLessThan(firstMutationIdx);
    expect(script).toContain("if (pullRequestFailure) {");
    expect(script).toContain("core.setFailed(pullRequestFailure);");

    const translateScript = workflow
      .split("- name: Prepare translation")[1]!
      .split("- name: Detect and translate")[0]!;
    const branchGuardIdxTranslate = translateScript.indexOf(
      "rejectsWorkflowDispatchNonDefaultBranch(",
    );
    const issuesGetIdxTranslate = translateScript.indexOf(
      "github.rest.issues.get({",
    );
    expect(branchGuardIdxTranslate).toBeGreaterThan(-1);
    expect(issuesGetIdxTranslate).toBeGreaterThan(-1);
    expect(branchGuardIdxTranslate).toBeLessThan(issuesGetIdxTranslate);
    expect(translateScript).toContain("resolveControlState");
    expect(translateScript).toContain(
      "Never trust author-editable issue body markers",
    );

    const applyScript = workflow
      .split("- name: Apply inline translation")[1]!
      .split("- name: Persist translation control state")[0]!;
    const staleGuardIdx = applyScript.indexOf("isPreparedSourceStillCurrent({");
    const issueUpdateIdx = applyScript.indexOf("github.rest.issues.update(");
    expect(staleGuardIdx).toBeGreaterThan(-1);
    expect(issueUpdateIdx).toBeGreaterThan(-1);
    expect(staleGuardIdx).toBeLessThan(issueUpdateIdx);
    expect(applyScript).toContain("persistTranslationControlState");
    expect(applyScript).toContain("Translation control state not persisted");
    expect(applyScript).toContain("sourceComplete");
    expect(applyScript).toContain("source remains retryable");
    expect(applyScript).toContain("missingRequiredTranslationFields");
    expect(applyScript).toContain("omitted required field(s)");
    expect(applyScript).toMatch(/sourceComplete,\s*\n\s*\}/);
    expect(
      applyScript.indexOf("missingRequiredTranslationFields({"),
    ).toBeLessThan(applyScript.indexOf("github.rest.issues.update("));

    const parseStep = workflow
      .split("- name: Parse AI response")[1]!
      .split("- name: Apply inline translation")[0]!;
    expect(parseStep).toContain("parse-issue-translation-response.cjs");
    expect(parseStep).not.toContain("node -e");
    expect(parseStep).not.toContain("node <<");
    // AI output must stay in env, never interpolated into the shell run script.
    expect(parseStep.split(/\n\s*run:\s*/)[1] || "").not.toContain("${{");

    const persistStep = workflow
      .split("- name: Persist translation control state")[1]!
      .split(/\n {2}[a-zA-Z]/)[0]!;
    expect(persistStep).toContain("always()");
    expect(persistStep).toContain("requires_translation != 'true'");
    expect(persistStep).toContain("persistTranslationControlState");
    expect(persistStep).toContain("SOURCE_COMPLETE");
    expect(persistStep).toContain("detectedLanguageForControlPersist");
    expect(persistStep).toContain(
      'const sourceComplete = process.env.SOURCE_COMPLETE === "true"',
    );
    expect(persistStep).toMatch(/sourceComplete,\s*\n\s*\}/);
    // Missing DETECTED_LANG on incomplete/skipped parse must not default to English.
    expect(persistStep).not.toContain('DETECTED_LANG || "English"');
    expect(persistStep).not.toContain("DETECTED_LANG || 'English'");
    expect(persistStep).not.toContain("silent_state");
    expect(persistStep).not.toContain("cleanup_comment_ids");
    expect(workflow).not.toContain("Save translation control state cache");
    expect(workflow).not.toContain("Remove migrated English control comments");
    expect(workflow).not.toContain("Restore translation control state cache");

    const commentPersist = workflow
      .split("- name: Persist comment translation control state")[1]!
      .split(/\n {2}[a-zA-Z]/)[0]!;
    expect(commentPersist).toContain(
      'const sourceComplete = process.env.SOURCE_COMPLETE === "true"',
    );
    expect(commentPersist).toContain("detectedLanguageForControlPersist");
    expect(commentPersist).toMatch(/sourceComplete,\s*\n\s*\}/);
    expect(commentPersist).not.toContain('DETECTED_LANG || "English"');
    expect(commentPersist).not.toContain("DETECTED_LANG || 'English'");
    const commentApplyStep = workflow
      .split("- name: Apply inline comment translation")[1]!
      .split("- name: Persist comment translation control state")[0]!;
    expect(commentApplyStep).toContain("sourceComplete");
    expect(commentApplyStep).toContain("source remains retryable");
    expect(commentApplyStep).toContain("missingRequiredTranslationFields");
    expect(commentApplyStep).toContain("omitted required field(s)");
    const commentMissingAt = commentApplyStep.indexOf(
      "missingRequiredTranslationFields({",
    );
    const commentUpdateAt = commentApplyStep.indexOf("updateComment");
    expect(commentMissingAt).toBeGreaterThanOrEqual(0);
    expect(commentUpdateAt).toBeGreaterThanOrEqual(0);
    expect(commentMissingAt).toBeLessThan(commentUpdateAt);

    // Helper contract: always-visible bookkeeping; sticky oldest upsert; body non-authoritative.
    const helperSrc = await readText(".github/scripts/issue-translation.cjs");
    expect(helperSrc).toContain("shouldOmitVisibleBookkeeping");
    expect(helperSrc).toContain("findStickyControlComment");
    expect(helperSrc).toContain("detectedLanguageForControlPersist");
    expect(helperSrc).toContain("Automated translation bookkeeping");
    expect(helperSrc).toContain("canonical comment first");
    expect(helperSrc).toContain(
      "Authoritative control state comes only from verified bot-owned comments",
    );
    expect(helperSrc).toContain("sourceComplete");
    expect(helperSrc).not.toContain("writeFileControlState");
    expect(helperSrc).not.toContain(".ocx-translation-state");
  });

  test("container image workflow builds on hosted runners and pushes only gated GHCR digests", async () => {
    const text = await readText(".github/workflows/container.yml");
    const workflow = Bun.YAML.parse(text) as {
      on?: {
        pull_request?: { branches?: string[] };
        push?: { branches?: string[]; tags?: string[] };
        workflow_dispatch?: {
          inputs?: Record<string, { type?: string; required?: boolean }>;
        };
      };
      permissions?: Record<string, string>;
      jobs?: Record<
        string,
        {
          if?: string;
          "runs-on"?: string;
          "timeout-minutes"?: number;
          permissions?: Record<string, string>;
          steps?: Array<{
            name?: string;
            id?: string;
            uses?: string;
            if?: string;
            with?: Record<string, unknown>;
            env?: Record<string, string>;
            run?: string;
          }>;
        }
      >;
    };

    expect([...(workflow.on?.pull_request?.branches ?? [])].sort()).toEqual([
      "main",
    ]);
    expect([...(workflow.on?.push?.branches ?? [])]).toEqual([]);
    expect(workflow.on?.push?.tags).toEqual(["v*.*.*"]);
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    expect(workflow.on?.workflow_dispatch?.inputs?.expected_sha).toEqual({
      description:
        "Optional immutable release SHA; required by release.yml tag dispatches",
      required: false,
      type: "string",
    });
    expect(workflow.permissions).toEqual({ contents: "read" });

    const jobs = Object.keys(workflow.jobs ?? {});
    expect(jobs).toEqual(["image", "publish"]);
    const image = workflow.jobs?.image;
    const publish = workflow.jobs?.publish;
    expect(image?.["runs-on"]).toBe("ubuntu-latest");
    expect(publish?.["runs-on"]).toBe("ubuntu-latest");
    expect(image?.["timeout-minutes"]).toBe(20);
    expect(publish?.["timeout-minutes"]).toBe(20);
    expect(image?.permissions).toEqual({ contents: "read", packages: "none" });
    expect(publish?.permissions).toEqual({
      contents: "read",
      packages: "write",
      actions: "read",
    });
    expect(text).not.toMatch(/packages:\s*\$\{\{/);
    expect(String(image?.if ?? "")).toContain("pull_request");
    expect(String(image?.if ?? "")).not.toContain("refs/heads/dev");
    expect(String(publish?.if ?? "")).toContain("refs/tags/v");
    expect(String(publish?.if ?? "")).toContain("workflow_dispatch");
    expect(String(publish?.if ?? "")).toContain("refs/heads/main");
    // release.yml dispatches this workflow on the tag ref (GITHUB_TOKEN tag
    // pushes never fire `push`). Publish must accept it; the non-push image
    // job must not duplicate the build for that same dispatch.
    expect(String(publish?.if ?? "")).toContain(
      "github.event_name == 'workflow_dispatch' && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v'))",
    );
    expect(String(image?.if ?? "")).toContain(
      "!startsWith(github.ref, 'refs/tags/v')",
    );
    expect(text).toContain(
      "cancel-in-progress: ${{ !((github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')) || (github.event_name == 'workflow_dispatch' && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v')))) }}",
    );

    expect(text).not.toContain("chef-control");
    expect(text).not.toMatch(/\/home\/[A-Za-z0-9_-]+\//);
    expect(text).not.toContain("deploy.yml");
    expect(text).not.toMatch(/uses:\s+\S+@(?:v\d+|main|master)\b/);
    expect(text).not.toMatch(
      /^\s*-\s+uses:\s+\S+@(?![0-9a-f]{40}(?=[ \t]*(?:#.*)?$))\S+/m,
    );
    expect(text).toContain(
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7",
    );
    expect(text).toContain(
      "docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550 # v4.8.0",
    );
    expect(text).toContain(
      "docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc # v7.4.0",
    );
    expect(text).toContain(
      "docker/setup-qemu-action@99012661954931238ded8c8b007157a8430204e1 # v4.4.0",
    );
    expect(text).toContain(
      "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069 # v4.4.1",
    );

    const imageSteps = image?.steps ?? [];
    const publishSteps = publish?.steps ?? [];
    const imageCheckout = imageSteps.find((step) => step.name === "Checkout");
    const publishCheckout = publishSteps.find(
      (step) => step.name === "Checkout",
    );
    expect(imageCheckout?.with?.["persist-credentials"]).toBe(false);
    expect(publishCheckout?.with?.["persist-credentials"]).toBe(false);
    expect(publishCheckout?.with?.["fetch-depth"]).toBe(0);
    const onMain = publishSteps.find(
      (step) => step.name === "Verify commit is on main",
    );
    const requireCi = publishSteps.find(
      (step) => step.name === "Require successful Cross-platform CI",
    );
    expect(onMain?.run ?? "").toContain("merge-base --is-ancestor");
    expect(onMain?.run ?? "").toContain("origin/main");
    expect(onMain?.run ?? "").toContain('SHA" != "$EXPECTED_SHA');
    expect(onMain?.run ?? "").not.toContain("${{");
    expect(requireCi?.run ?? "").toContain("gh run list --workflow ci.yml");
    expect(requireCi?.run ?? "").not.toContain("${{");
    expect(
      imageSteps.find((step) => step.name === "Log in to GHCR"),
    ).toBeUndefined();
    const login = publishSteps.find((step) => step.name === "Log in to GHCR");
    const imageBuild = imageSteps.find((step) => step.id === "build");
    const publishBuild = publishSteps.find((step) => step.id === "build");
    const publishMeta = publishSteps.find((step) => step.id === "meta");
    const imageSummary = imageSteps.find(
      (step) => step.name === "Record digest",
    );
    const publishSummary = publishSteps.find(
      (step) => step.name === "Record digest",
    );
    expect(login).toBeDefined();
    expect(imageBuild).toBeDefined();
    expect(publishBuild).toBeDefined();
    expect(publishMeta).toBeDefined();
    expect(imageSummary).toBeDefined();
    expect(publishSummary).toBeDefined();
    expect(publishSummary?.run).toContain(
      "GHCR publish returned no immutable sha256 digest",
    );
    expect(imageSummary?.run).not.toContain(
      "GHCR publish returned no immutable sha256 digest",
    );
    expect(publishSummary?.env?.DIGEST).toBe(
      "${{ steps.build.outputs.digest }}",
    );
    expect(publishSummary?.run).toContain('"schemaVersion": 1');
    expect(publishSummary?.run).toContain(
      '"imageDigest": os.environ["DIGEST"]',
    );
    const upload = publishSteps.find(
      (step) => step.name === "Upload immutable release image identity",
    );
    expect(upload?.uses).toBe(
      "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
    );
    expect(upload?.if).toBe("startsWith(github.ref, 'refs/tags/v')");
    expect(upload?.with).toMatchObject({
      name: "release-image",
      path: "release-image.json",
      "if-no-files-found": "error",
    });
    // Tag-ref dispatch is validated like a tag push: semver shape, and the
    // version tags are derived from the tag, never from a moving branch.
    expect(publishMeta!.run).toContain(
      '[[ "$EVENT_NAME" == "workflow_dispatch" && "$REF" == refs/tags/* ]]',
    );
    expect(publishMeta!.run).toContain(
      "git tag ${REF_NAME} does not match package.json version",
    );

    expect(login!.if).toBeUndefined();
    expect(login!.uses).toBe(
      "docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550",
    );
    expect(imageBuild!.uses).toBe(
      "docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc",
    );
    expect(publishBuild!.uses).toBe(
      "docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc",
    );
    expect(imageBuild!.with?.push).toBe(false);
    // A multi-arch manifest list cannot load into docker; the smoke build below
    // is the amd64-only load:true build that materializes a runnable image.
    expect(imageBuild!.with?.load ?? false).toBe(false);
    expect(imageBuild!.with?.platforms).toBe("linux/amd64,linux/arm64");
    const imageQemu = imageSteps.find((step) => step.name === "Set up QEMU");
    const imageBuildx = imageSteps.find(
      (step) => step.name === "Set up Buildx",
    );
    expect(imageQemu?.uses).toBe(
      "docker/setup-qemu-action@99012661954931238ded8c8b007157a8430204e1",
    );
    expect(imageQemu?.with?.platforms).toBe("arm64");
    expect(imageBuildx?.uses).toBe(
      "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069",
    );
    expect(imageSteps.indexOf(imageQemu!)).toBeLessThan(
      imageSteps.indexOf(imageBuildx!),
    );
    expect(imageSteps.indexOf(imageBuildx!)).toBeLessThan(
      imageSteps.indexOf(imageBuild!),
    );
    const smokeBuild = imageSteps.find((step) => step.id === "smoke-build");
    expect(smokeBuild?.uses).toBe(
      "docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc",
    );
    expect(smokeBuild?.with?.push).toBe(false);
    expect(smokeBuild?.with?.load).toBe(true);
    expect(smokeBuild?.with?.platforms).toBe("linux/amd64");
    const smoke = imageSteps.find((step) => step.name === "Smoke test image");
    expect(smoke?.run ?? "").toContain("docker run");
    expect(smoke?.run ?? "").toContain("OPENCODEX_SMOKE_EXPECT_SHA");
    expect(smoke?.run ?? "").toContain("scripts/healthz-smoke.sh");
    expect(publishBuild!.with?.push).toBe(true);
    expect(publishBuild!.with?.load).toBe(false);
    expect(publishBuild!.with?.platforms).toBe("linux/amd64,linux/arm64");
    const qemu = publishSteps.find((step) => step.name === "Set up QEMU");
    const buildx = publishSteps.find((step) => step.name === "Set up Buildx");
    expect(qemu?.uses).toBe(
      "docker/setup-qemu-action@99012661954931238ded8c8b007157a8430204e1",
    );
    expect(qemu?.with?.platforms).toBe("arm64");
    expect(buildx?.uses).toBe(
      "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069",
    );
    expect(publishSteps.indexOf(qemu!)).toBeLessThan(
      publishSteps.indexOf(buildx!),
    );
    expect(publishSteps.indexOf(buildx!)).toBeLessThan(
      publishSteps.indexOf(login!),
    );
    expect(publishSteps.indexOf(buildx!)).toBeLessThan(
      publishSteps.indexOf(publishBuild!),
    );
    expect(imageBuild!.with?.provenance).toBe(false);
    expect(publishBuild!.with?.provenance).toBe("mode=max");
    expect(imageBuild!.with?.sbom).toBe(false);
    expect(publishBuild!.with?.sbom).toBe(true);
    expect(String(imageBuild!.with?.["build-args"] ?? "")).toContain(
      "VCS_REF=${{ github.sha }}",
    );
    expect(String(publishBuild!.with?.["build-args"] ?? "")).toContain(
      "VCS_REF=${{ github.sha }}",
    );
    expect(String(publishBuild!.with?.["build-args"] ?? "")).toContain(
      "VERSION=${{ steps.meta.outputs.version }}",
    );

    expect(publishMeta!.run ?? "").toContain(
      "json.load(open('package.json'))['version']",
    );
    expect(publishMeta!.run ?? "").not.toContain("${{");
    expect(publishMeta!.run ?? "").toContain(
      "publish job ran outside the push gate",
    );

    const match = (publishMeta!.run ?? "").match(/=~ (\^\S+\$) \]\]/);
    expect(match).not.toBeNull();
    const tagShape = new RegExp(match![1]!);
    const publishIf = String(publish?.if ?? "");
    const shouldPublishJob = (event: string, ref: string) =>
      Boolean(evaluateRunnerExpression(publishIf, event, ref));
    const shouldPush = (event: string, ref: string) =>
      shouldPublishJob(event, ref) &&
      (((event === "push" || event === "workflow_dispatch") &&
        tagShape.test(ref)) ||
        (event === "workflow_dispatch" && ref === "refs/heads/main"));
    expect(shouldPush("push", "refs/tags/v1.2.3")).toBe(true);
    expect(shouldPush("push", "refs/tags/v1.2.3-preview.4")).toBe(true);
    expect(shouldPush("workflow_dispatch", "refs/heads/main")).toBe(true);
    expect(shouldPush("workflow_dispatch", "refs/tags/v1.2.3")).toBe(true);
    expect(shouldPush("push", "refs/heads/dev")).toBe(false);
    expect(shouldPush("pull_request", "refs/pull/1/merge")).toBe(false);
    expect(shouldPush("workflow_dispatch", "refs/heads/dev")).toBe(false);
    expect(shouldPush("push", "refs/tags/v1.2")).toBe(false);
    expect(shouldPush("push", "refs/tags/vfoo")).toBe(false);

    expect(imageSummary!.run ?? "").toContain("GITHUB_STEP_SUMMARY");
    expect(publishSummary!.run ?? "").toContain("digest");
  });

  test("React Doctor workflow is SHA-pinned, engine-pinned, gating, and read-only", async () => {
    const workflow = await readText(".github/workflows/react-doctor.yml");

    expect(workflow).toContain(
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    );
    expect(workflow).toContain(
      "millionco/react-doctor@695e46eee203a5d1855020191aa7e9c010a1250e",
    );
    expect(workflow).not.toMatch(
      /^\s*-\s+uses:\s+\S+@(?![0-9a-f]{40}(?=[ \t]*(?:#.*)?$))\S+/m,
    );

    // Engine pin: the action wrapper would fetch react-doctor@latest without it.
    expect(workflow).toContain('version: "0.9.2"');

    // Action pin must accept CLI JSON schemaVersion 3 (baseline reports from 0.9.x).
    // v2.1.0's ensure-json-report only knew schemas 1–2 and failed every PR scan.
    // Gating + least privilege: read-only token, all write-scoped outputs off.
    // pull-requests: read is required so the action can list PR files for
    // --changed-files-from; without it, fork PRs fail with ENOENT on that file.
    expect(workflow).toContain("contents: read");
    expect(workflow).toContain("pull-requests: read");
    expect(workflow).not.toContain(": write");
    expect(workflow).toMatch(/^\s+blocking:\s+warning\s*$/m);
    expect(workflow).toMatch(/^\s+comment:\s+false\s*$/m);
    expect(workflow).toMatch(/^\s+review-comments:\s+false\s*$/m);
    expect(workflow).toMatch(/^\s+commit-status:\s+false\s*$/m);
    expect(workflow).toContain("timeout-minutes: 10");
  });

  test("React Doctor package scripts pin the exact engine version with no @latest anywhere", async () => {
    const guiPkg = await readText("gui/package.json");
    const rootPkg = await readText("package.json");
    const doctorConfig = await readText("gui/doctor.config.json");

    expect(guiPkg).toContain("react-doctor@0.9.2");
    expect(guiPkg).not.toContain("react-doctor@latest");
    expect(rootPkg).not.toContain("react-doctor@latest");
    expect(doctorConfig).toContain('"blocking": "warning"');
    expect(rootPkg).toContain(
      '"doctor:gui:if-changed": "bun scripts/doctor-gui-if-changed.ts"',
    );
    expect(rootPkg).toContain('"lint:root": "eslint ."');
    expect(rootPkg).toContain('"lint:gui": "cd gui && bun run lint"');
    expect(rootPkg).toContain(
      '"lint": "bun run lint:root && bun run lint:gui"',
    );
    // Gating steps include React Doctor after privacy scan on gui/ pushes.
    expect(rootPkg).toContain(
      "bun run typecheck && bun run lint:root && bun run lint:gui && bun run test",
    );
    expect(rootPkg).toContain(
      "bun run privacy:scan && bun run doctor:gui:if-changed",
    );
  });
});

describe("doctor-gui-if-changed", () => {
  test("guiPathsChanged is a slash-guarded gui/ prefix predicate", async () => {
    const { guiPathsChanged } =
      await import("../scripts/doctor-gui-if-changed");

    expect(guiPathsChanged(["gui/src/App.tsx"])).toBe(true);
    expect(guiPathsChanged(["gui"])).toBe(true);
    expect(guiPathsChanged(["scripts/foo.ts", "gui/package.json"])).toBe(true);
    expect(guiPathsChanged(["scripts/foo.ts"])).toBe(false);
    expect(guiPathsChanged(["guitools/x.ts"])).toBe(false);
    expect(guiPathsChanged([])).toBe(false);
  });

  test("looksLikeDoctorInfraFailure detects registry/network outages", async () => {
    const { looksLikeDoctorInfraFailure } =
      await import("../scripts/doctor-gui-if-changed");
    expect(
      looksLikeDoctorInfraFailure(
        "npm ERR! network getaddrinfo ENOTFOUND registry.npmjs.org",
      ),
    ).toBe(true);
    expect(looksLikeDoctorInfraFailure("npm ERR! code ECONNRESET")).toBe(true);
    expect(looksLikeDoctorInfraFailure("npm ERR! network timeout")).toBe(true);
    expect(looksLikeDoctorInfraFailure("All 2 issues\nBugs > 1 errors")).toBe(
      false,
    );
    // Findings copy can mention "network" without being an infra outage.
    expect(looksLikeDoctorInfraFailure("Network requests > 1 errors")).toBe(
      false,
    );
  });

  test("DRY_RUN prints the run/skip decision without spawning the doctor", () => {
    const run = Bun.spawnSync(["bun", doctorGuiIfChangedScript], {
      env: {
        ...process.env,
        DOCTOR_DRY_RUN: "1",
        DOCTOR_FILES: "gui/src/App.tsx\nscripts/x.ts",
      },
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toContain("doctor:run");

    const skip = Bun.spawnSync(["bun", doctorGuiIfChangedScript], {
      env: {
        ...process.env,
        DOCTOR_DRY_RUN: "1",
        DOCTOR_FILES: "scripts/x.ts\nREADME.md",
      },
    });
    expect(skip.exitCode).toBe(0);
    expect(skip.stdout.toString()).toContain("doctor:skip");
  });

  test("degrades gracefully when the doctor engine is unavailable (offline prepush)", () => {
    const run = Bun.spawnSync(["bun", doctorGuiIfChangedScript], {
      env: {
        ...process.env,
        DOCTOR_FILES: "gui/src/App.tsx",
        DOCTOR_CMD: "definitely-not-a-real-command-xyz",
      },
    });
    expect(run.exitCode).toBe(0);
    expect(run.stderr.toString()).toContain("skipping scan");
  });

  test("soft-skips when doctor exits nonzero due to a registry/network failure", () => {
    // Simulate `bun run doctor` starting, then npx failing offline: numeric status
    // plus registry noise in stderr — must not gate the push.
    // cwd for DOCTOR_CMD is gui/, so reach fixtures via ../scripts/...
    const run = Bun.spawnSync(["bun", doctorGuiIfChangedScript], {
      env: {
        ...process.env,
        DOCTOR_FILES: "gui/src/App.tsx",
        DOCTOR_CMD: "bun ../scripts/fixtures/doctor-offline-exit.ts",
      },
    });
    expect(run.exitCode).toBe(0);
    expect(run.stderr.toString()).toContain("skipping scan");
  });

  test("propagates a non-zero doctor exit so findings gate the push", () => {
    const run = Bun.spawnSync(["bun", doctorGuiIfChangedScript], {
      env: {
        ...process.env,
        DOCTOR_FILES: "gui/src/App.tsx",
        DOCTOR_CMD: "bun ../scripts/fixtures/doctor-findings-exit.ts",
      },
    });
    expect(run.exitCode).not.toBe(0);
  });

  test("isDoctorBufferOverflow recognizes ENOBUFS / maxBuffer errors", async () => {
    const { isDoctorBufferOverflow } =
      await import("../scripts/doctor-gui-if-changed");
    expect(isDoctorBufferOverflow("ENOBUFS")).toBe(true);
    expect(isDoctorBufferOverflow("ERR_CHILD_PROCESS_STDIO_MAXBUFFER")).toBe(
      true,
    );
    expect(isDoctorBufferOverflow("ENOENT")).toBe(false);
    expect(isDoctorBufferOverflow(undefined)).toBe(false);
  });

  test("hard-fails when doctor output exceeds maxBuffer (does not soft-skip)", () => {
    const run = Bun.spawnSync(["bun", doctorGuiIfChangedScript], {
      env: {
        ...process.env,
        DOCTOR_FILES: "gui/src/App.tsx",
        DOCTOR_CMD: "bun ../scripts/fixtures/doctor-huge-output.ts",
        // Tiny buffer so the fixture's stdout trips the overflow branch.
        OCX_DOCTOR_MAX_BUFFER: "256",
      },
    });
    expect(run.exitCode).not.toBe(0);
    expect(run.stderr.toString()).toContain("exceeded buffer");
  });
});
