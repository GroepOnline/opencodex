import { isDeepStrictEqual } from "node:util";

export interface ReleasePrCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ReleasePrOptions {
  version: string;
  releaseSha: string;
  run: (command: string[], input?: string) => Promise<ReleasePrCommandResult>;
  readCiRunWatermark: (sha: string) => Promise<number>;
  waitForCi: (sha: string, createdAfterRunId?: number) => Promise<unknown>;
  sleep?: (ms: number) => Promise<unknown>;
}

interface ReleasePullRequest {
  number: number;
  state: string;
  draft: boolean;
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  base: { sha: string; ref: string; repo: { full_name: string } | null };
  merged?: boolean;
  merge_commit_sha?: string | null;
}

interface ReleasePrCiRun {
  id: number;
  event: string;
  head_sha: string;
  head_branch: string;
  head_repository?: { full_name?: string } | null;
  status: string;
  conclusion: string | null;
}

interface ReleaseMergeAsyncResult {
  status?: unknown;
  details?: {
    message?: unknown;
    sha?: unknown;
    uuid?: unknown;
    merge_method?: unknown;
    merge_action?: unknown;
    expected_head_sha?: unknown;
    bypass_rules?: unknown;
  };
}

const SHA = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const REPOSITORY = "GroepOnline/opencodex";
const MERGE_ADMISSION_ATTEMPTS = 6;
const MERGE_ADMISSION_DELAY_MS = 10_000;
const PR_CI_ATTEMPTS = 60;
const PR_CI_DELAY_MS = 15_000;

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const firstStderrLine = (stderr: string): string =>
  stderr
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0)
    ?.slice(0, 240) ?? "";

class ReleasePrApiError extends Error {
  readonly detail: string;
  readonly status: number | null;

  constructor(message: string, detail: string) {
    super(message);
    this.detail = detail;
    const statusMatch = /\bHTTP\s+(\d{3})\b/i.exec(detail);
    this.status = statusMatch ? Number(statusMatch[1]) : null;
  }
}

class ReleasePrCommandError extends Error {
  readonly detail: string;

  constructor(message: string, detail: string) {
    super(message);
    this.detail = detail;
  }
}

const TRANSIENT_PROVIDER_DETAIL_PATTERN =
  /(?:timed out|timeout|connection|network|dns|tls|reset|eof|temporar|unavailable)/i;

const isTransientProviderError = (error: unknown): boolean => {
  if (error instanceof ReleasePrApiError) {
    if (error.status === null) {
      return TRANSIENT_PROVIDER_DETAIL_PATTERN.test(error.detail);
    }
    if (error.status === 429 || error.status >= 500) return true;
    return error.status === 403 && /rate limit/i.test(error.detail);
  }
  return (
    error instanceof ReleasePrCommandError &&
    TRANSIENT_PROVIDER_DETAIL_PATTERN.test(error.detail)
  );
};

const isRetryableMergeAdmissionError = (error: unknown): boolean => {
  if (!(error instanceof ReleasePrApiError)) return false;
  return (
    isTransientProviderError(error) ||
    error.status === 405 ||
    error.status === 409
  );
};

const providerErrorSummary = (error: unknown): string => {
  if (
    error instanceof ReleasePrApiError ||
    error instanceof ReleasePrCommandError
  ) {
    return error.detail || error.message;
  }
  return error instanceof Error ? error.message : String(error);
};

/**
 * Land a mechanical version commit through normal protected-branch admission.
 * The caller has already completed preflight and, for the trusted train,
 * token-free preparation and pre-push validation. This function never changes
 * permissions, switches identities, force-pushes, or approves a review.
 */
