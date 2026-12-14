export {
  DEFAULT_CONFIG_REL_PATH,
  DEFAULT_MANIFEST_REL_PATH,
  DEFAULT_VERIFY_TIMEOUT_MS,
  detectBaseRef,
  loadPreflightConfig,
  matchGlobPattern,
  matchesAnyPattern,
  normalizePosixPath,
  type LoadPreflightConfigOptions,
  type PreflightConfig,
  type ProofArtifactRule,
  type VerifyCommandSpec,
} from "./config";

export {
  buildDeterministicManifest,
  buildManifestFileEntries,
  collectCommittedDiff,
  collectWorkingTreeDiff,
  GIT_SHA_RE,
  hashFileSha256,
  isAncestorCommit,
  resolveCommitSha,
  resolveGitRepoRoot,
  resolveMergeBase,
  resolveTreeSha,
  runGitCommand,
  serializeVerifiedManifest,
  SHA256_HEX_RE,
  VERIFIED_MANIFEST_GENERATOR,
  VERIFIED_MANIFEST_VERSION,
  writeVerifiedManifestAtomic,
  type ChangedFileStatus,
  type GitDiffItem,
  type ManifestCheckRecord,
  type ManifestFileEntry,
  type ManifestProofArtifact,
  type VerifiedManifest,
} from "./manifest";

export {
  detectSkippedCount,
  runStitchPreflight,
  type PreflightFailure,
  type RunStitchPreflightOptions,
  type RunStitchPreflightResult,
} from "./runner";

export {
  parseVerifiedManifestSchema,
  verifyReceiptManifest,
  type VerifyReceiptOptions,
  type VerifyReceiptResult,
} from "./verify";

export {
  createPreflightMcpServer,
  startPreflightMcpServer,
} from "./mcp-server";
