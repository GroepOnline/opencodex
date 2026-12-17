/**
 * Exact-ratchet source quality gate for production TypeScript/TSX modules.
 *
 * Uses the existing `typescript` compiler API to enforce:
 *   - Default max physical line count (`maxFileLines`, default 500)
 *   - Default max per-function cyclomatic complexity (`maxFunctionComplexity`, default 25)
 *   - Exact per-file and per-function ceilings in `ci/source-quality.json`
 *     (growth fails; shrinkage flags stale ceilings so improvements lock in permanently).
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

export interface SourceQualityPolicy {
  maxFileLines: number;
  maxFunctionComplexity: number;
  fileLineCeilings: Record<string, number>;
  complexityCeilings: Record<string, number>;
}

export interface FunctionMetric {
  key: string;
  name: string;
  line: number;
  complexity: number;
}

export interface FileMetric {
  file: string;
  lines: number;
  functions: FunctionMetric[];
}

export interface SourceQualityReport {
  filesScanned: number;
  functionsScanned: number;
  oversizedFiles: number;
  complexFunctions: number;
  issues: string[];
}

const DEFAULT_ROOTS = ["src", "gui/src"];
const POLICY_REL_PATH = "ci/source-quality.json";

const FUNCTION_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
  ts.SyntaxKind.Constructor,
]);

/**
 * Statement-level cyclomatic complexity decision points.
 * Intentionally excludes short-circuit logical operators (`&&`, `||`, `??`)
 * so guard chains and fallback expressions are not conflated with control-flow branching.
 */
const DECISION_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.CaseClause,
]);

export function normalizeRepoPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function isProductionSourceFile(relPath: string): boolean {
  const norm = normalizeRepoPath(relPath);
  const inRoot = norm.startsWith("src/") || norm.startsWith("gui/src/");
  if (!inRoot) return false;
  if (!norm.endsWith(".ts") && !norm.endsWith(".tsx")) return false;
  if (norm.endsWith(".d.ts")) return false;
  // Exclude generated protobuf and generated metadata outputs.
  if (norm.startsWith("src/generated/")) return false;
  if (norm.endsWith("_pb.ts") || norm.endsWith(".pb.ts")) return false;
  // Exclude test files colocated in src/ or gui/src/.
  if (/\.(test|spec)\.tsx?$/.test(norm) || norm.includes("/__tests__/")) {
    return false;
  }
  // Exclude translation dictionaries under gui/src/i18n/.
  if (norm.startsWith("gui/src/i18n/")) return false;
  return true;
}

/** Physical source lines, matching `wc -l` plus any final unterminated line. */
export function countLines(text: string): number {
  return text.match(/[^\n]*\n|[^\n]+$/g)?.length ?? 0;
}

export function collectProductionFiles(
  repoRoot: string,
  roots: readonly string[] = DEFAULT_ROOTS,
): string[] {
  const files: string[] = [];

  function walk(absDir: string): void {
    if (!existsSync(absDir)) return;
    const entries = readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const absPath = join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(absPath);
      } else if (entry.isFile()) {
        const rel = normalizeRepoPath(relative(repoRoot, absPath));
        if (isProductionSourceFile(rel)) {
          files.push(rel);
        }
      }
    }
  }

  for (const root of roots) {
    walk(join(repoRoot, root));
  }
  files.sort();
  return files;
}

function getPropertyNameText(name: ts.PropertyName | undefined): string | null {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return null;
}

function getMemberText(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    return `${getMemberText(expr.expression)}.${expr.name.text}`;
  }
  return "?";
}

