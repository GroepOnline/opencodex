import { describe, expect, test } from "bun:test";
import {
  landReleasePullRequest,
  type ReleasePrCommandResult,
} from "../scripts/release-pr";

const BASE = "1".repeat(40);
const LOCAL = "2".repeat(40);
const EXISTING = "3".repeat(40);
const MERGED = "4".repeat(40);
const RETRY = "5".repeat(40);
const OTHER = "9".repeat(40);
const TREE = "a".repeat(40);
const VERSION = "1.0.1";
const BRANCH = "release/v" + VERSION + "-" + BASE.slice(0, 12);
const LEGACY_BRANCH = "release/v" + VERSION;
const REPO = "GroepOnline/opencodex";

interface Call {
  args: string[];
  input?: Record<string, unknown>;
}
interface FixtureOptions {
  existingBranch?: string;
  existingPr?: boolean;
  legacyBranch?: string;
  openReleasePrRefs?: string[];
  prRef?: string;
  denyCreate?: boolean;
  denialStatus?: number;
  missingPrRepo?: boolean;
  denyMerge?: boolean;
  mergeFalse?: boolean;
  mergeDenials?: number;
  mergeDenialStderr?: string;
  moveMainAfterMergeDenial?: boolean;
  mergeCommitsBeforeDenial?: boolean;
  closePrAfterMergeDenial?: boolean;
  completeMergeDuringSleep?: boolean;
  prReadTransportFailures?: number;
  lsRemoteTransportFailuresAfterMergeDenial?: number;
  asyncPendingPolls?: number;
  asyncReadTransportFailures?: number;
  asyncFailureMessage?: string;
  asyncPendingBypass?: boolean | "missing" | "nonboolean";
  asyncPendingInvalidUuid?: boolean;
  ciFails?: boolean;
  nativeCi?: (
    | "success"
    | "action_required"
    | "failure"
    | "in_progress"
    | "wrong-head"
    | "dispatch-only"
  )[];
  changedPrHead?: boolean;
  changedPrBase?: boolean;
  changedMain?: boolean;
  changedMainAfterMerge?: boolean;
  foreignPr?: boolean;
  closedPr?: boolean;
  draftPr?: boolean;
  mismatchedParent?: boolean;
  mismatchedTree?: boolean;
  mismatchedVersion?: boolean;
  badMergedTree?: boolean;
  badMergedVersion?: boolean;
  badMergedParents?: boolean;
  localDirty?: boolean;
  switchedLocalBranch?: boolean;
  missingDraft?: boolean;
  invalidMergedFlag?: boolean;
  extraFile?: boolean;
  stateAllClosedBefore?: number;
}

