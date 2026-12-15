#!/usr/bin/env bun
/**
 * Production page reachability gate for CI — fails if any module under
 * gui/src/pages/ is unreachable from the production frontend entry graph.
 * Test-only imports under gui/tests/ are intentionally excluded.
 */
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

function typescriptAliasesForJavaScriptSpecifier(basePath) {
  const extension = extname(basePath);
  const stem = basePath.slice(0, -extension.length);
  if (extension === ".js" || extension === ".jsx") {
    return [`${stem}.ts`, `${stem}.tsx`];
  }
  if (extension === ".mjs") return [`${stem}.mts`];
  if (extension === ".cjs") return [`${stem}.cts`];
  return [];
}

function resolveCandidate(basePath) {
  if (isFile(basePath)) return basePath;
  for (const alias of typescriptAliasesForJavaScriptSpecifier(basePath)) {
    if (isFile(alias)) return alias;
  }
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

function toPosixPath(filePath) {
  return filePath.split(sep).join("/");
}

function escapeRegExp(char) {
  return char.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&");
}

function globSegmentToRegExp(segment) {
  let source = "";
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index];
    if (char === "*") {
      const atSegmentStart = index === 0;
      while (segment[index + 1] === "*") index += 1;
      source += atSegmentStart ? "(?!\\.)[^/]*" : "[^/]*";
    } else if (char === "?") {
      source += index === 0 ? "(?!\\.)[^/]" : "[^/]";
    } else {
      source += escapeRegExp(char);
    }
  }
  return new RegExp(`^${source}$`);
}

function globPatternToMatcher(pattern) {
  if (/[{}[\]()]|\\/.test(pattern)) {
    throw new Error(`unsupported glob syntax in ${pattern}`);
  }
  const segments = pattern.split("/").map((segment) => {
    if (segment === "**") return { globstar: true };
    return {
      globstar: false,
      hiddenBoundary: segment.startsWith("."),
      regex: globSegmentToRegExp(segment),
    };
  });

  function matchSegments(patternIndex, pathIndex, pathSegments) {
    if (patternIndex === segments.length) {
      return pathIndex === pathSegments.length;
    }
    const segment = segments[patternIndex];
    if (!segment.globstar) {
      return (
        pathIndex < pathSegments.length &&
        segment.regex.test(pathSegments[pathIndex]) &&
        matchSegments(patternIndex + 1, pathIndex + 1, pathSegments)
      );
    }
    const minimumConsumedEnd =
      patternIndex === segments.length - 1 ? pathIndex + 1 : pathIndex;
    for (
      let consumedEnd = minimumConsumedEnd;
      consumedEnd <= pathSegments.length;
      consumedEnd += 1
    ) {
      let consumesDotEntry = false;
      for (let index = pathIndex; index < consumedEnd; index += 1) {
        if (pathSegments[index].startsWith(".")) {
          consumesDotEntry = true;
          break;
        }
      }
      const nextSegment = segments[patternIndex + 1];
      const zeroWidthHiddenDirectory =
        consumedEnd === pathIndex &&
        nextSegment &&
        !nextSegment.globstar &&
        nextSegment.hiddenBoundary &&
        patternIndex + 1 < segments.length - 1;
      if (
        !consumesDotEntry &&
        !zeroWidthHiddenDirectory &&
        matchSegments(patternIndex + 1, consumedEnd, pathSegments)
      ) {
        return true;
      }
    }
    return false;
  }

  return {
    test(filePath) {
      return matchSegments(0, 0, filePath.split("/"));
    },
  };
}

function resolveGlobBasePattern(fromFile, pattern) {
  if (pattern.startsWith("/")) {
    return resolve(GUI_ROOT, pattern.slice(1));
  }
  if (pattern.startsWith(".")) {
    return resolve(dirname(fromFile), pattern);
  }
  throw new Error(
    `unsupported non-relative import.meta.glob pattern ${pattern}`,
  );
}

function extractGlobPatterns(node, sourceFile, filePath) {
  const firstArgument = node.arguments[0];
  const rawPatterns = [];
  if (!firstArgument) return rawPatterns;
  if (node.arguments.length > 1) {
    const optionsArgument = node.arguments[1];
    const position = ts.getLineAndCharacterOfPosition(
      sourceFile,
      optionsArgument.getStart(sourceFile),
    );
    throw new Error(
      `Unsupported import.meta.glob options in ${relative(GUI_ROOT, filePath)}:${position.line + 1}:${position.character + 1}`,
    );
  }
  if (ts.isStringLiteralLike(firstArgument)) {
    rawPatterns.push(firstArgument.text);
  } else if (
    ts.isArrayLiteralExpression(firstArgument) &&
    firstArgument.elements.every((element) => ts.isStringLiteralLike(element))
  ) {
    rawPatterns.push(...firstArgument.elements.map((element) => element.text));
  } else {
    const position = ts.getLineAndCharacterOfPosition(
      sourceFile,
      firstArgument.getStart(sourceFile),
    );
    throw new Error(
      `Unsupported non-literal import.meta.glob pattern in ${relative(GUI_ROOT, filePath)}:${position.line + 1}:${position.character + 1}`,
    );
  }

  const positive = [];
  const negative = [];
  for (const rawPattern of rawPatterns) {
    const negated = rawPattern.startsWith("!");
    const pattern = negated ? rawPattern.slice(1) : rawPattern;
    const target = {
      regex: globPatternToMatcher(
        toPosixPath(resolveGlobBasePattern(filePath, pattern)),
      ),
      rawPattern,
    };
    if (negated) negative.push(target);
    else positive.push(target);
  }
  return { positive, negative };
}

