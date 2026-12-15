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
const REPO = "GroepOnline/opencodex";

interface Call {
  args: string[];
  input?: Record<string, unknown>;
}
interface FixtureOptions {
  existingBranch?: string;
  existingPr?: boolean;
  denyCreate?: boolean;
  denialStatus?: number;
  missingPrRepo?: boolean;
  denyMerge?: boolean;
  mergeFalse?: boolean;
  ciFails?: boolean;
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
}

function fixture(options: FixtureOptions = {}) {
  const calls: Call[] = [];
  const ciShas: string[] = [];
  const state = {
    main: BASE,
    topic: options.existingBranch ?? "",
    local: LOCAL,
    mergedHead: "",
    pr: null as Record<string, unknown> | null,
    denyCreate: options.denyCreate ?? false,
    afterCi: false,
  };
  const ok = (stdout = ""): ReleasePrCommandResult => ({
    exitCode: 0,
    stdout,
    stderr: "",
  });
  const reject = (): ReleasePrCommandResult => ({
    exitCode: 1,
    stdout: "",
    stderr:
      "HTTP " + (options.denialStatus ?? 403) + ": provider policy denied",
  });
  const makePr = () => ({
    number: 42,
    state: options.closedPr ? "closed" : "open",
    draft: options.missingDraft ? undefined : (options.draftPr ?? false),
    head: {
      sha: state.topic,
      ref: BRANCH,
      repo: options.missingPrRepo
        ? null
        : { full_name: options.foreignPr ? "other/opencodex" : REPO },
    },
    base: { sha: BASE, ref: "main", repo: { full_name: REPO } },
  });
  if (options.existingPr) state.pr = makePr();

  const run = async (
    args: string[],
    input?: string,
  ): Promise<ReleasePrCommandResult> => {
    const payload = input
      ? (JSON.parse(input) as Record<string, unknown>)
      : undefined;
    calls.push({ args, ...(payload ? { input: payload } : {}) });
    if (args[0] === "gh" && args[1] === "repo") return ok(REPO);
    if (args[0] === "git") {
      switch (args[1]) {
        case "ls-remote": {
          const ref = args[3]!;
          const sha = ref === "refs/heads/main" ? state.main : state.topic;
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
      if (method === "GET" && path.includes("?state=all")) {
        return ok(JSON.stringify(state.pr ? [state.pr] : []));
      }
      if (method === "POST" && path.endsWith("/pulls")) {
        if (state.denyCreate) return reject();
        state.pr = makePr();
        return ok(JSON.stringify(state.pr));
      }
      if (method === "GET" && path.endsWith("/42")) {
        const pr = structuredClone(state.pr) as ReturnType<typeof makePr>;
        if (options.changedPrHead) pr.head.sha = OTHER;
        if (options.changedPrBase) pr.base.sha = OTHER;
        return ok(JSON.stringify(pr));
      }
      if (method === "PUT" && path.endsWith("/42/merge")) {
        if (options.denyMerge) return reject();
        if (options.mergeFalse) return ok(JSON.stringify({ merged: false }));
        if (options.invalidMergedFlag)
          return ok(JSON.stringify({ merged: "true", sha: MERGED }));
        expect(payload?.sha).toBe(state.topic);
        expect(payload?.merge_method).toBe("merge");
        state.mergedHead = state.topic;
        state.main = options.changedMainAfterMerge ? OTHER : MERGED;
        return ok(JSON.stringify({ merged: true, sha: MERGED }));
      }
    }
    throw new Error("Unexpected fixture command: " + args.join(" "));
  };
  const waitForCi = async (sha: string) => {
    ciShas.push(sha);
    state.afterCi = true;
    if (options.ciFails) throw new Error("Exact branch CI failed");
    if (options.changedMain) state.main = OTHER;
  };
  const land = (releaseSha = state.local) =>
    landReleasePullRequest({ version: VERSION, releaseSha, run, waitForCi });
  return { calls, ciShas, state, land };
}

const pushes = (calls: Call[]) =>
  calls.filter((c) => c.args[0] === "git" && c.args[1] === "push");
const writes = (calls: Call[], method: string) =>
  calls.filter(
    (c) => c.args[0] === "gh" && c.args[1] === "api" && c.args[3] === method,
  );

describe("protected release bump PR", () => {
  test("lands only a mechanical topicref through exact-head CI and normal protected merge", async () => {
    const f = fixture();
    expect(await f.land()).toBe(MERGED);
    expect(pushes(f.calls).map((c) => c.args)).toEqual([
      ["git", "push", "origin", LOCAL + ":refs/heads/" + BRANCH],
    ]);
    expect(f.ciShas).toEqual([LOCAL]);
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

  test("an existing matching branch and PR are reused without duplicate writes", async () => {
    const f = fixture({ existingBranch: EXISTING, existingPr: true });
    expect(await f.land()).toBe(MERGED);
    expect(pushes(f.calls)).toEqual([]);
    expect(writes(f.calls, "POST")).toEqual([]);
    expect(f.ciShas).toEqual([EXISTING]);
    expect(writes(f.calls, "PUT")[0]?.input?.sha).toBe(EXISTING);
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
