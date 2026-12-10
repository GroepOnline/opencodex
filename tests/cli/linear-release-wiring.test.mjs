import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const workflowRoot = new URL("../../.github/workflows/", import.meta.url);
const wrapper = await readFile(
  new URL("linear-release-sync.yml", workflowRoot),
  "utf8",
);
const producer = await readFile(
  new URL("linear-release-producer.yml", workflowRoot),
  "utf8",
);
const publisher = await readFile(new URL("release.yml", workflowRoot), "utf8");
const pin = wrapper.match(
  /uses: (GroepOnline\/([^/]+))\/\.github\/workflows\/linear-release-producer\.yml@([a-f0-9]{40})/,
);
assert.ok(
  pin,
  "the same-repository reusable producer is pinned to a real immutable commit",
);
const repository = pin[1];
const dispatch = publisher.split("  linear-sync-dispatch:\n")[1];
assert.ok(dispatch, "the actual publication workflow owns the sync dispatch");
const script = dispatch
  .split("          script: |\n")[1]
  .split("\n")
  .filter((line) => line.startsWith("            ") || !line.trim())
  .map((line) => line.slice(12))
  .join("\n");
const execute = new (Object.getPrototypeOf(async function () {}).constructor)(
  "core",
  "github",
  "context",
  "process",
  "Buffer",
  script,
);

async function run(options = {}) {
  const calls = [];
  const errors = [];
  const infos = [];
  const context = { repo: { owner: "GroepOnline", repo: pin[2] } };
  const github = {
    rest: {
      repos: {
        async getContent() {
          return {
            data: {
              type: "file",
              encoding: "base64",
              size: 32,
              content: Buffer.from(
                JSON.stringify({ version: options.version || "1.2.3" }),
              ).toString("base64"),
            },
          };
        },
        async getReleaseByTag({ tag }) {
          return {
            data: {
              tag_name: tag,
              published_at: "2026-01-01T00:00:00Z",
              draft: false,
              prerelease: false,
              ...options.release,
            },
          };
        },
      },
      actions: {
        async createWorkflowDispatch(args) {
          calls.push(args);
          if (options.lostAck) throw new Error("synthetic lost ack");
        },
      },
    },
  };
  await execute(
    {
      info: (value) => infos.push(value),
      setFailed: (value) => errors.push(value),
    },
    github,
    context,
    {
      env: {
        SOURCE_SHA: "a".repeat(40),
        RELEASE_TAG: "v" + (options.version || "1.2.3"),
      },
    },
    Buffer,
  );
  return { calls, errors, infos };
}

test("tag wrapper delegates only to the pinned producer with read and OIDC permission", () => {
  assert.ok(wrapper.includes("workflow_dispatch:"));
  assert.ok(wrapper.includes("startsWith(github.ref, 'refs/tags/v')"));
  assert.ok(wrapper.includes("github.repository == '" + repository + "'"));
  assert.ok(wrapper.includes("contents: read"));
  assert.ok(wrapper.includes("id-token: write"));
  assert.ok(wrapper.includes("cancel-in-progress: false"));
  assert.ok(!wrapper.includes("secrets:"));
  assert.ok(!wrapper.includes("actions: write"));
  assert.ok(!wrapper.includes("pull_request"));
});
test("the wrapper records exact producer source bytes to make copy drift visible", () => {
  const recorded = wrapper.match(/# Producer source SHA256: ([a-f0-9]{64})/);
  assert.ok(recorded);
  assert.equal(
    createHash("sha256").update(producer).digest("hex"),
    recorded[1],
  );
});
test("automatic dispatch is opt-in after successful publication and holds no OIDC permission", () => {
  assert.ok(dispatch.includes("needs: publish"));
  assert.ok(dispatch.includes("vars.LINEAR_RELEASE_SYNC_ENABLED == 'true'"));
  assert.ok(dispatch.includes("github.repository == '" + repository + "'"));
  assert.ok(dispatch.includes("actions: write"));
  assert.ok(dispatch.includes("contents: read"));
  assert.ok(!dispatch.includes("id-token:"));
  assert.ok(!dispatch.includes("secrets."));
  assert.ok(!dispatch.includes("continue-on-error"));
  assert.ok(dispatch.includes("retries: 0"));
});
test("published release dispatch targets the actual version tag, never a moving branch", async () => {
  const result = await run();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.calls, [
    {
      owner: "GroepOnline",
      repo: pin[2],
      workflow_id: "linear-release-sync.yml",
      ref: "v1.2.3",
    },
  ]);
  assert.match(result.infos[0], /downstream run owns the result/);
});
test("invalid or unpublished versions cannot dispatch downstream", async () => {
  for (const options of [
    { version: "1.2.3-preview" },
    { version: "01.2.3" },
    { release: { draft: true } },
    { release: { prerelease: true } },
    { release: { published_at: null } },
    { release: { tag_name: "v9.9.9" } },
  ]) {
    const result = await run(options);
    assert.deepEqual(result.calls, []);
    assert.deepEqual(result.errors, ["linear_sync_dispatch_failed"]);
  }
});
test("an uncertain dispatch acknowledgement is not automatically retried or claimed complete", async () => {
  const result = await run({ lostAck: true });
  assert.equal(result.calls.length, 1);
  assert.deepEqual(result.errors, ["linear_sync_dispatch_failed"]);
  assert.deepEqual(result.infos, []);
});
