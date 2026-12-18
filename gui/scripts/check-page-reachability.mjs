#!/usr/bin/env bun
/**
 * Production module reachability gate for CI — fails if any production module
 * under gui/src/ is unreachable from the production frontend entry graph.
 * Test-only imports under gui/tests/ are intentionally excluded.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import {
  basename,
  dirname,
  extname,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import picomatch from "picomatch";
import { escapePath, globSync } from "tinyglobby";

const GUI_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SRC_ROOT = join(GUI_ROOT, "src");
const PAGES_ROOT = join(SRC_ROOT, "pages");

const ENTRY_POINTS = [
  join(SRC_ROOT, "main.tsx"),
  join(SRC_ROOT, "App.tsx"),
  join(SRC_ROOT, "app", "DashboardShell.tsx"),
  join(SRC_ROOT, "app", "RouteOutlet.tsx"),
];

/**
 * Intentional non-runtime modules kept under gui/src/ (e.g. React-free
 * registries imported by test helpers). Paths are POSIX-normalized relative to
 * GUI_ROOT.
 */
const NON_RUNTIME_ALLOWLIST = new Set(["src/i18n/dicts.ts"]);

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
  let targetBase;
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

function globSafePath(filePath) {
  return escapePath(toPosixPath(filePath));
}

function resolveAbsoluteImportGlobPattern(fromFile, pattern) {
  if (pattern.startsWith("/")) {
    return posix.join(globSafePath(GUI_ROOT), pattern.slice(1));
  }
  const importerDir = globSafePath(dirname(fromFile));
  if (pattern.startsWith("./")) {
    return posix.join(importerDir, pattern.slice(2));
  }
  if (pattern.startsWith("../")) {
    return posix.join(importerDir, pattern);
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
  const scanPatterns = [];
  for (const rawPattern of rawPatterns) {
    const negated = rawPattern.startsWith("!");
    const pattern = negated ? rawPattern.slice(1) : rawPattern;
    if (/[{}[\]()]|\\/.test(pattern)) {
      throw new Error(`unsupported glob syntax in ${rawPattern}`);
    }
    const absolutePattern = resolveAbsoluteImportGlobPattern(filePath, pattern);
    const targetPrefix = negated ? "!" : "";
    scanPatterns.push(targetPrefix + absolutePattern);
    const target = targetPrefix + absolutePattern;
    if (negated) negative.push(target);
    else positive.push(target);
  }
  return {
    patterns: [...positive, ...negative],
    scanPatterns,
  };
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

function parseTypeScriptModule(filePath) {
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
  return sourceFile;
}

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
  return node.exportClause.elements.some((specifier) => !specifier.isTypeOnly);
}

function hasDeclareModifier(node) {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some(
    (modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword,
  );
}

function isTypeOnlyStatement(statement) {
  if (ts.isImportDeclaration(statement)) {
    return !importHasRuntimeBinding(statement);
  }
  if (ts.isExportDeclaration(statement)) {
    return !exportHasRuntimeBinding(statement);
  }
  if (ts.isImportEqualsDeclaration(statement)) {
    if (statement.isTypeOnly) return true;
    // Internal aliases (`import X = Namespace.Member`) are erased; only
    // `require(...)` import-equals edges reference another runtime module.
    return !ts.isExternalModuleReference(statement.moduleReference);
  }
  if (
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    statement.kind === ts.SyntaxKind.EmptyStatement
  ) {
    return true;
  }
  return hasDeclareModifier(statement);
}

function moduleIsTypeOnly(filePath) {
  return parseTypeScriptModule(filePath).statements.every((statement) =>
    isTypeOnlyStatement(statement),
  );
}

function extractSpecifiers(filePath) {
  const sourceFile = parseTypeScriptModule(filePath);
  const specifiers = [];
  const typeSpecifiers = [];
  const importMetaGlobs = [];

  function visit(node) {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      if (importHasRuntimeBinding(node)) {
        specifiers.push(node.moduleSpecifier.text);
      } else {
        typeSpecifiers.push(node.moduleSpecifier.text);
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      if (exportHasRuntimeBinding(node)) {
        specifiers.push(node.moduleSpecifier.text);
      } else {
        typeSpecifiers.push(node.moduleSpecifier.text);
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      if (node.isTypeOnly) {
        typeSpecifiers.push(node.moduleReference.expression.text);
      } else {
        specifiers.push(node.moduleReference.expression.text);
      }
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
  return { specifiers, typeSpecifiers, importMetaGlobs };
}

function isNonProductionModule(filePath) {
  if (filePath.split(sep).includes("__tests__")) return true;
  if (/\.(test|spec|stories)\.[cm]?[jt]sx?$/.test(basename(filePath))) {
    return true;
  }
  return NON_RUNTIME_ALLOWLIST.has(toPosixPath(relative(GUI_ROOT, filePath)));
}

function walkProductionModules(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const fullPath = join(dir, name);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      walkProductionModules(fullPath, out);
    } else if (isCodeModule(fullPath) && !isNonProductionModule(fullPath)) {
      out.push(fullPath);
    }
  }
  return out;
}

function commonBaseForPositiveGlobs(patterns) {
  const bases = patterns
    .filter((pattern) => !pattern.startsWith("!"))
    .map((pattern) => {
      let { base } = picomatch.scan(pattern);
      if (posix.basename(base).includes(".")) base = posix.dirname(base);
      return base;
    });
  if (bases.length === 0) return null;

  let commonAncestor = "";
  const firstSegments = bases[0].split("/");
  for (let index = 0; index < firstSegments.length; index += 1) {
    const candidate = firstSegments.slice(0, index + 1).join("/");
    if (
      bases.every(
        (base) => base === candidate || base.startsWith(`${candidate}/`),
      )
    ) {
      commonAncestor = candidate;
    } else {
      break;
    }
  }
  return commonAncestor || "/";
}

function modulesMatchedByImportMetaGlob(glob) {
  return new Set(
    globSync(glob.patterns, {
      absolute: true,
      cwd: commonBaseForPositiveGlobs(glob.scanPatterns) ?? GUI_ROOT,
      dot: false,
      expandDirectories: false,
      caseSensitiveMatch: true,
      ignore: ["**/node_modules/**"],
      extglob: false,
    }).map((filePath) => resolve(filePath)),
  );
}

function collectReachableModules(entryPoints) {
  const runtimeReachable = new Set();
  const typeReachable = new Set();
  const runtimeQueue = [];
  const typeQueue = [];

  for (const entry of entryPoints) {
    if (!isFile(entry)) {
      throw new Error(
        `Missing production entry point: ${relative(GUI_ROOT, entry)}`,
      );
    }
    if (!runtimeReachable.has(entry)) {
      runtimeReachable.add(entry);
      runtimeQueue.push(entry);
    }
  }

  while (runtimeQueue.length > 0) {
    const current = runtimeQueue.shift();
    const references = extractSpecifiers(current);
    for (const specifier of references.specifiers) {
      const target = resolveModuleSpecifier(current, specifier);
      if (target && !runtimeReachable.has(target)) {
        runtimeReachable.add(target);
        runtimeQueue.push(target);
      }
    }
    for (const specifier of references.typeSpecifiers) {
      const target = resolveModuleSpecifier(current, specifier);
      if (target && !typeReachable.has(target)) {
        typeReachable.add(target);
        typeQueue.push(target);
      }
    }
    for (const glob of references.importMetaGlobs) {
      for (const target of modulesMatchedByImportMetaGlob(glob)) {
        if (
          isCodeModule(target) &&
          !isNonProductionModule(target) &&
          !runtimeReachable.has(target)
        ) {
          runtimeReachable.add(target);
          runtimeQueue.push(target);
        }
      }
    }
  }

  while (typeQueue.length > 0) {
    const current = typeQueue.shift();
    const references = extractSpecifiers(current);
    for (const specifier of references.typeSpecifiers) {
      const target = resolveModuleSpecifier(current, specifier);
      if (target && !typeReachable.has(target)) {
        typeReachable.add(target);
        typeQueue.push(target);
      }
    }
  }

  return { runtimeReachable, typeReachable };
}

function isPageModule(filePath) {
  return filePath.startsWith(`${PAGES_ROOT}${sep}`);
}

const { runtimeReachable, typeReachable } =
  collectReachableModules(ENTRY_POINTS);
const allReachable = new Set([...runtimeReachable, ...typeReachable]);
const srcModules = walkProductionModules(SRC_ROOT).sort();
function isReachableProductionModule(filePath) {
  if (runtimeReachable.has(filePath)) return true;
  if (!typeReachable.has(filePath)) return false;
  // Type-only imports erase their target at runtime. They satisfy this gate
  // only for modules that are themselves erased type contracts; a runtime
  // export or side effect must still be reachable through a runtime import.
  return moduleIsTypeOnly(filePath);
}

const unreachable = srcModules.filter((filePath) =>
  isPageModule(filePath)
    ? !runtimeReachable.has(filePath)
    : !isReachableProductionModule(filePath),
);

console.log("GUI src reachability check");
console.log(`  entry points: ${ENTRY_POINTS.length}`);
console.log(`  reachable src/ modules: ${allReachable.size}`);
console.log(`  production src/ modules: ${srcModules.length}`);

if (unreachable.length > 0) {
  console.error("\nFAIL — unreachable modules under gui/src/:");
  for (const filePath of unreachable) {
    console.error(`  ${toPosixPath(relative(GUI_ROOT, filePath))}`);
  }
  process.exit(1);
}

console.log(
  "\nPASS — all production modules under src/ are reachable from production entry points",
);
