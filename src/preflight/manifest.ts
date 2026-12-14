/**
 * Deterministic `.stitch/verified-manifest.json` schema, hashing, git diff
 * collection, and atomic serialization.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { normalizePosixPath } from "./config";

export const VERIFIED_MANIFEST_VERSION = 1 as const;
export const VERIFIED_MANIFEST_GENERATOR = "opencodex-preflight-mcp" as const;

export const GIT_SHA_RE = /^[0-9a-f]{40}$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export type ChangedFileStatus = "added" | "modified" | "deleted";

export interface ManifestFileEntry {
  path: string;
  status: ChangedFileStatus;
  sha256: string | null;
  sizeBytes: number;
}

export interface ManifestProofArtifact {
  ruleId: string;
  path: string;
  sha256: string;
  sizeBytes: number;
}

export interface ManifestCheckRecord {
  name: string;
  command: string;
  exitCode: 0;
  skipped: 0;
}

export interface VerifiedManifest {
  version: 1;
  generator: "opencodex-preflight-mcp";
  baseRef: string;
  baseSha: string;
  headSha: string;
  treeSha: string;
  changedFiles: ManifestFileEntry[];
  proofArtifacts: ManifestProofArtifact[];
  checks: ManifestCheckRecord[];
  skipped: 0;
  passed: true;
}

export interface GitDiffItem {
  path: string;
  status: ChangedFileStatus;
}

export function runGitCommand(repoRoot: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.error) {
    throw new Error(`git ${args.join(" ")} failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").trim();
    throw new Error(
      `git ${args.join(" ")} exited ${result.status}${stderr ? `: ${stderr}` : ""}`,
    );
  }
  return (result.stdout ?? "").trim();
}

export function resolveGitRepoRoot(startDir: string): string {
  const abs = resolve(startDir);
  const top = runGitCommand(abs, ["rev-parse", "--show-toplevel"]);
  return resolve(top);
}

export function resolveCommitSha(repoRoot: string, rev = "HEAD"): string {
  const sha = runGitCommand(repoRoot, [
    "rev-parse",
    "--verify",
    `${rev}^{commit}`,
  ]);
  if (!GIT_SHA_RE.test(sha)) {
    throw new Error(`Invalid commit SHA for ${rev}: ${sha}`);
  }
  return sha;
}

export function resolveTreeSha(repoRoot: string, rev = "HEAD"): string {
  const sha = runGitCommand(repoRoot, [
    "rev-parse",
    "--verify",
    `${rev}^{tree}`,
  ]);
  if (!GIT_SHA_RE.test(sha)) {
    throw new Error(`Invalid tree SHA for ${rev}: ${sha}`);
  }
  return sha;
}

export function resolveMergeBase(
  repoRoot: string,
  baseRef: string,
  headRef = "HEAD",
): string {
  const sha = runGitCommand(repoRoot, ["merge-base", baseRef, headRef]);
  if (!GIT_SHA_RE.test(sha)) {
    throw new Error(
      `Invalid merge-base SHA for ${baseRef}...${headRef}: ${sha}`,
    );
  }
  return sha;
}

export function isAncestorCommit(
  repoRoot: string,
  ancestorSha: string,
  descendantRef = "HEAD",
): boolean {
  const result = spawnSync(
    "git",
    ["merge-base", "--is-ancestor", ancestorSha, descendantRef],
    { cwd: repoRoot, encoding: "utf8" },
  );
  return result.status === 0;
}

export function hashFileSha256(absPath: string): {
  sha256: string;
  sizeBytes: number;
} {
  const bytes = readFileSync(absPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { sha256, sizeBytes: bytes.byteLength };
}

function parseNameStatusLine(line: string): GitDiffItem[] {
  const parts = line.split("\t");
  if (parts.length < 2) return [];
  const rawStatus = parts[0]!.trim();
  const code = rawStatus[0]!;

  if (code === "R" || code === "C") {
    const oldPath = parts[1] ? normalizePosixPath(parts[1]) : "";
    const newPath = parts[2] ? normalizePosixPath(parts[2]) : "";
    const items: GitDiffItem[] = [];
    if (code === "R" && oldPath)
      items.push({ path: oldPath, status: "deleted" });
    if (newPath) items.push({ path: newPath, status: "added" });
    return items;
  }

  const filePath = normalizePosixPath(parts[1]!);
  if (code === "D") return [{ path: filePath, status: "deleted" }];
  if (code === "A") return [{ path: filePath, status: "added" }];
  return [{ path: filePath, status: "modified" }];
}

/**
 * Collects the git diff (`<baseSha>...<headRef>`), excluding the manifest file
 * itself so `.stitch/verified-manifest.json` can be committed in the PR diff
 * without circular self-hashing.
 */
