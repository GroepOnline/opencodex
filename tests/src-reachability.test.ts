import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import {
  basename,
  dirname,
  extname,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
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

function isFile(filePath: string): boolean {
  return existsSync(filePath) && statSync(filePath).isFile();
}

function isDeclarationFile(filePath: string): boolean {
  return /\.d\.[cm]?ts$/.test(filePath);
}

function isTestFile(filePath: string): boolean {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(basename(filePath));
}

function isCodeModule(filePath: string): boolean {
  if (isDeclarationFile(filePath)) return false;
  return CODE_EXTENSIONS.includes(extname(filePath));
}

function walkCodeModules(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const fullPath = join(dir, name);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      walkCodeModules(fullPath, out);
    } else if (isCodeModule(fullPath)) {
      out.push(fullPath);
    }
  }
  return out;
}

function resolveCandidate(basePath: string): string | null {
  if (isFile(basePath)) return basePath;
  const extension = extname(basePath);
  const stem = extension ? basePath.slice(0, -extension.length) : basePath;
  if (extension === ".js" || extension === ".jsx") {
    for (const alias of [`${stem}.ts`, `${stem}.tsx`]) {
      if (isFile(alias)) return alias;
    }
  } else if (extension === ".mjs") {
    const alias = `${stem}.mts`;
    if (isFile(alias)) return alias;
  } else if (extension === ".cjs") {
    const alias = `${stem}.cts`;
    if (isFile(alias)) return alias;
  }
  for (const ext of CODE_EXTENSIONS) {
    const withExt = `${basePath}${ext}`;
    if (isFile(withExt)) return withExt;
  }
  for (const ext of CODE_EXTENSIONS) {
    const indexPath = join(basePath, `index${ext}`);
    if (isFile(indexPath)) return indexPath;
  }
  return null;
}

function parseSourceFile(filePath: string): ts.SourceFile {
  const sourceText = readFileSync(filePath, "utf8");
  const extension = extname(filePath);
  const scriptKind = [".tsx", ".jsx", ".js", ".mjs", ".cjs"].includes(extension)
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  return ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    scriptKind,
  );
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

function extractRelativeSpecifiers(filePath: string): string[] {
  const sourceFile = parseSourceFile(filePath);
  const specifiers: string[] = [];

  function record(specifier: string): void {
    if (specifier.startsWith(".")) {
      specifiers.push(specifier);
    }
  }

  function visit(node: ts.Node): void {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      record(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      record(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      record(node.arguments[0].text);
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      record(node.arguments[0].text);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      record(node.argument.literal.text);
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "URL" &&
      node.arguments &&
      node.arguments.length >= 2 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      isImportMetaUrl(node.arguments[1])
    ) {
      record(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

/**
 * Returns true if `filePath` is a pure TypeScript module-augmentation file
 * (e.g. `declare module "../types" { ... } export {};`) that augments at least
 * one already-reachable module and emits no runtime code.
 */
function isReachableTypeAugmentation(
  filePath: string,
  reachable: Set<string>,
): boolean {
  const sourceFile = parseSourceFile(filePath);
  const augmentedTargets: string[] = [];

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause?.isTypeOnly) {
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
    if (
      ts.isModuleDeclaration(stmt) &&
      ts.isStringLiteral(stmt.name) &&
      stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)
    ) {
      const target = resolveCandidate(
        resolve(dirname(filePath), stmt.name.text),
      );
      if (target) augmentedTargets.push(target);
      continue;
    }
    return false;
  }

  return (
    augmentedTargets.length > 0 &&
    augmentedTargets.every((target) => reachable.has(target))
  );
}

function collectReachableModules(entryPoints: string[]): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [];

  for (const entry of entryPoints) {
    if (!isFile(entry)) {
      throw new Error(
        `Missing production entrypoint: ${relative(REPO_ROOT, entry)}`,
      );
    }
    if (!visited.has(entry)) {
      visited.add(entry);
      queue.push(entry);
    }
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const specifier of extractRelativeSpecifiers(current)) {
      const target = resolveCandidate(resolve(dirname(current), specifier));
      if (target && isCodeModule(target) && !visited.has(target)) {
        visited.add(target);
        queue.push(target);
      }
    }
  }

  return visited;
}

describe("src/ production reachability", () => {
  test("every runtime module under src/ is reachable from production entrypoints", () => {
    const entryPoints = [
      join(SRC_ROOT, "index.ts"),
      join(SRC_ROOT, "cli", "index.ts"),
      join(SRC_ROOT, "cli.ts"),
      ...walkCodeModules(join(REPO_ROOT, "bin")),
      ...walkCodeModules(join(REPO_ROOT, "scripts")),
      ...walkCodeModules(join(REPO_ROOT, "gui", "src")).filter(
        (filePath) => !isTestFile(filePath),
      ),
    ];

    const reachable = collectReachableModules(entryPoints);
    const srcModules = walkCodeModules(SRC_ROOT)
      .filter((filePath) => !isTestFile(filePath))
      .sort();

    const unreachable = srcModules
      .filter(
        (filePath) =>
          !reachable.has(filePath) &&
          !isReachableTypeAugmentation(filePath, reachable),
      )
      .map((filePath) => relative(REPO_ROOT, filePath).split(sep).join("/"));

    expect(unreachable).toEqual([]);
  });
});
