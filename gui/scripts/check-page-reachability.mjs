#!/usr/bin/env bun
/**
 * Production page reachability gate for CI — fails if any module under
 * gui/src/pages/ is unreachable from the production frontend entry graph.
 * Test-only imports under gui/tests/ are intentionally excluded.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const GUI_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SRC_ROOT = join(GUI_ROOT, "src");
const PAGES_ROOT = join(SRC_ROOT, "pages");

const ENTRY_POINTS = [
  join(SRC_ROOT, "App.tsx"),
  join(SRC_ROOT, "app", "DashboardShell.tsx"),
  join(SRC_ROOT, "app", "RouteOutlet.tsx"),
];

const MODULE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];

function isCodeModule(filePath) {
  if (filePath.endsWith(".d.ts")) return false;
  return MODULE_EXTENSIONS.includes(extname(filePath));
}

function isFile(filePath) {
  return existsSync(filePath) && statSync(filePath).isFile();
}

function resolveCandidate(basePath) {
  if (isFile(basePath)) return basePath;
  for (const ext of MODULE_EXTENSIONS) {
    const withExt = `${basePath}${ext}`;
    if (isFile(withExt)) return withExt;
  }
  for (const ext of MODULE_EXTENSIONS) {
    const indexPath = join(basePath, `index${ext}`);
    if (isFile(indexPath)) return indexPath;
  }
  return null;
}

function resolveModuleSpecifier(fromFile, specifier) {
  let targetBase = null;
  if (specifier.startsWith("@/")) {
    targetBase = resolve(SRC_ROOT, specifier.slice(2));
  } else if (specifier.startsWith(".")) {
    targetBase = resolve(dirname(fromFile), specifier);
  } else {
    return null;
  }

  const resolved = resolveCandidate(targetBase);
  if (!resolved) return null;
  if (!resolved.startsWith(`${SRC_ROOT}${sep}`)) return null;
  return isCodeModule(resolved) ? resolved : null;
}

function extractSpecifiers(filePath) {
  const sourceText = readFileSync(filePath, "utf8");
  const scriptKind =
    filePath.endsWith(".tsx") || filePath.endsWith(".jsx")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    scriptKind,
  );
  const specifiers = [];

  function visit(node) {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

function walkPageModules(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const fullPath = join(dir, name);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      walkPageModules(fullPath, out);
    } else if (isCodeModule(fullPath)) {
      out.push(fullPath);
    }
  }
  return out;
}

function collectReachableModules(entryPoints) {
  const visited = new Set();
  const queue = [];

  for (const entry of entryPoints) {
    if (!isFile(entry)) {
      throw new Error(
        `Missing production entry point: ${relative(GUI_ROOT, entry)}`,
      );
    }
    if (!visited.has(entry)) {
      visited.add(entry);
      queue.push(entry);
    }
  }

  while (queue.length > 0) {
    const current = queue.shift();
    for (const specifier of extractSpecifiers(current)) {
      const target = resolveModuleSpecifier(current, specifier);
      if (target && !visited.has(target)) {
        visited.add(target);
        queue.push(target);
      }
    }
  }

  return visited;
}

const reachable = collectReachableModules(ENTRY_POINTS);
const pageModules = walkPageModules(PAGES_ROOT).sort();
const unreachable = pageModules.filter((filePath) => !reachable.has(filePath));

console.log("GUI page reachability check");
console.log(`  entry points: ${ENTRY_POINTS.length}`);
console.log(`  reachable src/ modules: ${reachable.size}`);
console.log(`  src/pages/ modules: ${pageModules.length}`);

if (unreachable.length > 0) {
  console.error("\nFAIL — unreachable modules under gui/src/pages/:");
  for (const filePath of unreachable) {
    console.error(`  ${relative(GUI_ROOT, filePath).split(sep).join("/")}`);
  }
  process.exit(1);
}

console.log(
  "\nPASS — all modules under src/pages/ are reachable from production entry points",
);