export async function landReleasePullRequest({
  version,
  releaseSha,
  run,
  readCiRunWatermark,
  waitForCi,
  sleep = Bun.sleep,
}: ReleasePrOptions): Promise<string> {
  if (!SHA.test(releaseSha)) throw new Error("Invalid release commit SHA");
  if (
    !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-preview\.(0|[1-9][0-9]*))?$/.test(
      version,
    )
  ) {
    throw new Error("Invalid release pull-request version");
  }

  const command = async (args: string[], input?: string): Promise<string> => {
    const result = await run(args, input);
    if (result.exitCode !== 0) {
      throw new ReleasePrCommandError(
        "Release pull-request command failed: " + args.slice(0, 3).join(" "),
        firstStderrLine(result.stderr),
      );
    }
    return result.stdout.trim();
  };
  const api = async <T>(
    path: string,
    method = "GET",
    payload?: Record<string, unknown>,
  ): Promise<T> => {
    const args = ["gh", "api", "--method", method, path];
    if (payload) args.push("--input", "-");
    const result = await run(
      args,
      payload ? JSON.stringify(payload) : undefined,
    );
    if (result.exitCode !== 0) {
      const failureDetail = firstStderrLine(result.stderr);
      const detailSuffix = failureDetail ? ": " + failureDetail : "";
      if (method === "POST" && path.endsWith("/pulls")) {
        throw new ReleasePrApiError(
          "GitHub rejected release pull-request creation" +
            detailSuffix +
            ". Enterprise, organization, and repository policy must allow the release identity to create pull requests, and the publish job needs pull-requests: write. The isolated version branch is retained for a safe retry. No main push, merge, tag, or publish was attempted; no alternate token or identity will be used.",
          failureDetail,
        );
      }
      throw new ReleasePrApiError(
        "GitHub rejected release pull-request " +
          method +
          detailSuffix +
          "; no permission bypass or alternate identity will be used.",
        failureDetail,
      );
    }
    return JSON.parse(result.stdout) as T;
  };
  const apiList = async <T>(path: string): Promise<T[]> => {
    const items: T[] = [];
    const separator = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= 1000; page += 1) {
      const pageItems = await api<T[]>(
        path + separator + "page=" + String(page),
      );
      if (!Array.isArray(pageItems)) {
        throw new Error(
          "GitHub pull-request inventory response is not a list; refusing automatic selection",
        );
      }
      items.push(...pageItems);
      if (pageItems.length < 100) return items;
    }
    throw new Error(
      "GitHub pull-request inventory exceeds the bounded pagination scan; refusing automatic selection",
    );
  };
  const remoteHead = async (
    branch: string,
    optional = false,
  ): Promise<string> => {
    const text = await command([
      "git",
      "ls-remote",
      "origin",
      "refs/heads/" + branch,
    ]);
    if (!text && optional) return "";
    const [sha, ref] = text.split(/\s+/);
    if (!sha || !SHA.test(sha) || ref !== "refs/heads/" + branch) {
      throw new Error("Could not resolve the exact remote release branch");
    }
    return sha;
  };
  const parentOf = async (sha: string): Promise<string> => {
    const parents = (
      await command(["git", "rev-list", "--parents", "-n", "1", sha])
    ).split(/\s+/);
    if (
      parents.length !== 2 ||
      parents[0] !== sha ||
      !SHA.test(parents[1] ?? "")
    ) {
      throw new Error("Release bump must have exactly one verified parent");
    }
    return parents[1]!;
  };
  const treeOf = (sha: string) =>
    command(["git", "rev-parse", sha + "^{tree}"]);
  const packageAt = async (sha: string): Promise<Record<string, unknown>> =>
    JSON.parse(await command(["git", "show", sha + ":package.json"])) as Record<
      string,
      unknown
    >;

  const repository = await command([
    "gh",
    "repo",
    "view",
    "--json",
    "nameWithOwner",
    "--jq",
    ".nameWithOwner",
  ]);
  if (repository.toLowerCase() !== REPOSITORY.toLowerCase()) {
    throw new Error("Release pull requests must target " + REPOSITORY);
  }
  const baseSha = await remoteHead("main");
  if ((await parentOf(releaseSha)) !== baseSha) {
    throw new Error(
      "Main moved or the release includes unmerged commits; land source changes before preparing a new version",
    );
  }
  const files = await command([
    "git",
    "diff",
    "--name-only",
    baseSha,
    releaseSha,
  ]);
  const summary = await command([
    "git",
    "diff",
    "--summary",
    baseSha,
    releaseSha,
  ]);
  const before = await packageAt(baseSha);
  const after = await packageAt(releaseSha);
  if (
    files !== "package.json" ||
    summary !== "" ||
    after.version !== version ||
    before.version === version ||
    !isDeepStrictEqual({ ...before, version }, after)
  ) {
    throw new Error(
      "Release pull request must change only the package.json version",
    );
  }
  const expectedTree = await treeOf(releaseSha);
  if (!SHA.test(expectedTree)) throw new Error("Invalid release tree SHA");
  // Failed attempts leave same-version refs behind. Binding the ref to the
  // verified base lets identical retries be reused without ever overwriting
  // a stale branch created from an older main.
  const baseBoundBranch = "release/v" + version + "-" + baseSha.slice(0, 12);
  const legacyBranch = "release/v" + version;
  const releaseBranchPattern = new RegExp(
    "^release/v" + escapeRegExp(version) + "(?:-[0-9a-f]{12})?$",
  );
  const pullsPath = "repos/" + REPOSITORY + "/pulls";
  const openListed = await apiList<ReleasePullRequest>(
    pullsPath + "?state=open&base=main&per_page=100",
  );
  const sameVersionOpenRefs = [
    ...new Set(
      openListed
        .filter(
          (value) =>
            value.state === "open" &&
            value.head?.repo?.full_name?.toLowerCase() ===
              REPOSITORY.toLowerCase() &&
            value.base?.ref === "main" &&
            value.base?.repo?.full_name?.toLowerCase() ===
              REPOSITORY.toLowerCase() &&
            releaseBranchPattern.test(value.head?.ref ?? ""),
        )
        .map((value) => value.head.ref),
    ),
  ];
  if (sameVersionOpenRefs.length > 1) {
    throw new Error(
      "Ambiguous open release pull requests for version " +
        version +
        "; refusing a duplicate release lane",
    );
  }
  const openReleaseRef = sameVersionOpenRefs[0];
  if (
    openReleaseRef &&
    openReleaseRef !== legacyBranch &&
    openReleaseRef !== baseBoundBranch
  ) {
    throw new Error(
      "Existing open release pull request for version " +
        version +
        "; refusing a duplicate release lane",
    );
  }
  const branch = openReleaseRef ?? baseBoundBranch;
  let candidateSha = await remoteHead(branch, true);
  if (openReleaseRef && !candidateSha) {
    throw new Error(
      "Existing open release pull-request branch is missing; it will not be recreated",
    );
  }

  if (candidateSha) {
    await command([
      "git",
      "fetch",
      "--no-tags",
      "origin",
      "refs/heads/" + branch,
    ]);
    if (
      (await parentOf(candidateSha)) !== baseSha ||
      (await treeOf(candidateSha)) !== expectedTree ||
      (await packageAt(candidateSha)).version !== version
    ) {
      throw new Error(
        "Existing release branch has different parent, tree, or version; it will not be overwritten",
      );
    }
  } else {
    await command([
      "git",
      "push",
      "origin",
      releaseSha + ":refs/heads/" + branch,
    ]);
    candidateSha = releaseSha;
  }
  if ((await remoteHead(branch)) !== candidateSha) {
    throw new Error("Release branch moved before pull-request creation");
  }

  const listed = await apiList<ReleasePullRequest>(
    pullsPath +
      "?state=all&head=" +
      encodeURIComponent(REPOSITORY.split("/")[0] + ":" + branch) +
      "&base=main&per_page=100",
  );
  const matchingOpenPulls = Array.isArray(listed)
    ? listed.filter((candidate) => candidate.state === "open")
    : listed;
  if (!Array.isArray(matchingOpenPulls) || matchingOpenPulls.length > 1) {
    throw new Error(
      "Ambiguous existing release pull requests; refusing automatic selection",
    );
  }
  let pr = matchingOpenPulls[0];
  if (!pr) {
    pr = await api<ReleasePullRequest>(pullsPath, "POST", {
      title: "release: v" + version,
      head: branch,
      base: "main",
      draft: false,
      body: [
        "## Summary",
        "",
        "Prepare version " +
          version +
          " as a mechanical package.json-only change on the verified main base " +
          baseSha +
          ". Source, permissions, dependencies, and release behavior are unchanged.",
        "",
        "## Verification",
        "",
        "The release preflight and package-version-only validation completed before this request. Approve workflows to run in this pull request if GitHub requires it. Ordinary PR CI and full cross-platform verification are separate; normal protected-branch rules must permit the merge. The actual merged SHA receives full CI and service lifecycle verification before publication.",
        "",
        "## Security",
        "",
        "No direct main push, force update, administrative merge, review approval, token fallback, or permission change is performed. Changed branch heads and differing trees stop publication.",
      ].join("\n"),
    });
  }
  const validatePr = (value: ReleasePullRequest): void => {
    if (
      !Number.isSafeInteger(value.number) ||
      value.number <= 0 ||
      value.state !== "open" ||
      value.draft !== false ||
      value.head?.sha !== candidateSha ||
      value.head?.ref !== branch ||
      value.head?.repo?.full_name?.toLowerCase() !== REPOSITORY.toLowerCase() ||
      value.base?.ref !== "main" ||
      value.base?.sha !== baseSha ||
      value.base?.repo?.full_name?.toLowerCase() !== REPOSITORY.toLowerCase()
    ) {
      throw new Error(
        "Release pull-request identity, head, base, or state changed",
      );
    }
  };
  validatePr(pr);

  const prUrl = "https://github.com/" + REPOSITORY + "/pull/" + pr.number;
  const readNativePrCi = async (): Promise<ReleasePrCiRun | undefined> => {
    const response = await api<{ workflow_runs: ReleasePrCiRun[] }>(
      "repos/" +
        REPOSITORY +
        "/actions/workflows/ci.yml/runs" +
        "?event=pull_request&head_sha=" +
        candidateSha +
        "&branch=" +
        encodeURIComponent(branch) +
        "&per_page=20",
    );
    if (!Array.isArray(response.workflow_runs)) {
      throw new Error("GitHub did not return the PR CI inventory at " + prUrl);
    }
    const latest = response.workflow_runs
      .filter(
        (run) =>
          Number.isSafeInteger(run?.id) &&
          run.event === "pull_request" &&
          run.head_sha === candidateSha &&
          run.head_branch === branch &&
          run.head_repository?.full_name?.toLowerCase() ===
            REPOSITORY.toLowerCase(),
      )
      .sort((left, right) => right.id - left.id)[0];
    if (latest?.conclusion === "action_required") {
      throw new Error(
        "GitHub requires Approve workflows to run on " +
          prUrl +
          " before protected release admission; keep this PR open and resume it after PR CI passes.",
      );
    }
    if (latest?.status === "completed" && latest.conclusion !== "success") {
      throw new Error(
        "Required pull_request CI " +
          String(latest.id) +
          " did not pass on " +
          prUrl +
          "; fix the same PR before resuming the release.",
      );
    }
    return latest;
  };

  // GITHUB_TOKEN-created PR workflows may be held for human approval. A
  // workflow_dispatch run is supplemental platform evidence, not PR admission.
  await readNativePrCi();
  const ciRunWatermark = await readCiRunWatermark(candidateSha);
  await command(["gh", "workflow", "run", "ci.yml", "--ref", branch]);
  await waitForCi(candidateSha, ciRunWatermark);
  for (let attempt = 1; ; attempt += 1) {
    if ((await readNativePrCi())?.status === "completed") break;
    if (attempt === PR_CI_ATTEMPTS) {
      throw new Error(
        "No successful required pull_request CI on " +
          prUrl +
          "; keep the same PR open and resume after PR CI passes.",
      );
    }
    await sleep(PR_CI_DELAY_MS);
  }
  pr = await api<ReleasePullRequest>(pullsPath + "/" + pr.number);
  validatePr(pr);
  if (
    (await remoteHead(branch)) !== candidateSha ||
    (await remoteHead("main")) !== baseSha
  ) {
    throw new Error(
      "Release head or main base moved while waiting for branch CI",
    );
  }

  const mergePayload = {
    sha: candidateSha,
    merge_method: "merge",
    merge_action: "direct_merge",
    bypass_rules: false,
    commit_title: "release: v" + version + " (#" + pr.number + ")",
    commit_message: [
      "Mechanical version bump admitted through a normal protected pull request and exact-head CI.",
      "",
      "Agent: OpenCodex release helper",
      "Linear: NONE",
      "Run-Id: release-" + version + "-" + candidateSha,
    ].join("\n"),
  };
  const validateExactAdmissionState = async (): Promise<string | null> => {
    const recoveredSha = await exactMergedAdmissionSha();
    if (recoveredSha) return recoveredSha;
    if (
      (await remoteHead(branch)) !== candidateSha ||
      (await remoteHead("main")) !== baseSha
    ) {
      throw new Error(
        "Release head or main base moved while waiting for protected merge admission",
      );
    }
    return null;
  };
  const mergedAsyncSha = (result: ReleaseMergeAsyncResult): string | null => {
    if (result.status !== "merged") return null;
    const sha = result.details?.sha;
    if (typeof sha !== "string" || !SHA.test(sha)) {
      throw new Error(
        "Asynchronous protected merge admission returned a malformed merged result",
      );
    }
    return sha;
  };
  const pendingAsyncUuid = (
    result: ReleaseMergeAsyncResult,
    expectedUuid?: string,
  ): string => {
    if (result.status !== "pending") {
      const message =
        typeof result.details?.message === "string"
          ? result.details.message.slice(0, 240)
          : "missing provider diagnostics";
      throw new Error(
        "Asynchronous protected merge admission failed before completion: " +
          message,
      );
    }
    const details = result.details;
    if (
      typeof details?.uuid !== "string" ||
      !UUID.test(details.uuid) ||
      (expectedUuid !== undefined && details.uuid !== expectedUuid) ||
      details.merge_method !== "merge" ||
      details.merge_action !== "direct_merge" ||
      details.expected_head_sha !== candidateSha ||
      details.bypass_rules !== false
    ) {
      throw new Error(
        "Asynchronous protected merge admission returned a mismatched pending result",
      );
    }
    return details.uuid;
  };
  // GitHub recommends the asynchronous merge endpoint because repository-rule
  // evaluation happens after admission instead of inside the PUT request.
  // The exact UUID, head, method, action, and no-bypass state are therefore
  // validated on every poll before accepting the terminal merge SHA.
  let activeAsyncUuid = "";
  const mergeOnce = async (): Promise<string> => {
    if (!activeAsyncUuid) {
      const started = await api<ReleaseMergeAsyncResult>(
        pullsPath + "/" + pr.number + "/merge-async",
        "PUT",
        mergePayload,
      );
      const immediateSha = mergedAsyncSha(started);
      if (immediateSha) return immediateSha;
      activeAsyncUuid = pendingAsyncUuid(started);
    }
    for (let poll = 1; poll <= MERGE_ADMISSION_ATTEMPTS; poll += 1) {
      const recoveredSha = await validateExactAdmissionState();
      if (recoveredSha) return recoveredSha;
      const current = await api<ReleaseMergeAsyncResult>(
        pullsPath + "/" + pr.number + "/merge-async/" + activeAsyncUuid,
      );
      const merged = mergedAsyncSha(current);
      if (merged) return merged;
      if (current.status === "enqueued") {
        throw new Error(
          "Release pull request entered a merge queue; direct protected merge admission is required",
        );
      }
      if (current.status === "failed") {
        const message =
          typeof current.details?.message === "string"
            ? current.details.message.slice(0, 240)
            : "missing provider diagnostics";
        throw new Error(
          "Asynchronous protected merge admission failed: " + message,
        );
      }
      pendingAsyncUuid(current, activeAsyncUuid);
      if (poll < MERGE_ADMISSION_ATTEMPTS) {
        console.log(
          "→ asynchronous protected merge admission is pending for exact release head " +
            candidateSha.slice(0, 7) +
            " (poll " +
            String(poll) +
            "/" +
            String(MERGE_ADMISSION_ATTEMPTS) +
            ")",
        );
        await sleep(MERGE_ADMISSION_DELAY_MS);
      }
    }
    throw new Error(
      "Asynchronous protected merge admission did not complete within the bounded wait",
    );
  };
  const exactMergedAdmissionSha = async (): Promise<string | null> => {
    const current = await api<ReleasePullRequest>(pullsPath + "/" + pr.number);
    if (current.state === "open") {
      validatePr(current);
      return null;
    }
    if (current.state === "closed" && current.merged !== true) {
      throw new Error(
        "Release pull request was closed without merging before protected merge admission completed",
      );
    }
    if (
      current.state === "closed" &&
      current.merged === true &&
      typeof current.merge_commit_sha === "string" &&
      SHA.test(current.merge_commit_sha) &&
      current.head?.sha === candidateSha &&
      current.head?.ref === branch &&
      current.head?.repo?.full_name?.toLowerCase() ===
        REPOSITORY.toLowerCase() &&
      current.base?.sha === baseSha &&
      current.base?.ref === "main" &&
      current.base?.repo?.full_name?.toLowerCase() === REPOSITORY.toLowerCase()
    ) {
      return current.merge_commit_sha;
    }
    throw new Error(
      "Release pull-request identity, head, base, or state changed before protected merge admission completed",
    );
  };
  let mergedSha = "";
  let lastMergeError: unknown;
  let needsExactStateValidation = false;
  for (let attempt = 1; attempt <= MERGE_ADMISSION_ATTEMPTS; attempt += 1) {
    if (needsExactStateValidation) {
      try {
        const recoveredSha = await validateExactAdmissionState();
        if (recoveredSha) {
          mergedSha = recoveredSha;
          break;
        }
        needsExactStateValidation = false;
      } catch (stateError) {
        if (!isTransientProviderError(stateError)) {
          lastMergeError = stateError;
          break;
        }
        if (attempt === MERGE_ADMISSION_ATTEMPTS) {
          lastMergeError = new Error(
            "Exact release-state recheck remained unavailable after the final protected merge-admission attempt: " +
              providerErrorSummary(stateError) +
              "; original merge admission error: " +
              providerErrorSummary(lastMergeError),
          );
          break;
        }
        console.log(
          "→ exact release-state recheck is temporarily unavailable (attempt " +
            String(attempt) +
            "/" +
            String(MERGE_ADMISSION_ATTEMPTS) +
            "); no retry is issued before the exact state can be reread",
        );
        await sleep(MERGE_ADMISSION_DELAY_MS);
        continue;
      }
    }
    try {
      mergedSha = await mergeOnce();
      break;
    } catch (error) {
      lastMergeError = error;
      try {
        const recoveredSha = await exactMergedAdmissionSha();
        if (recoveredSha) {
          mergedSha = recoveredSha;
          break;
        }
      } catch (stateError) {
        if (!isTransientProviderError(stateError)) {
          lastMergeError = stateError;
          break;
        }
        // A transient admission-state read must not replace the real merge
        // error; the bounded retry below preserves that original cause.
      }
      if (!isRetryableMergeAdmissionError(error)) break;
      if (attempt === MERGE_ADMISSION_ATTEMPTS) break;
      console.log(
        "→ protected merge admission did not complete for exact release head " +
          candidateSha.slice(0, 7) +
          " (attempt " +
          String(attempt) +
          "/" +
          String(MERGE_ADMISSION_ATTEMPTS) +
          "); revalidating exact state before retry",
      );
      await sleep(MERGE_ADMISSION_DELAY_MS);
      needsExactStateValidation = true;
    }
  }
  if (!mergedSha) {
    throw lastMergeError instanceof Error
      ? lastMergeError
      : new Error(
          "Release pull request was not merged; publication is blocked",
        );
  }
  await command(["git", "fetch", "--no-tags", "origin", mergedSha]);
  const parents = (
    await command(["git", "rev-list", "--parents", "-n", "1", mergedSha])
  ).split(/\s+/);
  if (
    parents.length !== 3 ||
    parents[0] !== mergedSha ||
    parents[1] !== baseSha ||
    parents[2] !== candidateSha ||
    (await treeOf(mergedSha)) !== expectedTree ||
    (await packageAt(mergedSha)).version !== version ||
    (await remoteHead("main")) !== mergedSha
  ) {
    throw new Error(
      "Merged release ancestry, tree, version, or live main does not match the verified candidate",
    );
  }
  if (
    (await command(["git", "status", "--porcelain"])) !== "" ||
    (await command(["git", "symbolic-ref", "--quiet", "HEAD"])) !==
      "refs/heads/main" ||
    (await command(["git", "rev-parse", "HEAD"])) !== releaseSha
  ) {
    throw new Error(
      "Local release checkout changed while waiting for its pull request",
    );
  }
  // The tree is identical, so only move the owned local ref atomically. Avoid
  // checkout/merge hooks; the train's fresh publish workspace has no installed
  // hooks and never installs dependencies while its write token is available.
  await command([
    "git",
    "update-ref",
    "refs/heads/main",
    mergedSha,
    releaseSha,
  ]);
  return mergedSha;
}