function fixture(options: FixtureOptions = {}) {
  const calls: Call[] = [];
  const ciShas: string[] = [];
  const ciAfterRunIds: (number | undefined)[] = [];
  const ciEvents: string[] = [];
  let nativeReadCount = 0;
  const state = {
    main: BASE,
    topic: options.existingBranch ?? options.legacyBranch ?? "",
    branches: {
      [BRANCH]: options.existingBranch ?? "",
      [LEGACY_BRANCH]: options.legacyBranch ?? "",
    } as Record<string, string>,
    local: LOCAL,
    mergedHead: "",
    pr: null as Record<string, unknown> | null,
    denyCreate: options.denyCreate ?? false,
    mergeDenials: options.mergeDenials ?? 0,
    mergeDenied: false,
    prReadTransportFailures: options.prReadTransportFailures ?? 0,
    lsRemoteTransportFailures:
      options.lsRemoteTransportFailuresAfterMergeDenial ?? 0,
    asyncPendingPolls: options.asyncPendingPolls ?? 0,
    asyncReadTransportFailures: options.asyncReadTransportFailures ?? 0,
    asyncAdmissionPending: false,
    afterCi: false,
  };
  const ok = (stdout = ""): ReleasePrCommandResult => ({
    exitCode: 0,
    stdout,
    stderr: "",
  });
  const reject = (stderr?: string): ReleasePrCommandResult => ({
    exitCode: 1,
    stdout: "",
    stderr:
      stderr ??
      "HTTP " + (options.denialStatus ?? 403) + ": provider policy denied",
  });
  const transportReject = (): ReleasePrCommandResult => ({
    exitCode: 1,
    stdout: "",
    stderr: "connection reset while reading the provider response",
  });
  const asyncUuid = "550e8400-e29b-41d4-a716-446655440000";
  const asyncPendingResult = () => ({
    status: "pending",
    details: {
      message: "Merge request is pending.",
      uuid: options.asyncPendingInvalidUuid ? "../" + asyncUuid : asyncUuid,
      merge_method: "merge",
      merge_action: "direct_merge",
      expected_head_sha: state.topic,
      ...(options.asyncPendingBypass === "missing"
        ? {}
        : {
            bypass_rules:
              options.asyncPendingBypass === "nonboolean"
                ? "false"
                : (options.asyncPendingBypass ?? false),
          }),
    },
  });
  const asyncMergedResult = () => ({
    status: "merged",
    details: { message: "Pull request was merged.", sha: MERGED },
  });
  const markAsyncMerged = () => {
    state.asyncAdmissionPending = false;
    state.mergedHead = state.topic;
    state.main = options.changedMainAfterMerge ? OTHER : MERGED;
  };
  const makePr = () => ({
    number: 42,
    state: options.closedPr ? "closed" : "open",
    draft: options.missingDraft ? undefined : (options.draftPr ?? false),
    head: {
      sha: state.topic,
      ref: options.prRef ?? BRANCH,
      repo: options.missingPrRepo
        ? null
        : { full_name: options.foreignPr ? "other/opencodex" : REPO },
    },
    base: { sha: BASE, ref: "main", repo: { full_name: REPO } },
    merged: false,
    merge_commit_sha: null as string | null,
  });
  if (options.existingPr) state.pr = makePr();

  const run = async (
    args: string[],
    input?: string,
  ): Promise<ReleasePrCommandResult> => {
    if (
      args[0] === "gh" &&
      args[1] === "workflow" &&
      args[2] === "run" &&
      args.includes("ci.yml")
    ) {
      ciEvents.push("dispatch");
    }
    const payload = input
      ? (JSON.parse(input) as Record<string, unknown>)
      : undefined;
    calls.push({ args, ...(payload ? { input: payload } : {}) });
    if (args[0] === "gh" && args[1] === "repo") return ok(REPO);
    if (args[0] === "git") {
      switch (args[1]) {
        case "ls-remote": {
          if (state.mergeDenied && state.lsRemoteTransportFailures > 0) {
            state.lsRemoteTransportFailures -= 1;
            return transportReject();
          }
          const ref = args[3]!;
          const sha =
            ref === "refs/heads/main"
              ? state.main
              : ref.startsWith("refs/heads/")
                ? (state.branches[ref.slice("refs/heads/".length)] ?? "")
                : "";
          return ok(sha ? sha + "\t" + ref : "");
        }
        case "rev-list": {
          const sha = args.at(-1)!;
          if (sha === MERGED) {
            return ok(
              [
                MERGED,
                BASE,
                options.badMergedParents ? OTHER : state.mergedHead,
              ].join(" "),
            );
          }
          return ok(
            sha +
              " " +
              (options.mismatchedParent && sha === state.topic ? OTHER : BASE),
          );
        }
        case "rev-parse": {
          if (args[2] === "HEAD") return ok(state.local);
          const sha = args[2]!.split("^")[0]!;
          return ok(
            (options.badMergedTree && sha === MERGED) ||
              (options.mismatchedTree && sha === state.topic)
              ? OTHER
              : TREE,
          );
        }
        case "diff":
          return ok(
            args[2] === "--summary"
              ? ""
              : options.extraFile
                ? "package.json\nsrc/changed.ts"
                : "package.json",
          );
        case "show": {
          const sha = args[2]!.split(":")[0]!;
          const version =
            sha === BASE
              ? "1.0.0"
              : (options.badMergedVersion && sha === MERGED) ||
                  (options.mismatchedVersion && sha === state.topic)
                ? "8.0.0"
                : VERSION;
          return ok(
            JSON.stringify({
              name: "@groeponline/opencodex",
              version,
              scripts: { test: "bun test" },
            }),
          );
        }
        case "fetch":
          return ok();
        case "push": {
          const [sha, ref] = args[3]!.split(":");
          expect(ref).toBe("refs/heads/" + BRANCH);
          expect(args).not.toContain("--force");
          state.topic = sha!;
          state.branches[BRANCH] = sha!;
          return ok();
        }
        case "symbolic-ref":
          return ok(
            options.switchedLocalBranch
              ? "refs/heads/other"
              : "refs/heads/main",
          );
        case "status":
          return ok(options.localDirty ? " M package.json" : "");
        case "update-ref":
          expect(args).toEqual([
            "git",
            "update-ref",
            "refs/heads/main",
            MERGED,
            state.local,
          ]);
          state.local = MERGED;
          return ok();
      }
    }
    if (args[0] === "gh" && args[1] === "workflow") return ok();
    if (args[0] === "gh" && args[1] === "api") {
      const method = args[3];
      const path = args[4]!;
      const pageOf = () => {
        const query = path.split("?")[1] ?? "";
        return Number(new URLSearchParams(query).get("page") ?? "1");
      };
      const pageItems = <T>(items: T[]) => {
        const page = pageOf();
        return ok(JSON.stringify(items.slice((page - 1) * 100, page * 100)));
      };
      if (
        method === "GET" &&
        path.includes("/actions/workflows/ci.yml/runs?")
      ) {
        const q = new URLSearchParams(path.split("?")[1]);
        expect(q.get("event")).toBe("pull_request");
        expect(q.get("head_sha")).toBe(state.topic);
        expect(q.get("branch")).toBe(
          (state.pr?.head && (state.pr.head as { ref: string }).ref) as
            string | null,
        );
        const configured = options.nativeCi ?? ["success"];
        const value =
          configured[Math.min(nativeReadCount++, configured.length - 1)];
        return ok(
          JSON.stringify({
            workflow_runs: [
              {
                id: 501,
                event:
                  value === "dispatch-only"
                    ? "workflow_dispatch"
                    : "pull_request",
                head_sha: value === "wrong-head" ? OTHER : state.topic,
                head_branch: q.get("branch"),
                head_repository: { full_name: REPO },
                status: value === "in_progress" ? "in_progress" : "completed",
                conclusion:
                  value === "in_progress"
                    ? null
                    : value === "wrong-head" || value === "dispatch-only"
                      ? "success"
                      : value,
              },
            ],
          }),
        );
      }
      if (method === "GET" && path.includes("?state=open")) {
        return pageItems(
          (options.openReleasePrRefs ?? []).map((ref, index) => ({
            number: 100 + index,
            state: "open",
            draft: false,
            head: { sha: OTHER, ref, repo: { full_name: REPO } },
            base: { sha: BASE, ref: "main", repo: { full_name: REPO } },
          })),
        );
      }
      if (method === "GET" && path.includes("?state=all")) {
        const closedBefore = Array.from(
          { length: options.stateAllClosedBefore ?? 0 },
          (_, index) => ({
            number: 500 + index,
            state: "closed",
            draft: false,
            head: {
              sha: OTHER,
              ref: options.prRef ?? BRANCH,
              repo: { full_name: REPO },
            },
            base: { sha: BASE, ref: "main", repo: { full_name: REPO } },
          }),
        );
        return pageItems([...closedBefore, ...(state.pr ? [state.pr] : [])]);
      }
      if (method === "POST" && path.endsWith("/pulls")) {
        if (state.denyCreate) return reject();
        state.pr = makePr();
        return ok(JSON.stringify(state.pr));
      }
      if (method === "GET" && path.endsWith("/42")) {
        if (state.mergeDenied && state.prReadTransportFailures > 0) {
          state.prReadTransportFailures -= 1;
          return transportReject();
        }
        const pr = structuredClone(state.pr) as ReturnType<typeof makePr>;
        if (state.mergedHead) {
          pr.state = "closed";
          pr.merged = true;
          pr.merge_commit_sha = MERGED;
        }
        if (options.changedPrHead) pr.head.sha = OTHER;
        if (options.changedPrBase) pr.base.sha = OTHER;
        return ok(JSON.stringify(pr));
      }
      if (method === "GET" && path.includes("/42/merge-async/")) {
        expect(path.endsWith("/" + asyncUuid)).toBe(true);
        if (state.asyncReadTransportFailures > 0) {
          state.asyncReadTransportFailures -= 1;
          return transportReject();
        }
        if (state.asyncPendingPolls > 0) {
          state.asyncPendingPolls -= 1;
          return ok(JSON.stringify(asyncPendingResult()));
        }
        if (options.asyncFailureMessage) {
          return ok(
            JSON.stringify({
              status: "failed",
              details: { message: options.asyncFailureMessage },
            }),
          );
        }
        markAsyncMerged();
        return ok(JSON.stringify(asyncMergedResult()));
      }
      if (method === "PUT" && path.endsWith("/42/merge-async")) {
        if (options.denyMerge) return reject();
        if (state.mergeDenials > 0) {
          state.mergeDenials -= 1;
          state.mergeDenied = true;
          if (options.mergeCommitsBeforeDenial) {
            state.mergedHead = state.topic;
            state.main = MERGED;
          }
          if (options.moveMainAfterMergeDenial) state.main = OTHER;
          if (options.closePrAfterMergeDenial && state.pr) {
            state.pr.state = "closed";
            state.pr.merged = false;
            state.pr.merge_commit_sha = null;
          }
          return reject(options.mergeDenialStderr);
        }
        if (options.mergeFalse) return ok(JSON.stringify({ merged: false }));
        if (options.invalidMergedFlag)
          return ok(JSON.stringify({ merged: "true", sha: MERGED }));
        expect(payload?.sha).toBe(state.topic);
        expect(payload?.merge_method).toBe("merge");
        expect(payload?.merge_action).toBe("direct_merge");
        expect(payload?.bypass_rules).toBe(false);
        if (
          state.asyncPendingPolls > 0 ||
          state.asyncReadTransportFailures > 0 ||
          options.asyncFailureMessage ||
          options.asyncPendingBypass ||
          options.asyncPendingInvalidUuid
        ) {
          state.asyncAdmissionPending = true;
          return ok(JSON.stringify(asyncPendingResult()));
        }
        markAsyncMerged();
        return ok(JSON.stringify(asyncMergedResult()));
      }
    }
    throw new Error("Unexpected fixture command: " + args.join(" "));
  };
  const waitForCi = async (sha: string, createdAfterRunId?: number) => {
    ciShas.push(sha);
    ciAfterRunIds.push(createdAfterRunId);
    state.afterCi = true;
    if (options.ciFails) throw new Error("Exact branch CI failed");
    if (options.changedMain) state.main = OTHER;
  };
  const land = (releaseSha = state.local) =>
    landReleasePullRequest({
      version: VERSION,
      releaseSha,
      run,
      readCiRunWatermark: async () => {
        ciEvents.push("watermark");
        return 41;
      },
      waitForCi,
      sleep: async () => {
        if (
          (state.mergeDenied || state.asyncAdmissionPending) &&
          options.completeMergeDuringSleep
        ) {
          state.asyncAdmissionPending = false;
          state.mergedHead = state.topic;
          state.main = MERGED;
        }
      },
    });
  return { calls, ciShas, ciAfterRunIds, ciEvents, state, land };
}

