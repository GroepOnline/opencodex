/**
 * Fast, scoped TypeScript AST guard for unused imports in `src/`.
 *
 * Always checks the three cleaned subsystems (`src/codex/catalog/`,
 * `src/server/management/`, `src/server/responses/`, and
 * `src/server/management-api.ts`) plus any newly changed `src/` TypeScript
 * files relative to the base branch (or in the local working tree).
 *
 * Pass explicit file paths as CLI arguments to check only those files.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

export interface UnusedImportFinding {
  file: string;
  line: number;
  column: number;
  symbol: string;
  moduleSpecifier: string;
  statementDead: boolean;
}

export const PROTECTED_DIRECTORIES = [
  "src/codex/catalog",
  "src/server/management",
  "src/server/responses",
] as const;

export const PROTECTED_FILES = ["src/server/management-api.ts"] as const;

/**
 * Pre-existing untouched files in the protected directories that still hold
 * legacy unused imports. They are skipped unless modified in the current diff.
 */
export const LEGACY_UNTOUCHED_ALLOWLIST = new Set<string>([
  "src/server/management/oauth-account-routes.ts",
  "src/server/responses/core.ts",
]);

function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function isTsSourceFile(relPath: string): boolean {
  return (
    (relPath.endsWith(".ts") || relPath.endsWith(".tsx")) &&
    !relPath.endsWith(".d.ts")
  );
}

function isReferenceIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;

  let cur: ts.Node | undefined = node;
  while (cur) {
    if (ts.isImportDeclaration(cur)) return false;
    cur = cur.parent;
  }

  if (ts.isExportSpecifier(parent)) {
    const exportDecl = parent.parent?.parent;
    if (
      exportDecl &&
      ts.isExportDeclaration(exportDecl) &&
      exportDecl.moduleSpecifier
    ) {
      // Direct re-export (`export { a as b } from "./other"`) does not reference local bindings.
      return false;
    }
    // Local re-export (`export { localName as exportedName }`): only the local name is a reference.
    if (parent.propertyName && parent.name === node) {
      return false;
    }
    return true;
  }

  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return false;
  }
  if (ts.isQualifiedName(parent) && parent.right === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isPropertySignature(parent) && parent.name === node) return false;
  if (ts.isMethodSignature(parent) && parent.name === node) return false;
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return false;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return false;
  if (ts.isGetAccessorDeclaration(parent) && parent.name === node) return false;
  if (ts.isSetAccessorDeclaration(parent) && parent.name === node) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  if (ts.isLabeledStatement(parent) && parent.label === node) return false;
  if (
    (ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) &&
    parent.label === node
  ) {
    return false;
  }
  if (ts.isParameter(parent) && parent.name === node) return false;
  if (ts.isVariableDeclaration(parent) && parent.name === node) return false;
  if (ts.isFunctionDeclaration(parent) && parent.name === node) return false;
  if (ts.isClassDeclaration(parent) && parent.name === node) return false;
  if (ts.isInterfaceDeclaration(parent) && parent.name === node) return false;
  if (ts.isTypeAliasDeclaration(parent) && parent.name === node) return false;
  if (ts.isTypeParameterDeclaration(parent) && parent.name === node) {
    return false;
  }
  if (ts.isEnumDeclaration(parent) && parent.name === node) return false;
  if (ts.isEnumMember(parent) && parent.name === node) return false;

  return true;
}

export function findUnusedImportsInSource(
  filePath: string,
  sourceText: string,
): UnusedImportFinding[] {
  const scriptKind = filePath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );

  const referenced = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && isReferenceIdentifier(node)) {
      referenced.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  const findings: UnusedImportFinding[] = [];
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause) continue;

    const moduleSpecifier = ts.isStringLiteral(stmt.moduleSpecifier)
      ? stmt.moduleSpecifier.text
      : stmt.moduleSpecifier.getText(sourceFile);

    const bindings: Array<{ name: string; node: ts.Identifier }> = [];
    if (stmt.importClause.name) {
      bindings.push({
        name: stmt.importClause.name.text,
        node: stmt.importClause.name,
      });
    }
    const namedBindings = stmt.importClause.namedBindings;
    if (namedBindings) {
      if (ts.isNamespaceImport(namedBindings)) {
        bindings.push({
          name: namedBindings.name.text,
          node: namedBindings.name,
        });
      } else if (ts.isNamedImports(namedBindings)) {
        for (const el of namedBindings.elements) {
          bindings.push({ name: el.name.text, node: el.name });
        }
      }
    }

    if (bindings.length === 0) continue;

    const unused = bindings.filter((b) => !referenced.has(b.name));
    if (unused.length === 0) continue;

    const statementDead = unused.length === bindings.length;
    for (const item of unused) {
      const pos = sourceFile.getLineAndCharacterOfPosition(
        item.node.getStart(sourceFile),
      );
      findings.push({
        file: toPosixPath(filePath),
        line: pos.line + 1,
        column: pos.character + 1,
        symbol: item.name,
        moduleSpecifier,
        statementDead,
      });
    }
  }

  return findings;
}