function resolveFunctionName(
  node: ts.FunctionLikeDeclarationBase,
  parent: ts.Node | undefined,
): string {
  if (ts.isConstructorDeclaration(node)) {
    if (parent && ts.isClassLike(parent) && parent.name) {
      return `${parent.name.text}.constructor`;
    }
    return "constructor";
  }
  const ownName =
    node.name && ts.isIdentifier(node.name)
      ? node.name.text
      : getPropertyNameText(node.name as ts.PropertyName | undefined);
  if (ownName) {
    if (parent && ts.isClassLike(parent) && parent.name) {
      return `${parent.name.text}.${ownName}`;
    }
    return ownName;
  }
  if (!parent) return "anonymous";
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    return parent.name.text;
  }
  if (ts.isPropertyAssignment(parent)) {
    const prop = getPropertyNameText(parent.name);
    if (prop) return prop;
  }
  if (
    ts.isCallExpression(parent) &&
    ts.isPropertyAccessExpression(parent.expression)
  ) {
    const firstArg = parent.arguments[0];
    const disc =
      firstArg && ts.isStringLiteral(firstArg)
        ? firstArg.text
        : getMemberText(parent.expression.expression);
    return `${parent.expression.name.text}(${disc})`;
  }
  return "anonymous";
}

export function inspectSourceFile(
  file: string,
  sourceText: string,
): FileMetric {
  const scriptKind = file.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    scriptKind,
  );
  const rawFunctions: {
    name: string;
    line: number;
    complexity: number;
  }[] = [];

  function visit(
    node: ts.Node,
    parent: ts.Node | undefined,
    owner: { complexity: number } | null,
    scopePath: readonly string[],
  ): void {
    const isFn =
      FUNCTION_KINDS.has(node.kind) &&
      (node as ts.FunctionLikeDeclarationBase).body !== undefined;
    let frame = owner;
    let nextScope = scopePath;

    if (isFn) {
      const fnNode = node as ts.FunctionLikeDeclarationBase;
      const baseName = resolveFunctionName(fnNode, parent);
      const qualifiedName =
        scopePath.length > 0 ? `${scopePath.join(">")}>${baseName}` : baseName;
      const line =
        sourceFile.getLineAndCharacterOfPosition(fnNode.getStart(sourceFile))
          .line + 1;
      const entry = { name: qualifiedName, line, complexity: 1 };
      rawFunctions.push(entry);
      frame = entry;
      nextScope = [...scopePath, baseName];
    }

    if (frame && DECISION_KINDS.has(node.kind)) {
      frame.complexity += 1;
    }

    ts.forEachChild(node, (child) => visit(child, node, frame, nextScope));
  }

  visit(sourceFile, undefined, null, []);

  // Disambiguate only identical scope-qualified sibling names in source order.
  const seenCounts = new Map<string, number>();
  const functions: FunctionMetric[] = rawFunctions.map((fn) => {
    const count = (seenCounts.get(fn.name) ?? 0) + 1;
    seenCounts.set(fn.name, count);
    const disambiguated = count === 1 ? fn.name : `${fn.name}#${count}`;
    return {
      key: `${file}:${disambiguated}`,
      name: disambiguated,
      line: fn.line,
      complexity: fn.complexity,
    };
  });

  return {
    file,
    lines: countLines(sourceText),
    functions,
  };
}

export function validatePolicy(policy: SourceQualityPolicy): void {
  if (!Number.isSafeInteger(policy.maxFileLines) || policy.maxFileLines < 1) {
    throw new Error(`Invalid source-quality policy: maxFileLines`);
  }
  if (
    !Number.isSafeInteger(policy.maxFunctionComplexity) ||
    policy.maxFunctionComplexity < 1
  ) {
    throw new Error(`Invalid source-quality policy: maxFunctionComplexity`);
  }
}

