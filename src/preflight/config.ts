/**
 * Dynamic repository configuration and auto-detection for Stitch preflight.
 *
 * Never hardcodes built-in repository paths: reads `<repo>/.stitch/preflight.json`
 * when present, and otherwise auto-detects base branch, verification commands,
 * and domain-proof rules from the repository's own files.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const DEFAULT_CONFIG_REL_PATH = ".stitch/preflight.json";
export const DEFAULT_MANIFEST_REL_PATH = ".stitch/verified-manifest.json";
export const DEFAULT_VERIFY_TIMEOUT_MS = 40 * 60 * 1_000;

export interface VerifyCommandSpec {
  name: string;
  command: string[];
  cwd?: string;
  timeoutMs?: number;
}

export interface ProofArtifactRule {
  id: string;
  description: string;
  triggerPatterns: string[];
  verifyCommand?: string[];
  requiredArtifacts?: string[];
  requireManifestFile?: string;
  remediation: string;
}

export interface PreflightConfig {
  configSource: "file" | "auto-detected";
  configPath?: string;
  baseRef: string;
  manifestPath: string;
  verifyCommands: VerifyCommandSpec[];
  proofRules: ProofArtifactRule[];
}

export interface LoadPreflightConfigOptions {
  baseRef?: string;
  configPath?: string;
  manifestPath?: string;
}

interface RawPreflightFileConfig {
  baseRef?: unknown;
  manifestPath?: unknown;
  verifyCommands?: unknown;
  proofRules?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string" && item.trim().length > 0)
  );
}

export function normalizePosixPath(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Matches a POSIX-normalized relative path against a simple glob pattern
 * supporting `**`, `*`, and `?` without external dependencies.
 */
export function matchGlobPattern(filePath: string, pattern: string): boolean {
  const normalizedPath = normalizePosixPath(filePath);
  const normalizedPattern = normalizePosixPath(pattern);
  if (normalizedPattern === "**" || normalizedPattern === "*") return true;

  let regexStr = "^";
  let i = 0;
  while (i < normalizedPattern.length) {
    const ch = normalizedPattern[i]!;
    if (ch === "*" && normalizedPattern[i + 1] === "*") {
      if (normalizedPattern[i + 2] === "/") {
        regexStr += "(?:.*/)?";
        i += 3;
      } else {
        regexStr += ".*";
        i += 2;
      }
      continue;
    }
    if (ch === "*") {
      regexStr += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regexStr += "[^/]";
      i += 1;
      continue;
    }
    if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
    i += 1;
  }
  regexStr += "$";
  return new RegExp(regexStr).test(normalizedPath);
}

export function matchesAnyPattern(
  filePath: string,
  patterns: readonly string[],
): boolean {
  return patterns.some((pattern) => matchGlobPattern(filePath, pattern));
}

function gitRefExists(repoRoot: string, ref: string): boolean {
  const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return result.status === 0;
}

export function detectBaseRef(repoRoot: string): string {
  const candidates = ["origin/main", "main", "origin/master", "master"];
  for (const candidate of candidates) {
    if (gitRefExists(repoRoot, candidate)) return candidate;
  }
  return "HEAD";
}

function readPackageScripts(repoRoot: string): Record<string, string> {
  const pkgPath = join(repoRoot, "package.json");
  if (!existsSync(pkgPath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (!isRecord(parsed) || !isRecord(parsed.scripts)) return {};
    const scripts: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed.scripts)) {
      if (typeof val === "string") scripts[key] = val;
    }
    return scripts;
  } catch {
    return {};
  }
}

