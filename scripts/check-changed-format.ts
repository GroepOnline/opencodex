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
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function buildBaseCandidates(
  explicitBase: string | undefined,
): string[] {
  const candidates: string[] = [];
  const trimmed = explicitBase?.trim() ?? "";
  if (trimmed && !ZERO_SHA.test(trimmed)) {
    candidates.push(trimmed);
  }
  candidates.push("origin/main", "main");
  return candidates;
}

export function filterExistingFiles(
  repoRoot: string,
  files: string[],
): string[] {
  const existing: string[] = [];
  for (const relPath of files) {
    try {
      if (statSync(resolve(repoRoot, relPath)).isFile()) {
        existing.push(relPath);
      }
    } catch {
      // Skip deleted or inaccessible paths.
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

function resolveBaseRef(
  repoRoot: string,
  explicitBase: string | undefined,
): string | null {
  for (const candidate of buildBaseCandidates(explicitBase)) {
    const probe = spawnSync(
      "git",
      ["rev-parse", "--verify", `${candidate}^{commit}`],
      {
        cwd: repoRoot,
        stdio: "ignore",
      },
    );
    if (probe.status === 0) {
      return candidate;
    }
  }
  return null;
}

function getChangedFiles(repoRoot: string, baseRef: string): string[] {
  const diff = spawnSync(
    "git",
    ["diff", "--name-only", "--diff-filter=ACMR", `${baseRef}...HEAD`],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
  if (diff.error) {
    console.error(
      `format-check: failed to run git diff: ${diff.error.message}`,
    );
    process.exit(1);
  }
  if (diff.status !== 0) {
    const detail = (diff.stderr ?? "").trim();
    console.error(
      `format-check: git diff failed for ${baseRef}...HEAD${detail ? `: ${detail}` : ""}`,
    );
    process.exit(diff.status ?? 1);
  }
  return parseFileList(diff.stdout ?? "");
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dirname, "..");

  let changedFiles: string[];
  if (process.env.OCX_FORMAT_FILES !== undefined) {
    changedFiles = parseFileList(process.env.OCX_FORMAT_FILES);
  } else {
    const baseRef = resolveBaseRef(repoRoot, process.env.OCX_FORMAT_BASE);
    if (!baseRef) {
      console.log(
        "format-check: no base ref available for changed-file format diff; skipping",
      );
      process.exit(0);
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
      ["x", "prettier", "--ignore-unknown", "--check", ...batch],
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
}