export function checkSourceQuality(
  metrics: readonly FileMetric[],
  policy: SourceQualityPolicy,
  options: { scopedFiles?: ReadonlySet<string> } = {},
): SourceQualityReport {
  validatePolicy(policy);
  const issues: string[] = [];
  const seenFileCeilings = new Set<string>();
  const seenComplexityCeilings = new Set<string>();
  let functionsScanned = 0;
  let oversizedFiles = 0;
  let complexFunctions = 0;

  for (const metric of metrics) {
    if (metric.lines > policy.maxFileLines) {
      oversizedFiles += 1;
      const ceiling = policy.fileLineCeilings[metric.file];
      if (ceiling === undefined) {
        issues.push(
          `${metric.file}: ${metric.lines} lines exceeds limit ${policy.maxFileLines} — extract a focused submodule`,
        );
      } else if (metric.lines > ceiling) {
        issues.push(
          `${metric.file}: ${metric.lines} lines exceeds baseline ceiling ${ceiling} — extract a focused submodule instead of growing this file`,
        );
      } else if (metric.lines < ceiling) {
        issues.push(
          `${metric.file}: ${metric.lines} lines is below stale ceiling ${ceiling} — lower ci/source-quality.json ceiling to ${metric.lines}`,
        );
      }
      seenFileCeilings.add(metric.file);
    }

    for (const fn of metric.functions) {
      functionsScanned += 1;
      if (fn.complexity > policy.maxFunctionComplexity) {
        complexFunctions += 1;
        const ceiling = policy.complexityCeilings[fn.key];
        if (ceiling === undefined) {
          issues.push(
            `${fn.key} (line ${fn.line}): cyclomatic complexity ${fn.complexity} exceeds limit ${policy.maxFunctionComplexity} — extract helper functions`,
          );
        } else if (fn.complexity > ceiling) {
          issues.push(
            `${fn.key} (line ${fn.line}): cyclomatic complexity ${fn.complexity} exceeds baseline ceiling ${ceiling} — extract helper functions`,
          );
        } else if (fn.complexity < ceiling) {
          issues.push(
            `${fn.key} (line ${fn.line}): cyclomatic complexity ${fn.complexity} is below stale ceiling ${ceiling} — lower ci/source-quality.json ceiling to ${fn.complexity}`,
          );
        }
        seenComplexityCeilings.add(fn.key);
      }
    }
  }

  const scoped = options.scopedFiles;
  for (const file of Object.keys(policy.fileLineCeilings)) {
    if (scoped && !scoped.has(file)) continue;
    if (!seenFileCeilings.has(file)) {
      issues.push(
        `stale fileLineCeilings entry in ci/source-quality.json: ${file} (now <= ${policy.maxFileLines} lines or removed — remove this entry)`,
      );
    }
  }

  for (const key of Object.keys(policy.complexityCeilings)) {
    const file = key.slice(0, key.indexOf(":"));
    if (scoped && !scoped.has(file)) continue;
    if (!seenComplexityCeilings.has(key)) {
      issues.push(
        `stale complexityCeilings entry in ci/source-quality.json: ${key} (now <= ${policy.maxFunctionComplexity} or removed — remove this entry)`,
      );
    }
  }

  return {
    filesScanned: metrics.length,
    functionsScanned,
    oversizedFiles,
    complexFunctions,
    issues,
  };
}

export function buildBaseline(
  metrics: readonly FileMetric[],
  maxFileLines = 500,
  maxFunctionComplexity = 25,
): SourceQualityPolicy {
  const fileEntries: [string, number][] = [];
  const complexityEntries: [string, number][] = [];

  for (const metric of metrics) {
    if (metric.lines > maxFileLines) {
      fileEntries.push([metric.file, metric.lines]);
    }
    for (const fn of metric.functions) {
      if (fn.complexity > maxFunctionComplexity) {
        complexityEntries.push([fn.key, fn.complexity]);
      }
    }
  }

  fileEntries.sort(([a], [b]) => a.localeCompare(b));
  complexityEntries.sort(([a], [b]) => a.localeCompare(b));

  return {
    maxFileLines,
    maxFunctionComplexity,
    fileLineCeilings: Object.fromEntries(fileEntries),
    complexityCeilings: Object.fromEntries(complexityEntries),
  };
}

