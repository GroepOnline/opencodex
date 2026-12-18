import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const workflow = await readFile(
  new URL(
    "../../.github/workflows/linear-release-producer.yml",
    import.meta.url,
  ),
  "utf8",
);
const source = workflow
  .split("            // BEGIN LINEAR_RELEASE_PRODUCER\n")[1]
  ?.split("            // END LINEAR_RELEASE_PRODUCER")[0]
  ?.split("\n")
  .map((line) => line.slice(12))
  .join("\n");
assert.ok(source, "execute the actual pinned workflow implementation");
const execute = new (Object.getPrototypeOf(async function () {}).constructor)(
  "core",
  "github",
  "context",
  "process",
  "fetch",
  "setTimeout",
  "AbortSignal",
  "Buffer",
  "URL",
  "Date",
  source,
);
const SHA = "a".repeat(40);
const TAG_SHA = "b".repeat(40);
const VERSION = "v1.2.3";
const endpoint =
  "https://auth.chefgroep.online/v1/integrations/linear/releases/sync";
function responseBody(overrides = {}) {
  return {
    ok: true,
    replayed: false,
    release: {
      id: "11111111-1111-4111-8111-111111111111",
      name: VERSION,
      version: VERSION,
      commitSha: SHA,
      url: "https://linear.app/1groeponline/pipeline/synthetic/release/synthetic-release",
    },
    ...overrides,
  };
}
function json(body = responseBody(), status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
async function run(options = {}) {
  const output = {
    requests: [],
    audiences: [],
    masked: [],
    errors: [],
    infos: [],
    outputs: {},
    githubCalls: [],
    delays: [],
    timeouts: [],
  };
  const context = {
    repo: { owner: "GroepOnline", repo: "chefgroep-auth" },
    eventName: "workflow_dispatch",
    ref: "refs/tags/" + VERSION,
    sha: SHA,
    ...options.context,
  };
  const core = {
    async getIDToken(audience) {
      output.audiences.push(audience);
      return "synthetic-oidc-" + output.audiences.length;
    },
    setSecret: (value) => output.masked.push(value),
    setOutput: (key, value) => {
      output.outputs[key] = value;
    },
    info: (value) => output.infos.push(value),
    setFailed: (value) => output.errors.push(value),
    summary: {
      addHeading() {
        return this;
      },
      addTable() {
        return this;
      },
      async write() {},
    },
  };
  const github = {
    rest: {
      repos: {
        async getReleaseByTag(args) {
          output.githubCalls.push(["release", args]);
          if (options.githubError) throw new Error(options.githubError);
          return {
            data: {
              draft: false,
              prerelease: false,
              published_at: "2026-01-01T00:00:00Z",
              tag_name: VERSION,
              ...options.release,
            },
          };
        },
      },
      git: {
        async getRef(args) {
          output.githubCalls.push(["ref", args]);
          return {
            data: { object: options.target || { type: "commit", sha: SHA } },
          };
        },
        async getTag(args) {
          output.githubCalls.push(["tag", args]);
          return {
            data: { object: options.peeled || { type: "commit", sha: SHA } },
          };
        },
      },
    },
  };
  let index = 0;
  let now = 0;
  const send = async (url, init) => {
    output.requests.push({ url, ...init, payload: JSON.parse(init.body) });
    const attempt = index++;
    const delay = options.responseDelays?.[attempt] || 0;
    const timeout = output.timeouts.at(-1);
    if (delay > timeout) {
      now += timeout;
      throw new Error("synthetic timeout");
    }
    now += delay;
    const reply = options.responses?.[attempt] ?? json();
    if (reply instanceof Error) throw reply;
    return reply;
  };
  await execute(
    core,
    github,
    context,
    {
      env: { EXPECTED_RELEASE_SHA: SHA, ...options.env },
    },
    send,
    (fn, ms) => {
      output.delays.push(ms);
      now += ms;
      fn();
    },
    {
      timeout(ms) {
        output.timeouts.push(ms);
        return AbortSignal.timeout(ms);
      },
    },
    Buffer,
    URL,
    { now: () => now },
  );
  output.elapsed = now;
  return output;
}

test("published tag sync sends only exact release identity and a masked fresh OIDC token", async () => {
  const result = await run();
  assert.deepEqual(result.errors, []);
  assert.equal(result.requests.length, 1);
  assert.equal(result.requests[0].url, endpoint);
  assert.equal(result.requests[0].redirect, "error");
  assert.deepEqual(result.requests[0].payload, {
    version: VERSION,
    commitSha: SHA,
  });
  assert.equal(
    result.requests[0].headers.authorization,
    "Bearer synthetic-oidc-1",
  );
  assert.deepEqual(result.audiences, [endpoint]);
  assert.deepEqual(result.masked, ["synthetic-oidc-1"]);
  assert.equal(
    result.outputs["release-id"],
    "11111111-1111-4111-8111-111111111111",
  );
});
test("missing or mismatched expected release identity is rejected before network", async () => {
  for (const env of [
    { EXPECTED_RELEASE_SHA: "" },
    { EXPECTED_RELEASE_SHA: TAG_SHA },
    { EXPECTED_RELEASE_SHA: "short" },
  ]) {
    const result = await run({ env });
    assert.deepEqual(result.errors, ["release_identity_mismatch"]);
    assert.equal(
      result.githubCalls.length +
        result.requests.length +
        result.audiences.length,
      0,
    );
  }
});
test("annotated release tag is peeled to its commit before requesting OIDC", async () => {
  const result = await run({ target: { type: "tag", sha: TAG_SHA } });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(
    result.githubCalls.map((c) => c[0]),
    ["release", "ref", "tag"],
  );
  assert.equal(result.githubCalls[2][1].tag_sha, TAG_SHA);
});
test("development uses a separate fixed destination and audience", async () => {
  const result = await run({
    env: { CHEF_AUTH_RELEASE_ORIGIN: "https://auth-dev.chefgroep.online" },
  });
  assert.deepEqual(result.errors, []);
  assert.equal(
    result.audiences[0],
    "https://auth-dev.chefgroep.online/v1/integrations/linear/releases/sync",
  );
});
test("rejects branch dispatches, alternate events, malformed versions and foreign repos before network", async () => {
  for (const context of [
    { ref: "refs/heads/main" },
    { eventName: "pull_request" },
    { sha: "short" },
    { ref: "refs/tags/v01.2.3" },
    { ref: "refs/tags/v1.2.3-preview" },
    { repo: { owner: "foreign", repo: "chefgroep-auth" } },
  ]) {
    const result = await run({ context });
    assert.deepEqual(result.errors, ["release_context_invalid"]);
    assert.equal(
      result.githubCalls.length +
        result.requests.length +
        result.audiences.length,
      0,
    );
  }
});
test("arbitrary destinations and credential-bearing origins cannot receive identity", async () => {
  const credentialOrigin = new URL("https://auth.chefgroep.online");
  credentialOrigin.username = "fixture";
  for (const origin of [
    "http://auth.chefgroep.online",
    "https://foreign.invalid",
    "https://auth.chefgroep.online/",
    credentialOrigin.href.replace(/\/$/, ""),
  ]) {
    const result = await run({ env: { CHEF_AUTH_RELEASE_ORIGIN: origin } });
    assert.deepEqual(result.errors, ["release_context_invalid"]);
    assert.equal(result.audiences.length, 0);
  }
});
test("draft, prerelease and unpublished records cannot acquire a sync identity", async () => {
  for (const release of [
    { draft: true },
    { prerelease: true },
    { published_at: null },
  ]) {
    const result = await run({ release });
    assert.deepEqual(result.errors, ["release_unpublished"]);
    assert.equal(result.audiences.length, 0);
  }
});
test("a foreign release tag or commit is rejected before the side effect", async () => {
  for (const options of [
    { release: { tag_name: "v9.9.9" } },
    { target: { type: "commit", sha: TAG_SHA } },
    { target: { type: "tree", sha: SHA } },
  ]) {
    const result = await run(options);
    assert.deepEqual(result.errors, ["release_identity_mismatch"]);
    assert.equal(result.requests.length + result.audiences.length, 0);
  }
});
test("tag cycles and malformed tag hashes fail with bounded lookups", async () => {
  const cycle = { type: "tag", sha: TAG_SHA };
  const result = await run({ target: cycle, peeled: cycle });
  assert.deepEqual(result.errors, ["release_tag_depth_exceeded"]);
  assert.equal(result.githubCalls.filter((c) => c[0] === "tag").length, 5);
  assert.equal(result.audiences.length, 0);
  const malformed = await run({ target: { type: "tag", sha: "../untrusted" } });
  assert.deepEqual(malformed.errors, ["release_tag_invalid"]);
});
test("transient upstream failure retries identical payload with fresh masked OIDC", async () => {
  const result = await run({
    responses: [json({ error: "upstream_unavailable" }, 503), json()],
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.requests.length, 2);
  assert.deepEqual(
    result.requests.map((r) => r.payload),
    [
      { version: VERSION, commitSha: SHA },
      { version: VERSION, commitSha: SHA },
    ],
  );
  assert.deepEqual(result.masked, ["synthetic-oidc-1", "synthetic-oidc-2"]);
});
test("lost response can replay a completed release without creating a new identity", async () => {
  const result = await run({
    responses: [
      new Error("synthetic disconnect"),
      json(responseBody({ replayed: true })),
    ],
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.requests.length, 2);
  assert.match(result.infos[0], /reused/);
});
test("in-progress contention retries, while other conflicts stop", async () => {
  const pending = await run({
    responses: [json({ error: "linear_sync_in_progress" }, 409), json()],
  });
  assert.equal(pending.requests.length, 2);
  assert.deepEqual(pending.errors, []);
  const conflict = await run({
    responses: [json({ error: "release_identity_conflict" }, 409)],
  });
  assert.deepEqual(conflict.errors, ["release_sync_rejected"]);
  assert.equal(conflict.requests.length, 1);
});
test("credential denial is not retried or echoed into logs", async () => {
  const result = await run({
    responses: [json({ error: "synthetic-private-upstream-body" }, 403)],
  });
  assert.deepEqual(result.errors, ["release_sync_rejected"]);
  assert.equal(result.requests.length, 1);
  assert.ok(
    !JSON.stringify([
      ...result.infos,
      ...result.errors,
      result.outputs,
    ]).includes("synthetic-private"),
  );
});
test("transient failures are bounded at four attempts", async () => {
  const result = await run({
    responses: Array.from({ length: 4 }, () =>
      json({ error: "unavailable" }, 503),
    ),
  });
  assert.deepEqual(result.errors, ["release_sync_unavailable"]);
  assert.equal(result.requests.length, 4);
  assert.equal(result.masked.length, 4);
});
test("successful responses must confirm the exact requested version and commit", async () => {
  for (const change of [
    { version: "v9.9.9" },
    { commitSha: TAG_SHA },
    { id: "bad-id" },
  ]) {
    const body = responseBody();
    Object.assign(body.release, change);
    const result = await run({ responses: [json(body)] });
    assert.deepEqual(result.errors, ["release_response_invalid"]);
    assert.deepEqual(result.outputs, {});
  }
});
test("only a clean known-workspace Linear URL may be written to the receipt", async () => {
  const credentialUrl = new URL("https://linear.app/1groeponline/pipeline/x");
  credentialUrl.username = "synthetic";
  credentialUrl.password = "synthetic";
  for (const url of [
    "https://foreign.invalid/x",
    credentialUrl.href,
    "https://linear.app/foreign/pipeline/x",
    "https://linear.app/1groeponline/pipeline/x?secret=x",
  ]) {
    const body = responseBody();
    body.release.url = url;
    const result = await run({ responses: [json(body)] });
    assert.deepEqual(result.errors, ["release_response_invalid"]);
    assert.deepEqual(result.outputs, {});
  }
});
test("oversized and malformed response bodies are bounded and never echoed", async () => {
  const oversized = await run({ responses: [new Response("x".repeat(16385))] });
  assert.deepEqual(oversized.errors, ["release_response_too_large"]);
  const malformed = await run({
    responses: [new Response("synthetic-private-invalid-json")],
  });
  assert.deepEqual(malformed.errors, ["release_response_invalid"]);
});
test("GitHub API exceptions are sanitized before any sync identity is acquired", async () => {
  const result = await run({ githubError: "synthetic-private-token-in-error" });
  assert.deepEqual(result.errors, ["linear_release_sync_failed"]);
  assert.equal(result.audiences.length, 0);
});
test("workflow is checkout-free, secretless, bounded and uses immutable action identity", () => {
  assert.ok(workflow.includes("environment: linear-release"));
  assert.ok(workflow.includes("id-token: write"));
  assert.ok(workflow.includes("timeout-minutes: 4"));
  assert.ok(workflow.includes("labels: chefgroep-ci-oci"));
  assert.ok(!workflow.includes("actions/checkout"));
  assert.ok(!workflow.includes("secrets."));
  assert.ok(!workflow.includes("continue-on-error"));
  const actionRefs = [...workflow.matchAll(/uses: ([^\s]+)@([^\s]+)/g)];
  assert.equal(actionRefs.length, 1);
  assert.equal(actionRefs[0][2], "3a2844b7e9c422d3c10d287c895573f7108da1b3");
});

test("request timeout covers the bounded server operation and shrinks to the remaining budget", async () => {
  const result = await run({
    responses: [
      new Error("synthetic disconnect"),
      new Error("synthetic disconnect"),
      json(),
    ],
    responseDelays: [65000, 65000, 1000],
  });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.timeouts, [65000, 65000, 47000]);
  assert.deepEqual(result.delays, [1000, 2000]);
});
test("a lost request can wait through a stale 120-second lease before recovering", async () => {
  const busy = () => json({ error: "linear_sync_in_progress" }, 409);
  const result = await run({
    responses: [
      new Error("synthetic disconnect"),
      ...Array.from({ length: 8 }, busy),
      json(),
    ],
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.elapsed, 121000);
  assert.equal(result.requests.length, 10);
  assert.equal(result.timeouts.at(-1), 59000);
  assert.equal(result.audiences.length, 10);
});
test("a timed-out first attempt consumes its scripted reply and can recover", async () => {
  const result = await run({
    responses: [json({ error: "unused" }, 503), json()],
    responseDelays: [65001, 0],
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.requests.length, 2);
});
test("permanent contention cannot exceed the overall 180-second budget or 12 attempts", async () => {
  const result = await run({
    responses: Array.from({ length: 12 }, () =>
      json({ error: "linear_sync_in_progress" }, 409),
    ),
    responseDelays: Array(12).fill(10000),
  });
  assert.deepEqual(result.errors, ["release_sync_unavailable"]);
  assert.ok(result.elapsed <= 180000);
  assert.ok(result.requests.length <= 12);
  assert.deepEqual(result.outputs, {});
});

test("published notes carry deduplicated same-repo PRs and numeric-prefixed Linear team IDs", async () => {
  const body =
    "Fix 1GR-1750 and ABC-99. https://github.com/GroepOnline/chefgroep-auth/pull/42 " +
    "https://github.com/GroepOnline/chefgroep-auth/pull/42 " +
    "https://github.com/GroepOnline/other/pull/43 2026-12 1GR-1750";
  const result = await run({ release: { name: "Synthetic release", body } });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.requests[0].payload, {
    version: VERSION,
    commitSha: SHA,
    releaseNotes: { title: "Synthetic release", content: body },
    pullRequestNumbers: [42],
    issueIdentifiers: ["1GR-1750", "ABC-99"],
  });
});
test("notes exceeding the UTF-8 boundary fail before requesting a token without silent truncation", async () => {
  const result = await run({ release: { body: "é".repeat(6001) } });
  assert.deepEqual(result.errors, ["release_notes_too_large"]);
  assert.equal(result.requests.length + result.audiences.length, 0);
});
test("reference overflow fails before the side effect", async () => {
  const result = await run({
    release: {
      body: Array.from({ length: 101 }, (_, n) => "1GR-" + (n + 1)).join(" "),
    },
  });
  assert.deepEqual(result.errors, ["release_references_too_many"]);
  assert.equal(result.audiences.length, 0);
});

test("a lost HTTP 200 response stream retries with fresh OIDC and recovers the receipt", async () => {
  const broken = new ReadableStream({
    start(controller) {
      controller.error(new Error("synthetic lost response body"));
    },
  });
  const result = await run({
    responses: [
      new Response(broken, { status: 200 }),
      json(responseBody({ replayed: true })),
    ],
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.requests.length, 2);
  assert.deepEqual(result.masked, ["synthetic-oidc-1", "synthetic-oidc-2"]);
  assert.match(result.infos[0], /reused/);
});