export function collectCommittedDiff(
  repoRoot: string,
  baseSha: string,
  headRef: string,
  excludeManifestRelPath: string,
): GitDiffItem[] {
  const excluded = normalizePosixPath(excludeManifestRelPath);
  const raw = runGitCommand(repoRoot, [
    "diff",
    "--name-status",
    "--no-renames",
    `${baseSha}...${headRef}`,
  ]);

  const byPath = new Map<string, ChangedFileStatus>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    for (const item of parseNameStatusLine(line)) {
      if (item.path === excluded) continue;
      byPath.set(item.path, item.status);
    }
  }

  return [...byPath.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, status]) => ({ path, status }));
}

/**
 * Collects changed files across `<baseSha>` and the current working tree
 * (including staged, unstaged, and untracked non-ignored files), excluding the
 * manifest file itself.
 */
export function collectWorkingTreeDiff(
  repoRoot: string,
  baseSha: string,
  excludeManifestRelPath: string,
): GitDiffItem[] {
  const excluded = normalizePosixPath(excludeManifestRelPath);
  const byPath = new Map<string, ChangedFileStatus>();

  // Tracked changes relative to baseSha (index + working tree).
  const trackedRaw = runGitCommand(repoRoot, [
    "diff",
    "--name-status",
    "--no-renames",
    baseSha,
  ]);
  for (const line of trackedRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    for (const item of parseNameStatusLine(line)) {
      if (item.path === excluded) continue;
      byPath.set(item.path, item.status);
    }
  }

  // Untracked non-ignored files in the working tree.
  const untrackedRaw = runGitCommand(repoRoot, [
    "ls-files",
    "--others",
    "--exclude-standard",
  ]);
  for (const line of untrackedRaw.split(/\r?\n/)) {
    const rel = normalizePosixPath(line.trim());
    if (!rel || rel === excluded) continue;
    if (!byPath.has(rel)) {
      byPath.set(rel, "added");
    }
  }

  return [...byPath.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, status]) => ({ path, status }));
}

export function buildManifestFileEntries(
  repoRoot: string,
  diffItems: readonly GitDiffItem[],
): ManifestFileEntry[] {
  const entries: ManifestFileEntry[] = [];
  for (const item of diffItems) {
    const absPath = join(repoRoot, item.path);
    if (item.status === "deleted" || !existsSync(absPath)) {
      entries.push({
        path: item.path,
        status: "deleted",
        sha256: null,
        sizeBytes: 0,
      });
      continue;
    }
    const stat = statSync(absPath);
    if (stat.isDirectory()) continue;
    const { sha256, sizeBytes } = hashFileSha256(absPath);
    entries.push({
      path: item.path,
      status: item.status,
      sha256,
      sizeBytes,
    });
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

export function buildDeterministicManifest(input: {
  baseRef: string;
  baseSha: string;
  headSha: string;
  treeSha: string;
  changedFiles: ManifestFileEntry[];
  proofArtifacts: ManifestProofArtifact[];
  checks: ManifestCheckRecord[];
}): VerifiedManifest {
  const sortedFiles = [...input.changedFiles].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  const sortedArtifacts = [...input.proofArtifacts].sort((a, b) =>
    a.ruleId === b.ruleId
      ? a.path.localeCompare(b.path)
      : a.ruleId.localeCompare(b.ruleId),
  );

  return {
    version: VERIFIED_MANIFEST_VERSION,
    generator: VERIFIED_MANIFEST_GENERATOR,
    baseRef: input.baseRef,
    baseSha: input.baseSha,
    headSha: input.headSha,
    treeSha: input.treeSha,
    changedFiles: sortedFiles,
    proofArtifacts: sortedArtifacts,
    checks: input.checks,
    skipped: 0,
    passed: true,
  };
}

export function serializeVerifiedManifest(manifest: VerifiedManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function writeVerifiedManifestAtomic(
  absManifestPath: string,
  manifest: VerifiedManifest,
): void {
  mkdirSync(dirname(absManifestPath), { recursive: true });
  const tempPath = `${absManifestPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tempPath, serializeVerifiedManifest(manifest), "utf8");
  renameSync(tempPath, absManifestPath);
}
