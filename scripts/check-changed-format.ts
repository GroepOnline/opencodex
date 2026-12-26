/**
 * Changed-file Prettier check shared by `.github/workflows/ci.yml` and
 * `scripts/verify-gate.sh`.
 *
 * Checks only files added/copied/modified/renamed relative to the resolved base
 * commit so untouched legacy files are not reformatted out of scope.
 *
 * Environment overrides:
 * - OCX_FORMAT_BASE: explicit base commit SHA or ref (used by CI for PR/push).
 * - OCX_FORMAT_FILES: newline-separated file list override (used by tests).
 */
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { resolve } from "node:path";

const ZERO_SHA = /^0+$/;
const PRETTIER_BATCH_SIZE = 100;

export function parseFileList(raw: string): string[] {
  return raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

export function parseNullSeparatedFileList(raw: string): string[] {
  return raw.split("\0").filter((entry) => entry.length > 0);
}

export function buildBaseCandidates(
  explicitBase: string | undefined,
): string[] {
  const trimmed = explicitBase?.trim() ?? "";
  if (trimmed && !ZERO_SHA.test(trimmed)) {
    return [trimmed];
  }
  return ["origin/main", "main"];
}

export function filterExistingFiles(
  repoRoot: string,
  files: string[],
  statFn: typeof statSync = statSync,
): string[] {
  const existing: string[] = [];
  for (const relPath of files) {
    try {
      if (statFn(resolve(repoRoot, relPath)).isFile()) {
        existing.push(relPath);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        continue;
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `format-check: failed to stat changed file ${relPath}: ${detail}`,
        { cause: err },
      );
    }
  }
  return existing;
}

export function chunkFiles(
  files: string[],
  size = PRETTIER_BATCH_SIZE,
): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < files.length; i += size) {
    chunks.push(files.slice(i, i + size));
  }
  return chunks;
}

export function resolveBaseRef(
  repoRoot: string,
  explicitBase: string | undefined,
  spawnFn: typeof spawnSync = spawnSync,
): string | null {
  for (const candidate of buildBaseCandidates(explicitBase)) {
    const probe = spawnFn(
      "git",
      ["rev-parse", "--verify", `${candidate}^{commit}`],
      {
        cwd: repoRoot,
        stdio: "ignore",
      },
    );
    if (probe.error) {
      throw new Error(
        `format-check: failed to run git rev-parse: ${probe.error.message}`,
      );
    }
    if (probe.status === 0) {
      return candidate;
    }
  }
  return null;
}

export function getChangedFiles(repoRoot: string, baseRef: string): string[] {
  const mergeBase = spawnSync("git", ["merge-base", baseRef, "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (mergeBase.error) {
    throw new Error(
      `format-check: failed to run git merge-base: ${mergeBase.error.message}`,
    );
  }
  if (mergeBase.status !== 0) {
    const detail = (mergeBase.stderr ?? "").trim();
    throw new Error(
      `format-check: git merge-base failed for ${baseRef} HEAD${detail ? `: ${detail}` : ""}`,
    );
  }
  const baseCommit = (mergeBase.stdout ?? "").trim();
  if (!baseCommit) {
    throw new Error(
      `format-check: git merge-base returned empty commit for ${baseRef} HEAD`,
    );
  }

  // Diff merge-base against the working tree (including staged and unstaged edits).
  const diff = spawnSync(
    "git",
    ["diff", "-z", "--name-only", "--diff-filter=ACMR", baseCommit],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
  if (diff.error) {
    throw new Error(
      `format-check: failed to run git diff: ${diff.error.message}`,
    );
  }
  if (diff.status !== 0) {
    const detail = (diff.stderr ?? "").trim();
    throw new Error(
      `format-check: git diff failed for ${baseCommit}${detail ? `: ${detail}` : ""}`,
    );
  }
  const untracked = spawnSync(
    "git",
    ["ls-files", "-z", "--others", "--exclude-standard"],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
  if (untracked.error) {
    throw new Error(
      `format-check: failed to run git ls-files: ${untracked.error.message}`,
    );
  }
  if (untracked.status !== 0) {
    const detail = (untracked.stderr ?? "").trim();
    throw new Error(
      `format-check: git ls-files failed${detail ? `: ${detail}` : ""}`,
    );
  }
  return [
    ...new Set([
      ...parseNullSeparatedFileList(diff.stdout ?? ""),
      ...parseNullSeparatedFileList(untracked.stdout ?? ""),
    ]),
  ];
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dirname, "..");

  try {
    let changedFiles: string[];
    if (process.env.OCX_FORMAT_FILES !== undefined) {
      changedFiles = parseFileList(process.env.OCX_FORMAT_FILES);
      if (changedFiles.length === 0) {
        console.error(
          "format-check: OCX_FORMAT_FILES was set but contained no file paths; failing closed.",
        );
        process.exit(1);
      }
    } else {
      const explicitBase = process.env.OCX_FORMAT_BASE;
      const baseRef = resolveBaseRef(repoRoot, explicitBase);
      if (!baseRef) {
        const candidates = buildBaseCandidates(explicitBase).join(", ");
        console.error(
          `format-check: could not resolve base ref (${candidates}); failing closed. Ensure base commit history is fetched or set OCX_FORMAT_BASE to a valid commit.`,
        );
        process.exit(1);
      }
      changedFiles = getChangedFiles(repoRoot, baseRef);
      if (changedFiles.length === 0) {
        console.log(
          `format-check: no changed files vs ${baseRef} for Prettier check`,
        );
        process.exit(0);
      }
    }

    const existingFiles = filterExistingFiles(repoRoot, changedFiles);
    if (existingFiles.length === 0) {
      console.log("format-check: no existing changed files for Prettier check");
      process.exit(0);
    }

    for (const batch of chunkFiles(existingFiles)) {
      const result = spawnSync(
        process.execPath,
        ["x", "prettier", "--ignore-unknown", "--check", "--", ...batch],
        {
          cwd: repoRoot,
          stdio: "inherit",
        },
      );
      if (result.error) {
        console.error(
          `format-check: failed to run prettier: ${result.error.message}`,
        );
        process.exit(1);
      }
      if (result.status !== 0) {
        console.error(
          "format-check: formatting check failed. Run 'bun x prettier --write' on changed files.",
        );
        process.exit(result.status ?? 1);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      message.startsWith("format-check:")
        ? message
        : `format-check: ${message}`,
    );
    process.exit(1);
  }
}