function detectPackageRunner(repoRoot: string): string {
  if (
    existsSync(join(repoRoot, "bun.lock")) ||
    existsSync(join(repoRoot, "bun.lockb")) ||
    existsSync(join(repoRoot, ".bun-version"))
  ) {
    return "bun";
  }
  if (existsSync(join(repoRoot, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(repoRoot, "yarn.lock"))) return "yarn";
  return "npm";
}

function autoDetectVerifyCommands(repoRoot: string): VerifyCommandSpec[] {
  const scripts = readPackageScripts(repoRoot);
  const runner = detectPackageRunner(repoRoot);

  if (scripts["verify:source"]) {
    return [
      { name: "verify:source", command: [runner, "run", "verify:source"] },
    ];
  }
  if (existsSync(join(repoRoot, "scripts/verify-gate.sh"))) {
    return [{ name: "verify-gate", command: ["sh", "scripts/verify-gate.sh"] }];
  }
  if (existsSync(join(repoRoot, "scripts/verify.sh"))) {
    return [{ name: "verify", command: ["sh", "scripts/verify.sh"] }];
  }
  if (scripts["verify:gate"]) {
    return [{ name: "verify:gate", command: [runner, "run", "verify:gate"] }];
  }
  if (scripts.prepush) {
    return [{ name: "prepush", command: [runner, "run", "prepush"] }];
  }
  if (scripts.test) {
    return [{ name: "test", command: [runner, "run", "test"] }];
  }
  const makefilePath = join(repoRoot, "Makefile");
  if (existsSync(makefilePath)) {
    const content = readFileSync(makefilePath, "utf8");
    if (/^verify\s*:/m.test(content)) {
      return [{ name: "make-verify", command: ["make", "verify"] }];
    }
  }
  return [];
}

function autoDetectProofRules(repoRoot: string): ProofArtifactRule[] {
  const rules: ProofArtifactRule[] = [];
  const scripts = readPackageScripts(repoRoot);
  const runner = detectPackageRunner(repoRoot);

  if (scripts["verify:domain-proof"]) {
    rules.push({
      id: "domain-proof",
      description:
        "Run repository API-surface/contract and generated-output domain-proof self-tests",
      triggerPatterns: ["src/**", "bin/**", "scripts/**", "package.json"],
      verifyCommand: [runner, "run", "verify:domain-proof"],
      remediation: `Run '${runner} run verify:domain-proof' and fix any API-surface, CLI contract, or generated-artifact drift before retrying.`,
    });
  }

  const privacyManifestRel = "docs/evidence/screenshot-privacy-manifest.json";
  if (existsSync(join(repoRoot, privacyManifestRel))) {
    rules.push({
      id: "ui-screenshot-privacy-manifest",
      description:
        "Verify UI changes include privacy-manifest screenshot proof artifacts",
      triggerPatterns: ["web/**", "gui/src/**", "src/web/**"],
      requireManifestFile: privacyManifestRel,
      remediation: `Capture updated UI screenshot proof and register it in ${privacyManifestRel}.`,
    });
  }

  return rules;
}

function parseVerifyCommandSpec(
  raw: unknown,
  index: number,
): VerifyCommandSpec {
  if (!isRecord(raw)) {
    throw new Error(`verifyCommands[${index}] must be an object`);
  }
  if (typeof raw.name !== "string" || raw.name.trim() === "") {
    throw new Error(`verifyCommands[${index}].name must be a non-empty string`);
  }
  if (!isNonEmptyStringArray(raw.command)) {
    throw new Error(
      `verifyCommands[${index}].command must be a non-empty string array`,
    );
  }
  const spec: VerifyCommandSpec = {
    name: raw.name.trim(),
    command: raw.command,
  };
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== "string" || raw.cwd.trim() === "") {
      throw new Error(
        `verifyCommands[${index}].cwd must be a non-empty string`,
      );
    }
    spec.cwd = raw.cwd.trim();
  }
  if (raw.timeoutMs !== undefined) {
    if (
      typeof raw.timeoutMs !== "number" ||
      !Number.isFinite(raw.timeoutMs) ||
      raw.timeoutMs <= 0
    ) {
      throw new Error(
        `verifyCommands[${index}].timeoutMs must be a positive number`,
      );
    }
    spec.timeoutMs = raw.timeoutMs;
  }
  return spec;
}

