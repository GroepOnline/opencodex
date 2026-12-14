/**
 * Fast fail-closed `verify-receipt` verifier (~50-500ms).
 *
 * Verifies `.stitch/verified-manifest.json` against the actual git diff
 * (`git diff --name-status <base>...HEAD`) and recomputes SHA-256 hashes of
 * every changed file and proof artifact. Fails closed if missing, malformed,
 * tampered, or omitting any changed file in the PR diff.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_MANIFEST_REL_PATH, normalizePosixPath } from "./config";
import {
  collectCommittedDiff,
  GIT_SHA_RE,
  hashFileSha256,
  isAncestorCommit,
  resolveGitRepoRoot,
  resolveMergeBase,
  SHA256_HEX_RE,
  VERIFIED_MANIFEST_GENERATOR,
  VERIFIED_MANIFEST_VERSION,
  type ChangedFileStatus,
  type ManifestFileEntry,
  type ManifestProofArtifact,
  type VerifiedManifest,
} from "./manifest";

export interface VerifyReceiptOptions {
  repoRoot?: string;
  baseRef?: string;
  headRef?: string;
  manifestPath?: string;
}

export interface VerifyReceiptResult {
  isValid: boolean;
  repoRoot: string;
  manifestPath: string;
  baseSha?: string;
  checkedFiles: number;
  checkedProofArtifacts: number;
  durationMs: number;
  errors: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidStatus(value: unknown): value is ChangedFileStatus {
  return value === "added" || value === "modified" || value === "deleted";
}

function validateFileEntry(
  raw: unknown,
  index: number,
  errors: string[],
): ManifestFileEntry | null {
  if (!isRecord(raw)) {
    errors.push(`changedFiles[${index}] must be an object`);
    return null;
  }
  if (typeof raw.path !== "string" || raw.path.trim() === "") {
    errors.push(`changedFiles[${index}].path must be a non-empty string`);
    return null;
  }
  if (!isValidStatus(raw.status)) {
    errors.push(`changedFiles[${index}].status is invalid`);
    return null;
  }
  if (raw.status === "deleted") {
    if (raw.sha256 !== null) {
      errors.push(
        `changedFiles[${index}].sha256 must be null for deleted files`,
      );
      return null;
    }
  } else if (
    typeof raw.sha256 !== "string" ||
    !SHA256_HEX_RE.test(raw.sha256)
  ) {
    errors.push(`changedFiles[${index}].sha256 must be a 64-char hex SHA-256`);
    return null;
  }
  if (
    typeof raw.sizeBytes !== "number" ||
    !Number.isInteger(raw.sizeBytes) ||
    raw.sizeBytes < 0
  ) {
    errors.push(
      `changedFiles[${index}].sizeBytes must be a non-negative integer`,
    );
    return null;
  }
  return {
    path: normalizePosixPath(raw.path),
    status: raw.status,
    sha256: raw.sha256 as string | null,
    sizeBytes: raw.sizeBytes,
  };
}

function validateProofArtifact(
  raw: unknown,
  index: number,
  errors: string[],
): ManifestProofArtifact | null {
  if (!isRecord(raw)) {
    errors.push(`proofArtifacts[${index}] must be an object`);
    return null;
  }
  if (typeof raw.ruleId !== "string" || raw.ruleId.trim() === "") {
    errors.push(`proofArtifacts[${index}].ruleId must be a non-empty string`);
    return null;
  }
  if (typeof raw.path !== "string" || raw.path.trim() === "") {
    errors.push(`proofArtifacts[${index}].path must be a non-empty string`);
    return null;
  }
  if (typeof raw.sha256 !== "string" || !SHA256_HEX_RE.test(raw.sha256)) {
    errors.push(
      `proofArtifacts[${index}].sha256 must be a 64-char hex SHA-256`,
    );
    return null;
  }
  if (
    typeof raw.sizeBytes !== "number" ||
    !Number.isInteger(raw.sizeBytes) ||
    raw.sizeBytes < 0
  ) {
    errors.push(
      `proofArtifacts[${index}].sizeBytes must be a non-negative integer`,
    );
    return null;
  }
  return {
    ruleId: raw.ruleId.trim(),
    path: normalizePosixPath(raw.path),
    sha256: raw.sha256,
    sizeBytes: raw.sizeBytes,
  };
}

export function parseVerifiedManifestSchema(
  data: unknown,
): { ok: true; manifest: VerifiedManifest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(data)) {
    return { ok: false, errors: ["verified manifest must be a JSON object"] };
  }
  if (data.version !== VERIFIED_MANIFEST_VERSION) {
    errors.push(`unsupported manifest version: ${String(data.version)}`);
  }
  if (data.generator !== VERIFIED_MANIFEST_GENERATOR) {
    errors.push(`unexpected manifest generator: ${String(data.generator)}`);
  }
  if (typeof data.baseRef !== "string" || data.baseRef.trim() === "") {
    errors.push("manifest missing baseRef");
  }
  if (typeof data.baseSha !== "string" || !GIT_SHA_RE.test(data.baseSha)) {
    errors.push("manifest has invalid baseSha");
  }
  if (typeof data.headSha !== "string" || !GIT_SHA_RE.test(data.headSha)) {
    errors.push("manifest has invalid headSha");
  }
  if (typeof data.treeSha !== "string" || !GIT_SHA_RE.test(data.treeSha)) {
    errors.push("manifest has invalid treeSha");
  }
  if (data.passed !== true) {
    errors.push("manifest passed must be true");
  }
  if (data.skipped !== 0) {
    errors.push(`manifest skipped must be 0, got ${String(data.skipped)}`);
  }
  if (!Array.isArray(data.checks) || data.checks.length === 0) {
    errors.push("manifest must include at least one passed check");
  } else {
    for (const [idx, check] of data.checks.entries()) {
      if (
        !isRecord(check) ||
        typeof check.name !== "string" ||
        check.name.trim() === "" ||
        typeof check.command !== "string" ||
        check.command.trim() === "" ||
        check.exitCode !== 0 ||
        check.skipped !== 0
      ) {
        errors.push(
          `checks[${idx}] must have non-empty name/command, exitCode: 0, skipped: 0`,
        );
      }
    }
  }

  const changedFiles: ManifestFileEntry[] = [];
  if (!Array.isArray(data.changedFiles)) {
    errors.push("manifest changedFiles must be an array");
  } else {
    for (const [idx, item] of data.changedFiles.entries()) {
      const parsed = validateFileEntry(item, idx, errors);
      if (parsed) changedFiles.push(parsed);
    }
  }

  const proofArtifacts: ManifestProofArtifact[] = [];
  if (!Array.isArray(data.proofArtifacts)) {
    errors.push("manifest proofArtifacts must be an array");
  } else {
    for (const [idx, item] of data.proofArtifacts.entries()) {
      const parsed = validateProofArtifact(item, idx, errors);
      if (parsed) proofArtifacts.push(parsed);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    manifest: {
      ...(data as unknown as VerifiedManifest),
      changedFiles,
      proofArtifacts,
    },
  };
}

function verifyChangedFilesAgainstDisk(
  repoRoot: string,
  manifestFiles: readonly ManifestFileEntry[],
  actualDiff: readonly { path: string; status: ChangedFileStatus }[],
  errors: string[],
): number {
  const manifestByPath = new Map<string, ManifestFileEntry>();
  for (const entry of manifestFiles) {
    if (manifestByPath.has(entry.path)) {
      errors.push(`duplicate manifest entry for '${entry.path}'`);
    }
    manifestByPath.set(entry.path, entry);
  }

  const actualByPath = new Map<string, ChangedFileStatus>();
  for (const item of actualDiff) {
    actualByPath.set(item.path, item.status);
  }

  for (const [path, actualStatus] of actualByPath.entries()) {
    const entry = manifestByPath.get(path);
    if (!entry) {
      errors.push(
        `changed file '${path}' in PR diff is omitted from verified manifest`,
      );
      continue;
    }
    if (entry.status !== actualStatus) {
      errors.push(
        `status mismatch for '${path}': manifest has '${entry.status}', git diff has '${actualStatus}'`,
      );
    }
  }

  for (const path of manifestByPath.keys()) {
    if (!actualByPath.has(path)) {
      errors.push(`manifest lists '${path}' which is not present in git diff`);
    }
  }

  let checkedCount = 0;
  for (const entry of manifestFiles) {
    const absPath = join(repoRoot, entry.path);
    if (entry.status === "deleted") {
      if (existsSync(absPath)) {
        errors.push(`deleted file '${entry.path}' still exists on disk`);
      }
      checkedCount += 1;
      continue;
    }
    if (!existsSync(absPath)) {
      errors.push(`changed file '${entry.path}' is missing on disk`);
      continue;
    }
    const actual = hashFileSha256(absPath);
    if (actual.sha256 !== entry.sha256) {
      errors.push(
        `SHA-256 mismatch for '${entry.path}': expected ${entry.sha256}, got ${actual.sha256}`,
      );
    }
    if (actual.sizeBytes !== entry.sizeBytes) {
      errors.push(
        `size mismatch for '${entry.path}': expected ${entry.sizeBytes} bytes, got ${actual.sizeBytes} bytes`,
      );
    }
    checkedCount += 1;
  }

  return checkedCount;
}

function verifyProofArtifactsAgainstDisk(
  repoRoot: string,
  proofArtifacts: readonly ManifestProofArtifact[],
  errors: string[],
): number {
  let checkedCount = 0;
  for (const artifact of proofArtifacts) {
    const absPath = join(repoRoot, artifact.path);
    if (!existsSync(absPath)) {
      errors.push(
        `proof artifact '${artifact.path}' (rule '${artifact.ruleId}') is missing on disk`,
      );
      continue;
    }
    const actual = hashFileSha256(absPath);
    if (actual.sha256 !== artifact.sha256) {
      errors.push(
        `proof artifact SHA-256 mismatch for '${artifact.path}': expected ${artifact.sha256}, got ${actual.sha256}`,
      );
    }
    if (actual.sizeBytes !== artifact.sizeBytes) {
      errors.push(
        `proof artifact size mismatch for '${artifact.path}': expected ${artifact.sizeBytes} bytes, got ${actual.sizeBytes} bytes`,
      );
    }
    checkedCount += 1;
  }
  return checkedCount;
}

export function verifyReceiptManifest(
  options: VerifyReceiptOptions = {},
): VerifyReceiptResult {
  const startedAt = Date.now();
  const manifestRel = normalizePosixPath(
    options.manifestPath?.trim() || DEFAULT_MANIFEST_REL_PATH,
  );
  const startDir = resolve(options.repoRoot ?? process.cwd());

  let repoRoot: string;
  try {
    repoRoot = resolveGitRepoRoot(startDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      isValid: false,
      repoRoot: startDir,
      manifestPath: manifestRel,
      checkedFiles: 0,
      checkedProofArtifacts: 0,
      durationMs: Date.now() - startedAt,
      errors: [`not a valid git repository: ${message}`],
    };
  }

  const absManifestPath = join(repoRoot, manifestRel);
  if (!existsSync(absManifestPath)) {
    return {
      isValid: false,
      repoRoot,
      manifestPath: manifestRel,
      checkedFiles: 0,
      checkedProofArtifacts: 0,
      durationMs: Date.now() - startedAt,
      errors: [
        `missing verification receipt manifest at ${manifestRel} (run 'ocx preflight' or run_stitch_preflight())`,
      ],
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(readFileSync(absManifestPath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      isValid: false,
      repoRoot,
      manifestPath: manifestRel,
      checkedFiles: 0,
      checkedProofArtifacts: 0,
      durationMs: Date.now() - startedAt,
      errors: [`malformed JSON in ${manifestRel}: ${message}`],
    };
  }

  const schemaResult = parseVerifiedManifestSchema(parsedJson);
  if (!schemaResult.ok) {
    return {
      isValid: false,
      repoRoot,
      manifestPath: manifestRel,
      checkedFiles: 0,
      checkedProofArtifacts: 0,
      durationMs: Date.now() - startedAt,
      errors: schemaResult.errors,
    };
  }

  const manifest = schemaResult.manifest;
  const headRef = options.headRef?.trim() || "HEAD";
  const errors: string[] = [];

  let baseSha = manifest.baseSha;
  if (options.baseRef?.trim()) {
    try {
      const expectedBaseSha = resolveMergeBase(
        repoRoot,
        options.baseRef.trim(),
        headRef,
      );
      if (expectedBaseSha !== manifest.baseSha) {
        errors.push(
          `baseSha mismatch: manifest has ${manifest.baseSha}, merge-base with ${options.baseRef.trim()} is ${expectedBaseSha}`,
        );
      }
      baseSha = expectedBaseSha;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(
        `failed to resolve baseRef '${options.baseRef.trim()}': ${message}`,
      );
    }
  } else if (!isAncestorCommit(repoRoot, manifest.baseSha, headRef)) {
    errors.push(
      `manifest baseSha ${manifest.baseSha} is not an ancestor of ${headRef}`,
    );
  }

  let checkedFiles = 0;
  try {
    const actualDiff = collectCommittedDiff(
      repoRoot,
      baseSha,
      headRef,
      manifestRel,
    );
    checkedFiles = verifyChangedFilesAgainstDisk(
      repoRoot,
      manifest.changedFiles,
      actualDiff,
      errors,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(`failed to compute git diff against ${baseSha}: ${message}`);
  }

  const checkedProofArtifacts = verifyProofArtifactsAgainstDisk(
    repoRoot,
    manifest.proofArtifacts,
    errors,
  );

  return {
    isValid: errors.length === 0,
    repoRoot,
    manifestPath: manifestRel,
    baseSha,
    checkedFiles,
    checkedProofArtifacts,
    durationMs: Date.now() - startedAt,
    errors,
  };
}