const pushes = (calls: Call[]) =>
  calls.filter((c) => c.args[0] === "git" && c.args[1] === "push");
const writes = (calls: Call[], method: string) =>
  calls.filter(
    (c) => c.args[0] === "gh" && c.args[1] === "api" && c.args[3] === method,
  );
const mergeAsyncReads = (calls: Call[]) =>
  calls.filter(
    (c) =>
      c.args[0] === "gh" &&
      c.args[1] === "api" &&
      c.args[3] === "GET" &&
      c.args[4]?.includes("/merge-async/"),
  );

describe("protected release bump PR", () => {
  test("lands only a mechanical topicref through exact-head CI and normal protected merge", async () => {
    const f = fixture();
    expect(await f.land()).toBe(MERGED);
    expect(pushes(f.calls).map((c) => c.args)).toEqual([
      ["git", "push", "origin", LOCAL + ":refs/heads/" + BRANCH],
    ]);
    expect(f.ciShas).toEqual([LOCAL]);
    expect(f.ciAfterRunIds).toEqual([41]);
    const create = writes(f.calls, "POST")[0]!;
    expect(create.input).toMatchObject({
      base: "main",
      head: BRANCH,
      draft: false,
    });
    expect(String(create.input?.body)).toMatch(/## Summary\n\n.{40,}/);
    expect(String(create.input?.body)).toMatch(/## Verification\n\n.{40,}/);
    expect(writes(f.calls, "PUT")[0]?.input).toMatchObject({
      sha: LOCAL,
      merge_method: "merge",
    });
    expect(f.state.local).toBe(MERGED);
    expect(
      f.calls.some(
        (c) => c.args.includes("--admin") || c.args.includes("--force"),
      ),
    ).toBe(false);
    expect(
      f.calls.some((c) => c.args.join(" ").includes("actions/permissions")),
    ).toBe(false);
    expect(
      f.calls.some(
        (c) =>
          ["checkout", "switch", "merge", "reset"].includes(c.args[1] ?? "") &&
          c.args[0] === "git",
      ),
    ).toBe(false);
  });

  test("leaves the same release PR open when GitHub holds native PR CI for approval", async () => {
    const f = fixture({
      existingBranch: EXISTING,
      existingPr: true,
      nativeCi: ["action_required"],
    });
    await expect(f.land()).rejects.toThrow("Approve workflows to run");
    expect(f.ciEvents).toEqual([]);
    expect(writes(f.calls, "PUT")).toEqual([]);
    expect(writes(f.calls, "POST")).toEqual([]);
    expect(pushes(f.calls)).toEqual([]);
    expect(f.state.pr?.state).toBe("open");
  });

  test("does not mistake green supplemental CI or CI for another head for native admission", async () => {
    for (const nativeCi of [["dispatch-only"], ["wrong-head"]] as const) {
      const f = fixture({ nativeCi: [...nativeCi] });
      await expect(f.land()).rejects.toThrow(
        "No successful required pull_request CI",
      );
      expect(f.ciEvents).toEqual(["watermark", "dispatch"]);
      expect(writes(f.calls, "PUT")).toEqual([]);
    }
  });

  test("waits for native PR CI separately after supplemental CI", async () => {
    const f = fixture({ nativeCi: ["in_progress", "in_progress", "success"] });
    expect(await f.land()).toBe(MERGED);
    expect(
      f.calls.filter((c) =>
        c.args[4]?.includes("/actions/workflows/ci.yml/runs?"),
      ),
    ).toHaveLength(3);
  });

  test("refuses merge if native PR CI fails while supplemental verification runs", async () => {
    const f = fixture({ nativeCi: ["in_progress", "failure"] });
    await expect(f.land()).rejects.toThrow("did not pass");
    expect(f.ciEvents).toEqual(["watermark", "dispatch"]);
    expect(writes(f.calls, "PUT")).toEqual([]);
  });

  test("passes the pre-dispatch provider run-id watermark to exact CI validation", async () => {
    const f = fixture();
    expect(await f.land()).toBe(MERGED);
    expect(f.ciAfterRunIds).toEqual([41]);
    expect(f.ciEvents).toEqual(["watermark", "dispatch"]);
  });

  test("retries protected merge admission once without changing the exact release identity", async () => {
    const f = fixture({
      mergeDenials: 1,
      mergeDenialStderr: "HTTP 405: protected branch admission is not ready",
    });
    expect(await f.land()).toBe(MERGED);
    expect(writes(f.calls, "PUT")).toHaveLength(2);
    expect(writes(f.calls, "PUT")[1]?.input).toMatchObject({
      sha: LOCAL,
      merge_method: "merge",
    });
    expect(f.state.local).toBe(MERGED);
    expect(
      f.calls.some(
        (c) => c.args.includes("--admin") || c.args.includes("--force"),
      ),
    ).toBe(false);
  });

  test("polls asynchronous protected merge admission without bypassing repository rules", async () => {
    const f = fixture({ asyncPendingPolls: 1 });
    expect(await f.land()).toBe(MERGED);
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(writes(f.calls, "PUT")[0]?.input).toMatchObject({
      sha: LOCAL,
      merge_method: "merge",
      merge_action: "direct_merge",
      bypass_rules: false,
    });
    expect(mergeAsyncReads(f.calls)).toHaveLength(2);
    expect(f.state.local).toBe(MERGED);
    expect(
      f.calls.some(
        (c) => c.args.includes("--admin") || c.args.includes("--force"),
      ),
    ).toBe(false);
  });

  test("resumes the same asynchronous merge request after a transient status read failure", async () => {
    const f = fixture({ asyncReadTransportFailures: 1 });
    expect(await f.land()).toBe(MERGED);
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(mergeAsyncReads(f.calls)).toHaveLength(2);
    expect(f.state.local).toBe(MERGED);
  });

  test("recovers an asynchronous merge that becomes visible during polling backoff", async () => {
    const f = fixture({
      asyncPendingPolls: 1,
      completeMergeDuringSleep: true,
    });
    expect(await f.land()).toBe(MERGED);
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(mergeAsyncReads(f.calls)).toHaveLength(1);
    expect(f.state.local).toBe(MERGED);
  });

  test("does not retry a terminal asynchronous protected-merge failure", async () => {
    const f = fixture({
      asyncFailureMessage: "Required status check merge-gate is not satisfied",
    });
    await expect(f.land()).rejects.toThrow(
      /Asynchronous protected merge admission failed: Required status check merge-gate is not satisfied/,
    );
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(mergeAsyncReads(f.calls)).toHaveLength(1);
    expect(f.state.local).toBe(LOCAL);
  });

  test("rejects asynchronous merge state that requests repository-rule bypass", async () => {
    const f = fixture({ asyncPendingBypass: true });
    await expect(f.land()).rejects.toThrow(/mismatched pending result/);
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(mergeAsyncReads(f.calls)).toHaveLength(0);
    expect(f.state.local).toBe(LOCAL);
  });

  test("rejects asynchronous merge state when repository-rule bypass is missing", async () => {
    const f = fixture({ asyncPendingBypass: "missing" });
    await expect(f.land()).rejects.toThrow(/mismatched pending result/);
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(mergeAsyncReads(f.calls)).toHaveLength(0);
    expect(f.state.local).toBe(LOCAL);
  });

  test("rejects asynchronous merge state when repository-rule bypass is not boolean", async () => {
    const f = fixture({ asyncPendingBypass: "nonboolean" });
    await expect(f.land()).rejects.toThrow(/mismatched pending result/);
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(mergeAsyncReads(f.calls)).toHaveLength(0);
    expect(f.state.local).toBe(LOCAL);
  });

  test("rejects a malformed asynchronous merge UUID before using it in a provider path", async () => {
    const f = fixture({ asyncPendingInvalidUuid: true });
    await expect(f.land()).rejects.toThrow(/mismatched pending result/);
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(mergeAsyncReads(f.calls)).toHaveLength(0);
    expect(f.state.local).toBe(LOCAL);
  });

  test("bounded asynchronous merge polling remains fail-closed", async () => {
    const f = fixture({ asyncPendingPolls: 6 });
    await expect(f.land()).rejects.toThrow(
      /did not complete within the bounded wait/,
    );
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(mergeAsyncReads(f.calls)).toHaveLength(6);
    expect(f.state.local).toBe(LOCAL);
  });

  test("recovers exact merge admission when the merge response is lost after committing", async () => {
    const f = fixture({
      mergeDenials: 1,
      mergeCommitsBeforeDenial: true,
      mergeDenialStderr: "connection dropped before the merge response",
    });
    expect(await f.land()).toBe(MERGED);
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(f.state.local).toBe(MERGED);
    expect(
      f.calls.some(
        (c) => c.args.includes("--admin") || c.args.includes("--force"),
      ),
    ).toBe(false);
  });

  test("stops the merge retry when main moves during protected admission", async () => {
    const f = fixture({
      mergeDenials: 1,
      mergeDenialStderr: "HTTP 405: protected branch admission is not ready",
      moveMainAfterMergeDenial: true,
    });
    await expect(f.land()).rejects.toThrow("main base moved");
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(f.state.local).toBe(LOCAL);
    expect(f.calls.some((c) => c.args[1] === "update-ref")).toBe(false);
  });

  test("retries through a transient exact-state read failure without losing the merge cause", async () => {
    const f = fixture({
      mergeDenials: 1,
      mergeDenialStderr: "HTTP 405: protected branch admission is not ready",
      prReadTransportFailures: 1,
    });
    expect(await f.land()).toBe(MERGED);
    expect(writes(f.calls, "PUT")).toHaveLength(2);
    expect(f.state.local).toBe(MERGED);
  });

  test("recovers an exact merge that becomes visible during backoff without retrying the PUT", async () => {
    const f = fixture({
      mergeDenials: 1,
      mergeDenialStderr: "connection dropped before the merge response",
      completeMergeDuringSleep: true,
    });
    expect(await f.land()).toBe(MERGED);
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(f.state.local).toBe(MERGED);
  });

  test("reports the final exact-state recheck failure with the original merge cause", async () => {
    const f = fixture({
      mergeDenials: 6,
      mergeDenialStderr: "HTTP 405: protected branch admission is not ready",
      prReadTransportFailures: 10,
    });
    await expect(f.land()).rejects.toThrow(
      /Exact release-state recheck remained unavailable.*connection reset.*HTTP 405: protected branch admission is not ready/s,
    );
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(f.state.local).toBe(LOCAL);
  });

  test("does not retry a merge admission failure without an HTTP or transport transient signal", async () => {
    const f = fixture({
      mergeDenials: 1,
      mergeDenialStderr: "authentication credentials are missing",
    });
    await expect(f.land()).rejects.toThrow(
      /authentication credentials are missing/,
    );
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(f.state.local).toBe(LOCAL);
  });

  test("does not issue a merge retry until a transient exact-state validation reread succeeds", async () => {
    const f = fixture({
      mergeDenials: 1,
      mergeDenialStderr: "HTTP 405: protected branch admission is not ready",
      lsRemoteTransportFailuresAfterMergeDenial: 1,
    });
    expect(await f.land()).toBe(MERGED);
    expect(writes(f.calls, "PUT")).toHaveLength(2);
    expect(f.state.local).toBe(MERGED);
  });

  test("does not retry a permanent merge-admission policy denial", async () => {
    const f = fixture({ mergeDenials: 1 });
    await expect(f.land()).rejects.toThrow(/HTTP 403: provider policy denied/);
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(f.state.local).toBe(LOCAL);
  });

  test("reports a closed unmerged release pull request explicitly", async () => {
    const f = fixture({
      mergeDenials: 1,
      mergeDenialStderr: "HTTP 405: protected branch admission is not ready",
      closePrAfterMergeDenial: true,
    });
    await expect(f.land()).rejects.toThrow("closed without merging");
    expect(writes(f.calls, "PUT")).toHaveLength(1);
    expect(f.state.local).toBe(LOCAL);
  });

  test.each([403, 409])(
    "PR-create policy denial %s preserves only the isolated bump branch",
    async (denialStatus) => {
      const f = fixture({ denyCreate: true, denialStatus });
      await expect(f.land()).rejects.toThrow(
        "GitHub rejected release pull-request creation",
      );
      expect(f.state.topic).toBe(LOCAL);
      expect(f.state.main).toBe(BASE);
      expect(f.state.local).toBe(LOCAL);
      expect(f.ciShas).toEqual([]);
      expect(writes(f.calls, "PUT")).toHaveLength(0);
      expect(f.calls.some((c) => c.args[1] === "workflow")).toBe(false);
    },
  );

  test("retry after policy restoration reuses an identical bump tree despite different commit timestamps", async () => {
    const f = fixture({ denyCreate: true });
    await expect(f.land()).rejects.toThrow("pull-request creation");
    f.state.denyCreate = false;
    f.state.local = RETRY;
    const beforeRetry = f.calls.length;
    expect(await f.land()).toBe(MERGED);
    expect(pushes(f.calls.slice(beforeRetry))).toEqual([]);
    expect(f.ciShas).toEqual([LOCAL]);
    expect(writes(f.calls, "PUT")[0]?.input?.sha).toBe(LOCAL);
    expect(f.calls.at(-1)?.args).toEqual([
      "git",
      "update-ref",
      "refs/heads/main",
      MERGED,
      RETRY,
    ]);
  });

  test("an open stale legacy release PR for the same version blocks a base-suffixed duplicate", async () => {
    const f = fixture({
      legacyBranch: EXISTING,
      mismatchedParent: true,
      openReleasePrRefs: [LEGACY_BRANCH],
    });
    await expect(f.land()).rejects.toThrow("Existing release branch");
    expect(pushes(f.calls)).toEqual([]);
    expect(writes(f.calls, "POST")).toEqual([]);
    expect(writes(f.calls, "PUT")).toEqual([]);
  });

  test("an open same-version release PR on a different base lane blocks a duplicate", async () => {
    const f = fixture({ openReleasePrRefs: ["release/v1.0.1-222222222222"] });
    await expect(f.land()).rejects.toThrow(
      "Existing open release pull request",
    );
    expect(pushes(f.calls)).toEqual([]);
    expect(writes(f.calls, "POST")).toEqual([]);
    expect(writes(f.calls, "PUT")).toEqual([]);
  });

  test("multiple open same-version release lanes are ambiguous and stop before mutation", async () => {
    const f = fixture({
      openReleasePrRefs: [LEGACY_BRANCH, "release/v1.0.1-222222222222"],
    });
    await expect(f.land()).rejects.toThrow(
      "Ambiguous open release pull requests",
    );
    expect(pushes(f.calls)).toEqual([]);
    expect(writes(f.calls, "POST")).toEqual([]);
    expect(writes(f.calls, "PUT")).toEqual([]);
  });

  test("the already open exact base-bound PR is reused without creating a duplicate", async () => {
    const f = fixture({
      existingBranch: EXISTING,
      existingPr: true,
      openReleasePrRefs: [BRANCH],
    });
    expect(await f.land()).toBe(MERGED);
    expect(pushes(f.calls)).toEqual([]);
    expect(writes(f.calls, "POST")).toEqual([]);
    expect(writes(f.calls, "PUT")[0]?.input?.sha).toBe(EXISTING);
  });

  test("exactly one hundred unrelated open PRs do not block this release", async () => {
    const f = fixture({
      openReleasePrRefs: Array.from(
        { length: 100 },
        (_, index) => "feature/unrelated-" + index,
      ),
    });
    expect(await f.land()).toBe(MERGED);
    expect(pushes(f.calls).map((c) => c.args)).toEqual([
      ["git", "push", "origin", LOCAL + ":refs/heads/" + BRANCH],
    ]);
  });

  test("an exact legacy release PR on the second open-inventory page is reused", async () => {
    const f = fixture({
      legacyBranch: EXISTING,
      existingPr: true,
      prRef: LEGACY_BRANCH,
      openReleasePrRefs: [
        ...Array.from(
          { length: 100 },
          (_, index) => "feature/unrelated-" + index,
        ),
        LEGACY_BRANCH,
      ],
    });
    expect(await f.land()).toBe(MERGED);
    expect(pushes(f.calls)).toEqual([]);
    expect(writes(f.calls, "POST")).toEqual([]);
    expect(writes(f.calls, "PUT")[0]?.input?.sha).toBe(EXISTING);
    expect(
      f.calls.some(
        (c) =>
          c.args[0] === "gh" &&
          c.args[1] === "api" &&
          c.args[4]?.includes("state=open") &&
          c.args[4]?.includes("page=2"),
      ),
    ).toBe(true);
  });

  test("the exact release PR is reused after one hundred closed same-branch PRs", async () => {
    const f = fixture({
      existingBranch: EXISTING,
      existingPr: true,
      openReleasePrRefs: [BRANCH],
      stateAllClosedBefore: 100,
    });
    expect(await f.land()).toBe(MERGED);
    expect(writes(f.calls, "POST")).toEqual([]);
    expect(writes(f.calls, "PUT")[0]?.input?.sha).toBe(EXISTING);
  });

  test("an open release PR for another version does not block this version", async () => {
    const f = fixture({ openReleasePrRefs: ["release/v9.9.9"] });
    expect(await f.land()).toBe(MERGED);
    expect(pushes(f.calls).map((c) => c.args)).toEqual([
      ["git", "push", "origin", LOCAL + ":refs/heads/" + BRANCH],
    ]);
  });

  test("an existing matching branch and PR are reused without duplicate writes", async () => {
    const f = fixture({ existingBranch: EXISTING, existingPr: true });
    expect(await f.land()).toBe(MERGED);
    expect(pushes(f.calls)).toEqual([]);
    expect(writes(f.calls, "POST")).toEqual([]);
    expect(f.ciShas).toEqual([EXISTING]);
    expect(writes(f.calls, "PUT")[0]?.input?.sha).toBe(EXISTING);
  });

  test("an exact legacy release branch and PR are reused instead of opening a suffixed duplicate", async () => {
    const f = fixture({
      legacyBranch: EXISTING,
      existingPr: true,
      prRef: LEGACY_BRANCH,
      openReleasePrRefs: [LEGACY_BRANCH],
    });
    expect(await f.land()).toBe(MERGED);
    expect(pushes(f.calls)).toEqual([]);
    expect(writes(f.calls, "POST")).toEqual([]);
    expect(f.ciShas).toEqual([EXISTING]);
    expect(writes(f.calls, "PUT")[0]?.input?.sha).toBe(EXISTING);
  });

  test("a stale mismatched legacy branch is never overwritten but does not deadlock a new base lane", async () => {
    const f = fixture({ legacyBranch: EXISTING, mismatchedParent: true });
    expect(await f.land()).toBe(MERGED);
    expect(pushes(f.calls).map((c) => c.args)).toEqual([
      ["git", "push", "origin", LOCAL + ":refs/heads/" + BRANCH],
    ]);
    expect(f.state.branches[LEGACY_BRANCH]).toBe(EXISTING);
  });

  for (const fault of [
    "mismatchedParent",
    "mismatchedTree",
    "mismatchedVersion",
  ] as const) {
    test("does not overwrite an existing branch with " + fault, async () => {
      const f = fixture({ existingBranch: EXISTING, [fault]: true });
      await expect(f.land()).rejects.toThrow("Existing release branch");
      expect(pushes(f.calls)).toEqual([]);
      expect(writes(f.calls, "POST")).toEqual([]);
      expect(writes(f.calls, "PUT")).toEqual([]);
    });
  }

  for (const fault of [
    "changedPrHead",
    "changedPrBase",
    "changedMain",
    "foreignPr",
    "missingPrRepo",
    "closedPr",
    "draftPr",
    "missingDraft",
    "ciFails",
  ] as const) {
    test("refuses merge after " + fault, async () => {
      const f = fixture({ [fault]: true });
      await expect(f.land()).rejects.toThrow();
      expect(writes(f.calls, "PUT")).toEqual([]);
      expect(f.state.main === MERGED).toBe(false);
      expect(f.state.local).toBe(LOCAL);
    });
  }

  test("merge-admission failure preserves bounded provider diagnostics", async () => {
    const f = fixture({ denyMerge: true });
    await expect(f.land()).rejects.toThrow(/HTTP 403: provider policy denied/);
    expect(f.state.main).toBe(BASE);
    expect(f.state.local).toBe(LOCAL);
    expect(f.calls.some((c) => c.args[1] === "update-ref")).toBe(false);
  });

  for (const fault of [
    "denyMerge",
    "mergeFalse",
    "invalidMergedFlag",
  ] as const) {
    test("provider " + fault + " cannot become a release success", async () => {
      const f = fixture({ [fault]: true });
      await expect(f.land()).rejects.toThrow();
      expect(f.state.main).toBe(BASE);
      expect(f.state.local).toBe(LOCAL);
      expect(f.calls.some((c) => c.args[1] === "update-ref")).toBe(false);
    });
  }

  for (const fault of [
    "badMergedTree",
    "badMergedVersion",
    "badMergedParents",
    "changedMainAfterMerge",
    "localDirty",
    "switchedLocalBranch",
  ] as const) {
    test(
      "stops before publication and preserves local checkout on " + fault,
      async () => {
        const f = fixture({ [fault]: true });
        await expect(f.land()).rejects.toThrow();
        expect(f.state.local).toBe(LOCAL);
        expect(f.calls.some((c) => c.args[1] === "update-ref")).toBe(false);
      },
    );
  }

  test("unmerged source changes cannot hide inside a mechanical bump PR", async () => {
    const f = fixture({ extraFile: true });
    await expect(f.land()).rejects.toThrow("only the package.json version");
    expect(pushes(f.calls)).toEqual([]);
    expect(writes(f.calls, "POST")).toEqual([]);
  });
});