export function mergeBaseline(
  existing: Partial<SourceQualityPolicy>,
  metrics: readonly FileMetric[],
  scopedFiles?: ReadonlySet<string>,
): SourceQualityPolicy {
  const maxFileLines = existing.maxFileLines ?? 500;
  const maxFunctionComplexity = existing.maxFunctionComplexity ?? 25;
  const next = buildBaseline(metrics, maxFileLines, maxFunctionComplexity);
  if (!scopedFiles) return next;

  const fileEntries = new Map<string, number>();
  for (const [file, ceiling] of Object.entries(
    existing.fileLineCeilings ?? {},
  )) {
    if (!scopedFiles.has(file)) fileEntries.set(file, ceiling);
  }
  for (const [file, ceiling] of Object.entries(next.fileLineCeilings)) {
    fileEntries.set(file, ceiling);
  }

  const complexityEntries = new Map<string, number>();
  for (const [key, ceiling] of Object.entries(
    existing.complexityCeilings ?? {},
  )) {
    const file = key.slice(0, key.indexOf(":"));
    if (!scopedFiles.has(file)) complexityEntries.set(key, ceiling);
  }
  for (const [key, ceiling] of Object.entries(next.complexityCeilings)) {
    complexityEntries.set(key, ceiling);
  }

  return {
    maxFileLines,
    maxFunctionComplexity,
    fileLineCeilings: Object.fromEntries(
      [...fileEntries.entries()].sort(([a], [b]) => a.localeCompare(b)),
    ),
    complexityCeilings: Object.fromEntries(
      [...complexityEntries.entries()].sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
}

function parseCliArgs(argv: readonly string[]): {
  repoRoot: string;
  isWriteBaseline: boolean;
  files: string[] | null;
} {
  let repoRoot = resolve(import.meta.dirname, "..");
  let isWriteBaseline = false;
  let files: string[] | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--repo" && argv[i + 1]) {
      repoRoot = resolve(argv[i + 1]!);
      i += 1;
    } else if (arg === "--write-baseline") {
      isWriteBaseline = true;
    } else if (arg === "--files") {
      files = [];
      for (let j = i + 1; j < argv.length; j += 1) {
        const next = argv[j]!;
        if (next.startsWith("--")) break;
        files.push(normalizeRepoPath(next));
        i = j;
      }
    }
  }
  return { repoRoot, isWriteBaseline, files };
}

function runCli(): void {
  const startedAt = performance.now();
  const { repoRoot, isWriteBaseline, files } = parseCliArgs(
    process.argv.slice(2),
  );
  const policyPath = join(repoRoot, POLICY_REL_PATH);

  if (files !== null && files.length === 0) {
    process.stderr.write(
      "source-quality: --files requires at least one file path\n",
    );
    process.exit(1);
  }

  const targetFiles = files
    ? files
        .filter(
          (f) => isProductionSourceFile(f) && existsSync(join(repoRoot, f)),
        )
        .sort()
    : collectProductionFiles(repoRoot);

  if (files !== null && targetFiles.length === 0) {
    process.stderr.write(
      "source-quality: --files matched no existing production source files\n",
    );
    process.exit(1);
  }

  const metrics = targetFiles.map((relPath) =>
    inspectSourceFile(relPath, readFileSync(join(repoRoot, relPath), "utf8")),
  );

  if (isWriteBaseline) {
    const existing = existsSync(policyPath)
      ? (JSON.parse(
          readFileSync(policyPath, "utf8"),
        ) as Partial<SourceQualityPolicy>)
      : {};
    const scopedFiles = files ? new Set(files) : undefined;
    const baseline = mergeBaseline(existing, metrics, scopedFiles);
    writeFileSync(policyPath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
    const elapsedMs = Math.round(performance.now() - startedAt);
    console.log(
      `source-quality: wrote ${POLICY_REL_PATH} (${Object.keys(baseline.fileLineCeilings).length} oversized files, ${Object.keys(baseline.complexityCeilings).length} complex functions in ${elapsedMs}ms)`,
    );
    return;
  }

  if (!existsSync(policyPath)) {
    console.error(`source-quality: missing policy file ${POLICY_REL_PATH}`);
    process.exit(1);
  }
  const policy = JSON.parse(
    readFileSync(policyPath, "utf8"),
  ) as SourceQualityPolicy;
  const scopedFiles = files ? new Set(files) : undefined;
  const report = checkSourceQuality(metrics, policy, { scopedFiles });
  const elapsedMs = Math.round(performance.now() - startedAt);

  console.log(
    `source-quality: scanned ${report.filesScanned} files (${report.functionsScanned} functions, ${report.oversizedFiles} baseline oversized, ${report.complexFunctions} baseline complex) in ${elapsedMs}ms — ${report.issues.length} violations`,
  );
  if (report.issues.length > 0) {
    for (const issue of report.issues) {
      console.error(`  - ${issue}`);
    }
    process.exit(1);
  }
}

if (import.meta.main) {
  runCli();
}
