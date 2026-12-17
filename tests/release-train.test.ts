import { describe, expect, test } from "bun:test";

const read = (path: string) =>
  Bun.file(new URL("../" + path, import.meta.url)).text();

interface WorkflowStep {
  name: string;
  if?: string;
  "working-directory"?: string;
  run?: string;
  env?: Record<string, string>;
  uses?: string;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  if: string;
  needs?: string | string[];
  "timeout-minutes": number;
  permissions: Record<string, string>;
  outputs?: Record<string, string>;
  steps: WorkflowStep[];
}

interface ReleaseTrainWorkflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<"candidate" | "verify" | "publish", WorkflowJob>;
}

function parseReleaseTrain(workflow: string): ReleaseTrainWorkflow {
  return Bun.YAML.parse(workflow) as ReleaseTrainWorkflow;
}

describe("OpenCodex automated release train", () => {
  test("only trusted main gets write tokens, with a serialized train", async () => {
    const text = await read(".github/workflows/release-train.yml");
    const workflow = parseReleaseTrain(text);
    expect(workflow.permissions).toEqual({});
    expect(workflow.on).toHaveProperty("push");
    expect(workflow.on).toHaveProperty("schedule");
    expect(workflow.on.schedule).toEqual([{ cron: "17 6 * * *" }]);
    expect(text).not.toContain('"17 * * * *"');
    expect(text).toContain("next push or daily run");
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    expect(workflow.concurrency).toEqual({
      group: "ocx-release-train-main",
      "cancel-in-progress": false,
    });

    const trustedCondition =
      "github.repository == 'GroepOnline/opencodex' && github.ref == 'refs/heads/main'";
    expect(workflow.jobs.candidate.if).toBe(trustedCondition);
    expect(workflow.jobs.candidate.permissions).toEqual({
      contents: "read",
    });
    expect(workflow.jobs.verify.if).toBe(
      `${trustedCondition} && needs.candidate.outputs.ship == 'true'`,
    );
    expect(workflow.jobs.verify.permissions).toEqual({
      contents: "read",
    });

    const publish = workflow.jobs.publish;
    expect(publish.if).toBe(
      `${trustedCondition} && needs.candidate.outputs.ship == 'true'`,
    );
    expect(publish.needs).toEqual(["candidate", "verify"]);
    expect(publish["timeout-minutes"]).toBe(180);
    expect(publish.permissions).toEqual({
      contents: "write",
      actions: "write",
      "pull-requests": "write",
      packages: "read",
    });
    // npm OIDC belongs to release.yml. This job only dispatches that workflow.
    expect(publish.permissions).not.toHaveProperty("id-token");
    expect(text).toContain("persist-credentials: false");
    expect(text).not.toMatch(/uses:\s+\S+@(?:v\d+|main|master)\b/);

    const candidateRun = workflow.jobs.candidate.steps.find(
      (step) => step.name === "Select unused release candidate",
    )?.run;
    expect(candidateRun).toContain(
      'if [ "$current_sha" != "$GITHUB_SHA" ]; then',
    );
  });

  test("write token is isolated from repo-controlled verification and publish workspaces", async () => {
    const workflow = parseReleaseTrain(
      await read(".github/workflows/release-train.yml"),
    );
    const script = await read("scripts/release.ts");
    const prePush = await read("scripts/pre-push.ts");
    expect(prePush).not.toContain('from "../src/preflight"');
    expect(prePush).toContain('from "../src/preflight/verify"');

    const verifySteps = workflow.jobs.verify.steps;
    const verifyIndex = verifySteps.findIndex(
      (step) => step.name === "Run release verification without write token",
    );
    expect(verifyIndex).toBeGreaterThan(-1);
    const verify = verifySteps[verifyIndex]!;
    expect(verify.env?.GH_TOKEN).toBeUndefined();
    expect(verify.env?.GITHUB_TOKEN).toBeUndefined();
    expect(verify.env?.MATRIX_OS).toBe("ubuntu-latest");
    expect(verify.run).toContain("unset GH_TOKEN GITHUB_TOKEN");
    expect(verify.run).toContain("--preflight-only");
    expect(verify.run).not.toContain("--publish");

    const verifyCheckout = verifySteps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(verifyCheckout?.with?.ref).toBe("${{ github.sha }}");
    expect(verifyCheckout?.with?.["persist-credentials"]).toBe(false);

    const verifyRestore = verifySteps.find(
      (step) => step.name === "Restore exact main branch",
    );
    expect(verifyRestore?.env?.CANDIDATE_SHA).toBe(
      "${{ needs.candidate.outputs.sha }}",
    );
    expect(verifyRestore?.run).toContain(
      "trusted github.sha checkout does not match the verified candidate",
    );
    expect(verifyRestore?.run).toContain('git switch -C main "$CANDIDATE_SHA"');

    const publishSteps = workflow.jobs.publish.steps;
    const publishCheckout = publishSteps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(publishCheckout?.with?.ref).toBe("${{ github.sha }}");
    expect(publishCheckout?.with?.["persist-credentials"]).toBe(false);

    const publishRestore = publishSteps.find(
      (step) => step.name === "Restore exact main branch",
    );
    expect(publishRestore?.env?.CANDIDATE_SHA).toBe(
      "${{ needs.candidate.outputs.sha }}",
    );
    expect(publishRestore?.run).toContain(
      "trusted github.sha checkout does not match the verified candidate",
    );
    expect(publishRestore?.run).toContain(
      'git switch -C main "$CANDIDATE_SHA"',
    );
    expect(publishSteps.some((step) => step.run?.includes("bun install"))).toBe(
      false,
    );
    expect(
      publishSteps.some(
        (step) => step.name === "Run release verification without write token",
      ),
    ).toBe(false);

    const prepareIndex = publishSteps.findIndex(
      (step) =>
        step.name === "Prepare and validate release commit without write token",
    );
    const publishIndex = publishSteps.findIndex(
      (step) => step.name === "Publish npm, GitHub Release and GHCR image",
    );
    expect(prepareIndex).toBeGreaterThan(-1);
    expect(publishIndex).toBeGreaterThan(prepareIndex);

    const prepare = publishSteps[prepareIndex]!;
    expect(prepare.env?.GH_TOKEN).toBeUndefined();
    expect(prepare.env?.GITHUB_TOKEN).toBeUndefined();
    expect(prepare.run).toContain("unset GH_TOKEN GITHUB_TOKEN");
    expect(prepare.run).toContain("--prepare-only");
    expect(prepare.run).toContain("bun scripts/pre-push.ts");
    expect(prepare.run).not.toContain("--publish");

    const publish = publishSteps[publishIndex]!;
    expect(publish.env?.GH_TOKEN).toBe("${{ github.token }}");
    expect(publish.run).toContain("--verified-preflight");
    expect(publish.run).toContain("gh auth setup-git");
    expect(script).toContain(
      "--verified-preflight/--prepare-only are restricted to the trusted release-train workflow on main.",
    );
    expect(script).toContain(
      "release-train preflight completed without write-token exposure",
    );
    expect(script).toContain("--no-git-tag-version --ignore-scripts");
  });

  test("full CI and exact image identity are mandatory for a successful release", async () => {
    const workflow = await read(".github/workflows/release-train.yml");
    const script = await read("scripts/release.ts");
    expect(workflow).toContain(
      "bun scripts/release.ts --resume --preflight-only",
    );
    expect(workflow).toContain("bun scripts/release.ts --preflight-only");
    expect(workflow).toContain("bun scripts/release.ts --prepare-only");
    expect(
      workflow.match(/git switch -C main "\$CANDIDATE_SHA"/g),
    ).toHaveLength(2);
    expect(workflow).not.toContain("ref: ${{ needs.candidate.outputs.sha }}");
    expect(workflow).toContain(
      "bun scripts/release.ts --resume --publish --verified-preflight",
    );
    expect(workflow).not.toContain(
      "bun scripts/release.ts --publish --verified-preflight",
    );
    expect(script).toContain('const resume = args.includes("--resume")');
    expect(script).toContain("gh workflow run");
    expect(script).toContain("SERVICE_WORKFLOW");
    expect(script).toContain(
      "await assertUnusedReleaseVersion(packageName, version)",
    );
    expect(script).toContain("await watchRun(releaseRun.databaseId)");
    expect(script).not.toContain("await $`gh run watch");
    expect(script).toContain(
      "gh run view ${String(id)} --json conclusion,jobs,status,url",
    );
    expect(workflow).toContain("gh run download");
    expect(workflow).toContain("docker buildx imagetools inspect --raw");
    expect(workflow).toContain(
      'index("amd64") != null and index("arm64") != null',
    );
    expect(workflow).toContain(".imageRunId == $run");
    expect(workflow).toContain(".sourceSha == $sha");
    expect(workflow).toContain('test("^sha256:[0-9a-f]{64}$")');
    expect(workflow).not.toContain("npm publish --force");
    expect(workflow).not.toContain("git push --force");
  });

  test("skips superseded commits and documentation-only changes", async () => {
    const text = await read(".github/workflows/release-train.yml");
    expect(text).toContain('if [ "$current_sha" != "$remote_sha" ]; then');
    // Inherited upstream v2.x git tags must never outrank our v1.x GH Releases.
    expect(text).toContain("gh release view --json tagName --jq .tagName");
    expect(text).toContain(
      'git merge-base --is-ancestor "$latest_tag" "$current_sha"',
    );
    expect(text).not.toContain("git tag --merged HEAD --list");
    expect(text).toContain("git diff --name-only");
    expect(text).toContain("No releasable changes");
    expect(text).toContain("mode=resume");
    expect(text).toContain("mode=next");
    expect(text).toContain("ship=false");
  });

  test("frozen dependencies stay in the isolated verification job before publish", async () => {
    const release = parseReleaseTrain(
      await read(".github/workflows/release-train.yml"),
    );
    const verifySteps = release.jobs.verify.steps;
    const rootIndex = verifySteps.findIndex(
      (step) => step.name === "Install release dependencies",
    );
    const guiIndex = verifySteps.findIndex(
      (step) => step.name === "Install GUI release dependencies",
    );
    const verifyIndex = verifySteps.findIndex(
      (step) => step.name === "Run release verification without write token",
    );

    expect(rootIndex).toBeGreaterThan(-1);
    expect(guiIndex).toBeGreaterThan(rootIndex);
    expect(verifyIndex).toBeGreaterThan(guiIndex);
    for (const index of [rootIndex, guiIndex]) {
      expect(verifySteps[index]?.run).toBe("bun install --frozen-lockfile");
    }
    expect(verifySteps[guiIndex]?.["working-directory"]).toBe("gui");
    expect(verifySteps[guiIndex]?.env).toBeUndefined();

    const publishSteps = release.jobs.publish.steps;
    expect(
      publishSteps.some((step) => step.name === "Install release dependencies"),
    ).toBe(false);
    expect(
      publishSteps.some(
        (step) => step.name === "Install GUI release dependencies",
      ),
    ).toBe(false);

    const ci = Bun.YAML.parse(await read(".github/workflows/ci.yml")) as {
      jobs: { test: { steps: Array<{ name: string; run?: string }> } };
    };
    expect(
      ci.jobs.test.steps.find(
        (step) => step.name === "Install GUI dependencies",
      )?.run,
    ).toContain("bun install --frozen-lockfile");
  });
});
