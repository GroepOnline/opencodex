import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SRC_ROOT = join(REPO_ROOT, "src");

const CODE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];
const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];
const DECLARATION_SUFFIXES = [".d.ts", ".d.mts", ".d.cts"];
const TEST_SUFFIXES = [".test.ts", ".test.tsx", ".spec.ts", ".spec.tsx"];

function isFile(filePath: string): boolean {
  return existsSync(filePath) && statSync(filePath).isFile();
}

function isDeclarationFile(fileName: string): boolean {
  return DECLARATION_SUFFIXES.some((suffix) => fileName.endsWith(suffix));
}

function isTestFile(fileName: string): boolean {
  return TEST_SUFFIXES.some((suffix) => fileName.endsWith(suffix));
}

function collectFiles(
  dir: string,
  extensions: string[],
  out: string[] = [],
): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      collectFiles(fullPath, extensions, out);
      continue;
    }
    if (!entry.isFile() || isDeclarationFile(entry.name)) continue;
    if (extensions.includes(extname(entry.name))) {
      out.push(fullPath);
    }
  }
  return out;
}

function resolveCandidate(basePath: string): string | null {
  if (isFile(basePath)) return basePath;
  const ext = extname(basePath);
  const stem = ext ? basePath.slice(0, -ext.length) : basePath;
  if (ext === ".js" || ext === ".jsx") {
    for (const alias of [`${stem}.ts`, `${stem}.tsx`]) {
      if (isFile(alias)) return alias;
    }
  } else if (ext === ".mjs" && isFile(`${stem}.mts`)) {
    return `${stem}.mts`;
  } else if (ext === ".cjs" && isFile(`${stem}.cts`)) {
    return `${stem}.cts`;
  }
  for (const candidateExt of CODE_EXTENSIONS) {
    const withExt = `${basePath}${candidateExt}`;
    if (isFile(withExt)) return withExt;
  }
  for (const candidateExt of CODE_EXTENSIONS) {
    const indexPath = join(basePath, `index${candidateExt}`);
    if (isFile(indexPath)) return indexPath;
  }
  return null;
}

function isImportMetaUrl(node: ts.Expression): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "url" &&
    ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.expression.name.text === "meta"
  );
}

function extractLocalSpecifiers(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const specifiers: string[] = [];

  function visit(node: ts.Node): void {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const first = node.arguments[0];
      const isDynamicImport =
        node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire =
        ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (
        (isDynamicImport || isRequire) &&
        first &&
        ts.isStringLiteralLike(first)
      ) {
        specifiers.push(first.text);
      }
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "URL" &&
      node.arguments &&
      node.arguments.length >= 2
    ) {
      const [first, second] = node.arguments;
      if (
        first &&
        second &&
        ts.isStringLiteralLike(first) &&
        isImportMetaUrl(second)
      ) {
        specifiers.push(first.text);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return specifiers;
}

function isAmbientModuleAugmentationOnly(filePath: string): boolean {
  const source = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  let hasDeclareModule = false;
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause?.isTypeOnly) {
      continue;
    }
    if (
      ts.isModuleDeclaration(stmt) &&
      ts.isStringLiteral(stmt.name) &&
      stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)
    ) {
      hasDeclareModule = true;
      continue;
    }
    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause) &&
      stmt.exportClause.elements.length === 0
    ) {
      continue;
    }
    return false;
  }
  return hasDeclareModule;
}

function findUnreachableSrcModules(): string[] {
  const entrypoints = [
    join(SRC_ROOT, "index.ts"),
    join(SRC_ROOT, "cli", "index.ts"),
    join(SRC_ROOT, "cli.ts"),
    ...collectFiles(join(REPO_ROOT, "bin"), CODE_EXTENSIONS),
    ...collectFiles(join(REPO_ROOT, "scripts"), CODE_EXTENSIONS),
    ...collectFiles(join(REPO_ROOT, "gui", "src"), CODE_EXTENSIONS),
  ];

  const visited = new Set<string>();
  const queue = [...entrypoints];

  while (queue.length > 0) {
    const current = queue.pop();
    if (!current || visited.has(current) || !isFile(current)) continue;
    visited.add(current);

    for (const specifier of extractLocalSpecifiers(current)) {
      if (!specifier.startsWith(".")) continue;
      const target = resolveCandidate(resolve(dirname(current), specifier));
      if (target && !visited.has(target)) {
        queue.push(target);
      }
    }
  }

  return collectFiles(SRC_ROOT, TS_EXTENSIONS)
    .filter((filePath) => {
      const name = filePath.split(sep).pop() ?? "";
      if (isTestFile(name)) return false;
      if (visited.has(filePath)) return false;
      return !isAmbientModuleAugmentationOnly(filePath);
    })
    .map((filePath) => relative(REPO_ROOT, filePath).split(sep).join("/"))
    .sort();
}

describe("src/ production module reachability", () => {
  test("every TypeScript production module under src/ is reachable from production entrypoints", () => {
    expect(findUnreachableSrcModules()).toEqual([]);
  });
});
