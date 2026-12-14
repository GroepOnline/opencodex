/**
 * Fail-closed local security, secret, and merge-conflict scanner.
 *
 * Mirrors `.github/workflows/security-audit.yml` without modifying workflows,
 * and adds merge-conflict marker and private-key checks for both pre-commit
 * (`--staged`) and full-repo `scripts/verify-gate.sh` runs.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface ScanFinding {
  file: string;
  line: number;
  kind: string;
  detail: string;
}

const TEXT_EXTENSIONS =
  /\.(?:cjs|css|html|js|json|jsonc|md|mjs|ps1|sh|toml|ts|tsx|txt|yml|yaml)$/;

const EXCLUDED_PREFIXES = [
  "devlog/",
  "gui/dist/",
  "node_modules/",
  "gui/node_modules/",
  "docs-site/node_modules/",
  "tests/.tmp-",
];

const DEPLOY_AUDIT_EXCLUDED_DIRS = new Set([
  "tests",
  "structure",
  "devlog",
  ".compound-engineering",
  "docs-site",
]);

const DEPLOY_HOST_PATTERNS: RegExp[] = [
  new RegExp(["chefgroep", "cloudflareaccess", "com"].join("\\.")),
  new RegExp(["k", "chefgroep", "online"].join("\\.")),
  new RegExp(
    [
      "113d678ff9b96cabf41e8e2076166fa6",
      "92bc078db28e792019c9302fa0e53286",
    ].join(""),
  ),
];

const SRC_DEFAULT_HOST_RE = new RegExp(
  ["ocx", "chefgroep", "online"].join("\\."),
);

const PRIVATE_KEY_RE = new RegExp(
  `${"-".repeat(5)}BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY${"-".repeat(5)}`,
);

const CONFLICT_START_RE = new RegExp(`^${"<".repeat(7)}(?: |$)`, "m");
const CONFLICT_END_RE = new RegExp(`^${">".repeat(7)}(?: |$)`, "m");
const WORKFLOW_HEX_SECRET_RE = /[0-9a-f]{64}/;
const WORKFLOW_HEX_ALLOWLIST = [
  "actions/checkout",
  "setup-bun",
  "actionlint",
  "action-yamllint",
  "raven-actions",
  "ibiqlik",
  "# ",
  "security-audit.yml",
];

function isTextCandidate(file: string): boolean {
  if (file === "Dockerfile" || file.endsWith("/Dockerfile")) return true;
  if (!TEXT_EXTENSIONS.test(file)) return false;
  if (EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix))) return false;
  if (file.endsWith("bun.lock") || file.endsWith("package-lock.json")) {
    return false;
  }
  return true;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function isUnderExcludedDeployDir(file: string): boolean {
  const firstSegment = file.split("/")[0] ?? "";
  return DEPLOY_AUDIT_EXCLUDED_DIRS.has(firstSegment);
}

export function scanFileContent(file: string, content: string): ScanFinding[] {
  const findings: ScanFinding[] = [];
  const normalized = file.replace(/\\/g, "/");

  const startMatch = CONFLICT_START_RE.exec(content);
  if (startMatch) {
    findings.push({
      file: normalized,
      line: lineNumberAt(content, startMatch.index),
      kind: "conflict-marker",
      detail: "unresolved merge conflict start marker",
    });
  }
  const endMatch = CONFLICT_END_RE.exec(content);
  if (endMatch) {
    findings.push({
      file: normalized,
      line: lineNumberAt(content, endMatch.index),
      kind: "conflict-marker",
      detail: "unresolved merge conflict end marker",
    });
  }

  if (!normalized.startsWith("tests/")) {
    const keyMatch = PRIVATE_KEY_RE.exec(content);
    if (keyMatch) {
      findings.push({
        file: normalized,
        line: lineNumberAt(content, keyMatch.index),
        kind: "private-key",
        detail: "private key material detected",
      });
    }
  }

  if (
    !isUnderExcludedDeployDir(normalized) &&
    normalized !== ".github/workflows/security-audit.yml" &&
    normalized !== "scripts/security-scan.ts"
  ) {
    for (const pattern of DEPLOY_HOST_PATTERNS) {
      const match = pattern.exec(content);
      if (match) {
        findings.push({
          file: normalized,
          line: lineNumberAt(content, match.index),
          kind: "hardcoded-deployment-value",
          detail: `matched disallowed deployment literal (${match[0]})`,
        });
      }
    }
  }

  if (normalized.startsWith("src/") && normalized.endsWith(".ts")) {
    const srcMatch = SRC_DEFAULT_HOST_RE.exec(content);
    if (srcMatch) {
      findings.push({
        file: normalized,
        line: lineNumberAt(content, srcMatch.index),
        kind: "hardcoded-default-host",
        detail: `matched disallowed default host (${srcMatch[0]})`,
      });
    }
  }

  if (normalized === "Dockerfile" && /chefgroep/i.test(content)) {
    const idx = content.search(/chefgroep/i);
    findings.push({
      file: normalized,
      line: lineNumberAt(content, Math.max(0, idx)),
      kind: "dockerfile-branding",
      detail: "Dockerfile contains deployment-specific branding",
    });
  }

  if (
    normalized.startsWith(".github/workflows/") &&
    (normalized.endsWith(".yml") || normalized.endsWith(".yaml")) &&
    normalized !== ".github/workflows/security-audit.yml"
  ) {
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i] ?? "";
      if (!WORKFLOW_HEX_SECRET_RE.test(lineText)) continue;
      if (WORKFLOW_HEX_ALLOWLIST.some((token) => lineText.includes(token))) {
        continue;
      }
      findings.push({
        file: normalized,
        line: i + 1,
        kind: "workflow-hardcoded-secret",
        detail: "potential hardcoded 64-char hex secret in workflow file",
      });
    }
  }

  return findings;
}

function listFiles(repoRoot: string, isStagedOnly: boolean): string[] {
  const args = isStagedOnly
    ? ["diff", "--cached", "--name-only", "--diff-filter=ACMR"]
    : ["ls-files"];
  const result = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.error || result.status !== 0) {
    const stderr = (result.stderr ?? result.error?.message ?? "").trim();
    throw new Error(`git ${args.join(" ")} failed: ${stderr || result.status}`);
  }
  return (result.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function readCandidateContent(
  repoRoot: string,
  file: string,
  isStagedOnly: boolean,
): string | null {
  if (isStagedOnly) {
    const staged = spawnSync("git", ["show", `:${file}`], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    if (staged.status !== 0) return null;
    return staged.stdout ?? "";
  }
  const absPath = join(repoRoot, file);
  if (!existsSync(absPath)) return null;
  return readFileSync(absPath, "utf8");
}

export function scanRepository(
  repoRoot: string,
  options: { isStagedOnly?: boolean } = {},
): ScanFinding[] {
  const isStagedOnly = options.isStagedOnly === true;
  const files = listFiles(repoRoot, isStagedOnly).filter(isTextCandidate);
  const findings: ScanFinding[] = [];
  for (const file of files) {
    const content = readCandidateContent(repoRoot, file, isStagedOnly);
    if (content === null) continue;
    findings.push(...scanFileContent(file, content));
  }
  return findings;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const isStagedOnly = args.includes("--staged");
  const repoIdx = args.indexOf("--repo");
  const repoRoot = resolve(
    repoIdx !== -1 && args[repoIdx + 1] ? args[repoIdx + 1]! : process.cwd(),
  );

  try {
    const findings = scanRepository(repoRoot, { isStagedOnly });
    if (findings.length > 0) {
      console.error(
        `security-scan: FAILED (${findings.length} finding${findings.length === 1 ? "" : "s"}):`,
      );
      for (const finding of findings) {
        console.error(
          `  ${finding.file}:${finding.line} [${finding.kind}] ${finding.detail}`,
        );
      }
      process.exit(1);
    }

    const privacyScript = join(repoRoot, "scripts/privacy-scan.ts");
    if (existsSync(privacyScript)) {
      const privacy = spawnSync(process.execPath, [privacyScript], {
        cwd: repoRoot,
        stdio: "inherit",
      });
      if (privacy.error || privacy.status !== 0) {
        process.exit(privacy.status ?? 1);
      }
    }

    console.log(
      `security-scan: passed (${isStagedOnly ? "staged files" : "tracked repository"})`,
    );
    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`security-scan: ${message}`);
    process.exit(1);
  }
}