function parseProofRule(raw: unknown, index: number): ProofArtifactRule {
  if (!isRecord(raw)) {
    throw new Error(`proofRules[${index}] must be an object`);
  }
  if (typeof raw.id !== "string" || raw.id.trim() === "") {
    throw new Error(`proofRules[${index}].id must be a non-empty string`);
  }
  if (typeof raw.description !== "string" || raw.description.trim() === "") {
    throw new Error(
      `proofRules[${index}].description must be a non-empty string`,
    );
  }
  if (!isNonEmptyStringArray(raw.triggerPatterns)) {
    throw new Error(
      `proofRules[${index}].triggerPatterns must be a non-empty string array`,
    );
  }
  if (typeof raw.remediation !== "string" || raw.remediation.trim() === "") {
    throw new Error(
      `proofRules[${index}].remediation must be a non-empty string`,
    );
  }

  const rule: ProofArtifactRule = {
    id: raw.id.trim(),
    description: raw.description.trim(),
    triggerPatterns: raw.triggerPatterns,
    remediation: raw.remediation.trim(),
  };

  if (raw.verifyCommand !== undefined) {
    if (!isNonEmptyStringArray(raw.verifyCommand)) {
      throw new Error(
        `proofRules[${index}].verifyCommand must be a non-empty string array`,
      );
    }
    rule.verifyCommand = raw.verifyCommand;
  }
  if (raw.requiredArtifacts !== undefined) {
    if (!isNonEmptyStringArray(raw.requiredArtifacts)) {
      throw new Error(
        `proofRules[${index}].requiredArtifacts must be a non-empty string array`,
      );
    }
    rule.requiredArtifacts = raw.requiredArtifacts;
  }
  if (raw.requireManifestFile !== undefined) {
    if (
      typeof raw.requireManifestFile !== "string" ||
      raw.requireManifestFile.trim() === ""
    ) {
      throw new Error(
        `proofRules[${index}].requireManifestFile must be a non-empty string`,
      );
    }
    rule.requireManifestFile = normalizePosixPath(
      raw.requireManifestFile.trim(),
    );
  }

  return rule;
}

function loadConfigFile(filePath: string): RawPreflightFileConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Malformed preflight config at ${filePath}: ${message}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Preflight config at ${filePath} must be a JSON object`);
  }
  return parsed as RawPreflightFileConfig;
}

export function loadPreflightConfig(
  repoRoot: string,
  options: LoadPreflightConfigOptions = {},
): PreflightConfig {
  const explicitConfigPath = options.configPath
    ? resolve(repoRoot, options.configPath)
    : undefined;
  const defaultConfigPath = join(repoRoot, DEFAULT_CONFIG_REL_PATH);
  const resolvedConfigPath =
    explicitConfigPath ??
    (existsSync(defaultConfigPath) ? defaultConfigPath : undefined);

  let raw: RawPreflightFileConfig | undefined;
  if (resolvedConfigPath) {
    if (!existsSync(resolvedConfigPath)) {
      throw new Error(`Preflight config not found at ${resolvedConfigPath}`);
    }
    raw = loadConfigFile(resolvedConfigPath);
  }

  const baseRef =
    options.baseRef?.trim() ||
    (typeof raw?.baseRef === "string" && raw.baseRef.trim() !== ""
      ? raw.baseRef.trim()
      : undefined) ||
    detectBaseRef(repoRoot);

  const manifestPath = normalizePosixPath(
    options.manifestPath?.trim() ||
      (typeof raw?.manifestPath === "string" && raw.manifestPath.trim() !== ""
        ? raw.manifestPath.trim()
        : DEFAULT_MANIFEST_REL_PATH),
  );

  let verifyCommands: VerifyCommandSpec[];
  if (raw?.verifyCommands !== undefined) {
    if (!Array.isArray(raw.verifyCommands)) {
      throw new Error("Preflight config verifyCommands must be an array");
    }
    verifyCommands = raw.verifyCommands.map((item, idx) =>
      parseVerifyCommandSpec(item, idx),
    );
  } else {
    verifyCommands = autoDetectVerifyCommands(repoRoot);
  }

  let proofRules: ProofArtifactRule[];
  if (raw?.proofRules !== undefined) {
    if (!Array.isArray(raw.proofRules)) {
      throw new Error("Preflight config proofRules must be an array");
    }
    proofRules = raw.proofRules.map((item, idx) => parseProofRule(item, idx));
  } else {
    proofRules = autoDetectProofRules(repoRoot);
  }

  return {
    configSource: resolvedConfigPath ? "file" : "auto-detected",
    configPath: resolvedConfigPath,
    baseRef,
    manifestPath,
    verifyCommands,
    proofRules,
  };
}