function walkTsFiles(repoRoot: string, relDir: string): string[] {
  const absDir = join(repoRoot, relDir);
  if (!existsSync(absDir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(absDir).sort()) {
    const absPath = join(absDir, entry);
    const relPath = toPosixPath(join(relDir, entry));
    const stat = statSync(absPath);
    if (stat.isDirectory()) {
      results.push(...walkTsFiles(repoRoot, relPath));
    } else if (stat.isFile() && isTsSourceFile(relPath)) {
      results.push(relPath);
    }
  }
  return results;
}

function runGitLines(repoRoot: string, args: string[]): string[] {
  try {
    const result = spawnSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
    });
    if (result.status !== 0) return [];
    return (result.stdout ?? "")
      .split(/\r?\n/)
      .map((line) => toPosixPath(line.trim()))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function hasGitRef(repoRoot: string, ref: string): boolean {
  try {
    const probe = spawnSync("git", ["rev-parse", "--verify", ref], {
      cwd: repoRoot,
      stdio: "ignore",
    });
    return probe.status === 0;
  } catch {
    return false;
  }
}

export function detectChangedSrcFiles(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (env.UNUSED_IMPORTS_FILES !== undefined) {
    return env.UNUSED_IMPORTS_FILES.split(/\r?\n/)
      .map((f) => toPosixPath(f.trim()))
      .filter((f) => f.startsWith("src/") && isTsSourceFile(f));
  }

  const changed = new Set<string>();
  const baseCandidates: string[] = [];
  if (env.GITHUB_BASE_REF) {
    baseCandidates.push(`origin/${env.GITHUB_BASE_REF}`, env.GITHUB_BASE_REF);
  }
  baseCandidates.push("origin/main", "main");

  const baseRef = baseCandidates.find((ref) => hasGitRef(repoRoot, ref));
  if (baseRef) {
    for (const file of runGitLines(repoRoot, [
      "diff",
      "--name-only",
      "--diff-filter=ACMR",
      `${baseRef}...HEAD`,
      "--",
      "src",
    ])) {
      changed.add(file);
    }
  }

  for (const file of runGitLines(repoRoot, [
    "diff",
    "--name-only",
    "--diff-filter=ACMR",
    "HEAD",
    "--",
    "src",
  ])) {
    changed.add(file);
  }

  for (const file of runGitLines(repoRoot, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "--",
    "src",
  ])) {
    changed.add(file);
  }

  return [...changed]
    .filter((f) => f.startsWith("src/") && isTsSourceFile(f))
    .sort();
}

export function collectScopedFiles(
  repoRoot: string,
  explicitArgs: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (explicitArgs.length > 0) {
    return explicitArgs
      .map((arg) => {
        const abs = resolve(repoRoot, arg);
        const rel = toPosixPath(relative(repoRoot, abs));
        return rel.startsWith("..") ? toPosixPath(arg) : rel;
      })
      .filter((rel) => existsSync(resolve(repoRoot, rel)))
      .sort();
  }

  const changedFiles = detectChangedSrcFiles(repoRoot, env);
  const changedSet = new Set(changedFiles);
  const scoped = new Set<string>();

  for (const dir of PROTECTED_DIRECTORIES) {
    for (const relPath of walkTsFiles(repoRoot, dir)) {
      if (LEGACY_UNTOUCHED_ALLOWLIST.has(relPath) && !changedSet.has(relPath)) {
        continue;
      }
      scoped.add(relPath);
    }
  }

  for (const relPath of PROTECTED_FILES) {
    if (existsSync(join(repoRoot, relPath))) {
      scoped.add(relPath);
    }
  }

  for (const relPath of changedFiles) {
    if (existsSync(join(repoRoot, relPath))) {
      scoped.add(relPath);
    }
  }

  return [...scoped].sort();
}

export function checkUnusedImports(
  repoRoot: string,
  explicitArgs: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): { checkedFiles: string[]; findings: UnusedImportFinding[] } {
  const checkedFiles = collectScopedFiles(repoRoot, explicitArgs, env);
  const findings: UnusedImportFinding[] = [];
  for (const relPath of checkedFiles) {
    const absPath = resolve(repoRoot, relPath);
    const sourceText = readFileSync(absPath, "utf8");
    findings.push(...findUnusedImportsInSource(relPath, sourceText));
  }
  return { checkedFiles, findings };
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dirname, "..");
  const explicitArgs = process.argv
    .slice(2)
    .filter((arg) => !arg.startsWith("-"));
  const { checkedFiles, findings } = checkUnusedImports(repoRoot, explicitArgs);

  if (findings.length > 0) {
    console.error(
      `unused-imports: found ${findings.length} unused imported symbol(s) across ${new Set(findings.map((f) => f.file)).size} file(s):`,
    );
    for (const f of findings) {
      const tag = f.statementDead ? "dead-import" : "unused-specifier";
      console.error(
        `  ${f.file}:${f.line}:${f.column} [${tag}] '${f.symbol}' from "${f.moduleSpecifier}"`,
      );
    }
    process.exit(1);
  }

  console.log(
    `unused-imports: PASS (${checkedFiles.length} scoped file(s) clean)`,
  );
}