function isImportMetaGlobCall(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "glob" &&
    ts.isMetaProperty(node.expression.expression) &&
    node.expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.expression.expression.name.text === "meta"
  );
}

function extractSpecifiers(filePath) {
  const sourceText = readFileSync(filePath, "utf8");
  const extension = extname(filePath);
  const scriptKind = [".tsx", ".jsx", ".js", ".mjs", ".cjs"].includes(extension)
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    scriptKind,
  );
  const parseDiagnostics = sourceFile.parseDiagnostics ?? [];
  if (parseDiagnostics.length > 0) {
    const first = parseDiagnostics[0];
    const position = ts.getLineAndCharacterOfPosition(
      sourceFile,
      first.start ?? 0,
    );
    throw new Error(
      `Could not parse ${relative(GUI_ROOT, filePath)}:${position.line + 1}:${position.character + 1}: ${ts.flattenDiagnosticMessageText(first.messageText, " ")}`,
    );
  }
  const specifiers = [];
  const importMetaGlobs = [];

  function importHasRuntimeBinding(node) {
    const clause = node.importClause;
    if (!clause) return true; // side-effect import
    if (clause.isTypeOnly) return false;
    if (clause.name) return true;
    if (!clause.namedBindings) return false;
    if (ts.isNamespaceImport(clause.namedBindings)) return true;
    return clause.namedBindings.elements.some(
      (specifier) => !specifier.isTypeOnly,
    );
  }

  function exportHasRuntimeBinding(node) {
    if (node.isTypeOnly) return false;
    if (!node.exportClause) return true; // export * from
    if (ts.isNamespaceExport(node.exportClause)) return true;
    return node.exportClause.elements.some(
      (specifier) => !specifier.isTypeOnly,
    );
  }

  function visit(node) {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      importHasRuntimeBinding(node)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      exportHasRuntimeBinding(node)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (isImportMetaGlobCall(node)) {
      importMetaGlobs.push(extractGlobPatterns(node, sourceFile, filePath));
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0
    ) {
      const firstArgument = node.arguments[0];
      if (ts.isStringLiteralLike(firstArgument)) {
        specifiers.push(firstArgument.text);
      } else {
        const position = ts.getLineAndCharacterOfPosition(
          sourceFile,
          firstArgument.getStart(sourceFile),
        );
        throw new Error(
          `Unsupported non-literal dynamic import in ${relative(GUI_ROOT, filePath)}:${position.line + 1}:${position.character + 1}`,
        );
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { specifiers, importMetaGlobs };
}

function isNonProductionPageModule(filePath) {
  if (filePath.split(sep).includes("__tests__")) return true;
  return /\.(test|spec|stories)\.[cm]?[jt]sx?$/.test(basename(filePath));
}

function walkPageModules(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const fullPath = join(dir, name);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      walkPageModules(fullPath, out);
    } else if (isCodeModule(fullPath) && !isNonProductionPageModule(fullPath)) {
      out.push(fullPath);
    }
  }
  return out;
}

function walkSourceModules(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const fullPath = join(dir, name);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      walkSourceModules(fullPath, out);
    } else if (isCodeModule(fullPath)) {
      out.push(fullPath);
    }
  }
  return out;
}

function modulesMatchedByImportMetaGlob(glob, sourceModules) {
  const positiveMatches = new Set();
  for (const target of glob.positive) {
    for (const filePath of sourceModules) {
      if (toPosixPath(filePath).split("/").includes("node_modules")) continue;
      if (target.regex.test(toPosixPath(filePath)))
        positiveMatches.add(filePath);
    }
  }
  for (const target of glob.negative) {
    for (const filePath of [...positiveMatches]) {
      if (target.regex.test(toPosixPath(filePath)))
        positiveMatches.delete(filePath);
    }
  }
  return positiveMatches;
}

function collectReachableModules(entryPoints) {
  const visited = new Set();
  const queue = [];
  const sourceModules = walkSourceModules(SRC_ROOT);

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
    const references = extractSpecifiers(current);
    for (const specifier of references.specifiers) {
      const target = resolveModuleSpecifier(current, specifier);
      if (target && !visited.has(target)) {
        visited.add(target);
        queue.push(target);
      }
    }
    for (const glob of references.importMetaGlobs) {
      for (const target of modulesMatchedByImportMetaGlob(
        glob,
        sourceModules,
      )) {
        if (!visited.has(target)) {
          visited.add(target);
          queue.push(target);
        }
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
