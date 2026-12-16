import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SRC_ROOT = join(REPO_ROOT, "src");
const GUI_ROOT = join(REPO_ROOT, "gui");
const GUI_SRC_ROOT = join(GUI_ROOT, "src");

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
      if (entry.name === "node_modules") continue;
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
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text);
    } else if (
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

interface TsPathMapping {
  baseDir: string;
  pattern: string;
  targets: string[];
}

function readTsconfigPathMappings(configPath: string): TsPathMapping[] {
  if (!existsSync(configPath)) return [];
  const parsed = ts.parseConfigFileTextToJson(
    configPath,
    readFileSync(configPath, "utf8"),
  ).config as
    | {
        compilerOptions?: {
          baseUrl?: unknown;
          paths?: unknown;
        };
      }
    | undefined;
  const compilerOptions = parsed?.compilerOptions;
  if (
    !compilerOptions ||
    !compilerOptions.paths ||
    typeof compilerOptions.paths !== "object" ||
    Array.isArray(compilerOptions.paths)
  ) {
    return [];
  }

  const configDir = dirname(configPath);
  const baseDir =
    typeof compilerOptions.baseUrl === "string"
      ? resolve(configDir, compilerOptions.baseUrl)
      : configDir;
  const mappings: TsPathMapping[] = [];
  for (const [pattern, rawTargets] of Object.entries(compilerOptions.paths)) {
    if (!Array.isArray(rawTargets)) continue;
    const targets = rawTargets.filter(
      (target): target is string => typeof target === "string",
    );
    if (targets.length > 0) {
      mappings.push({ baseDir, pattern, targets });
    }
  }
  return mappings;
}

const ROOT_PATH_MAPPINGS = readTsconfigPathMappings(
  join(REPO_ROOT, "tsconfig.json"),
);
const GUI_PATH_MAPPINGS = readTsconfigPathMappings(
  join(GUI_ROOT, "tsconfig.json"),
);

function pathMappingsForFile(filePath: string): TsPathMapping[] {
  return filePath.startsWith(`${GUI_ROOT}${sep}`)
    ? GUI_PATH_MAPPINGS
    : ROOT_PATH_MAPPINGS;
}

function matchPathPattern(pattern: string, specifier: string): string | null {
  const starIndex = pattern.indexOf("*");
  if (starIndex === -1) return pattern === specifier ? "" : null;
  const prefix = pattern.slice(0, starIndex);
  const suffix = pattern.slice(starIndex + 1);
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) {
    return null;
  }
  const matched = specifier.slice(
    prefix.length,
    specifier.length - suffix.length,
  );
  return specifier.length >= prefix.length + suffix.length ? matched : null;
}

function resolveTsconfigPathSpecifier(
  filePath: string,
  specifier: string,
): string | null {
  for (const mapping of pathMappingsForFile(filePath)) {
    const matched = matchPathPattern(mapping.pattern, specifier);
    if (matched === null) continue;
    for (const target of mapping.targets) {
      const substituted = target.replaceAll("*", matched);
      const resolved = resolveCandidate(resolve(mapping.baseDir, substituted));
      if (resolved) return resolved;
    }
  }
  return null;
}

function packageExportTarget(exportValue: unknown): string | null {
  if (typeof exportValue === "string") return exportValue;
  if (
    !exportValue ||
    typeof exportValue !== "object" ||
    Array.isArray(exportValue)
  ) {
    return null;
  }
  const conditions = exportValue as Record<string, unknown>;
  for (const condition of ["bun", "import", "default"]) {
    const nested = packageExportTarget(conditions[condition]);
    if (nested) return nested;
  }
  return null;
}

function resolvePackageSelfReference(specifier: string): string | null {
  const packageJsonPath = join(REPO_ROOT, "package.json");
  if (!existsSync(packageJsonPath)) return null;
  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
    name?: unknown;
    exports?: unknown;
  };
  if (typeof packageJson.name !== "string") return null;
  const packageName = packageJson.name;
  const isRoot = specifier === packageName;
  const isSubpath = specifier.startsWith(`${packageName}/`);
  if (!isRoot && !isSubpath) return null;
  if (!packageJson.exports || typeof packageJson.exports !== "object") {
    return null;
  }
  const exportsMap = packageJson.exports as Record<string, unknown>;
  const subpath = isRoot ? "." : `./${specifier.slice(packageName.length + 1)}`;
  const target = packageExportTarget(exportsMap[subpath]);
  if (!target || !target.startsWith("./")) return null;
  return resolveCandidate(resolve(REPO_ROOT, target));
}

function resolveImportTarget(
  filePath: string,
  specifier: string,
): string | null {
  if (specifier.startsWith(".")) {
    return resolveCandidate(resolve(dirname(filePath), specifier));
  }
  return (
    resolveTsconfigPathSpecifier(filePath, specifier) ??
    resolvePackageSelfReference(specifier)
  );
}

function findUnreachableSrcModules(): string[] {
  const entrypoints = [
    join(SRC_ROOT, "index.ts"),
    join(SRC_ROOT, "cli", "index.ts"),
    join(SRC_ROOT, "cli.ts"),
    ...collectFiles(join(REPO_ROOT, "bin"), CODE_EXTENSIONS),
    ...collectFiles(join(REPO_ROOT, "scripts"), CODE_EXTENSIONS),
    ...collectFiles(GUI_SRC_ROOT, CODE_EXTENSIONS),
  ];

  const visited = new Set<string>();
  const queue = [...entrypoints];

  while (queue.length > 0) {
    const current = queue.pop();
    if (!current || visited.has(current) || !isFile(current)) continue;
    visited.add(current);

    for (const specifier of extractLocalSpecifiers(current)) {
      const target = resolveImportTarget(current, specifier);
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

  test("collectFiles does not treat nested dist directories as build output", () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "ocx-reachability-dist-"));
    try {
      mkdirSync(join(fixtureRoot, "dist"), { recursive: true });
      mkdirSync(join(fixtureRoot, "node_modules"), { recursive: true });
      writeFileSync(join(fixtureRoot, "dist", "orphan.ts"), "export {};\n");
      writeFileSync(
        join(fixtureRoot, "node_modules", "ignored.ts"),
        "export {};\n",
      );

      const files = collectFiles(fixtureRoot, TS_EXTENSIONS);
      expect(files).toContain(join(fixtureRoot, "dist", "orphan.ts"));
      expect(files).not.toContain(
        join(fixtureRoot, "node_modules", "ignored.ts"),
      );
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  test("extractLocalSpecifiers follows TypeScript import-equals requires", () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "ocx-reachability-import-"));
    try {
      const importer = join(fixtureRoot, "importer.ts");
      writeFileSync(importer, 'import x = require("./x");\nexport { x };\n');
      expect(extractLocalSpecifiers(importer)).toContain("./x");
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  test("resolveImportTarget resolves configured gui path aliases", () => {
    expect(
      resolveImportTarget(join(GUI_SRC_ROOT, "app.ts"), "@/fetch-json"),
    ).toBe(join(GUI_SRC_ROOT, "fetch-json.ts"));
  });

  test("resolveImportTarget resolves package self-references through exports", () => {
    expect(
      resolveImportTarget(join(SRC_ROOT, "cli.ts"), "@groeponline/opencodex"),
    ).toBe(join(SRC_ROOT, "index.ts"));
  });
});
