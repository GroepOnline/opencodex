import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkUnusedImports,
  findUnusedImportsInSource,
} from "../scripts/check-unused-imports";

const REPO_ROOT = resolve(import.meta.dir, "..");

describe("check-unused-imports AST guard", () => {
  test("detects dead value, type, default, and namespace imports", () => {
    const src = [
      `import DefaultUnused from "./a";`,
      `import * as NsUnused from "./b";`,
      `import { deadOne, deadTwo } from "./c";`,
      `import type { DeadType } from "./d";`,
      `import "./side-effect";`,
      `export const x = 1;`,
    ].join("\n");

    const findings = findUnusedImportsInSource("src/example.ts", src);
    expect(findings.map((f) => [f.symbol, f.isStatementDead])).toEqual([
      ["DefaultUnused", true],
      ["NsUnused", true],
      ["deadOne", true],
      ["deadTwo", true],
      ["DeadType", true],
    ]);
  });

  test("flags only unused specifiers in partially used imports", () => {
    const src = [
      `import { usedFn, unusedFn, type UsedType, type UnusedType } from "./mod";`,
      `export function run(input: UsedType) {`,
      `  return usedFn(input);`,
      `}`,
    ].join("\n");

    const findings = findUnusedImportsInSource("src/partial.ts", src);
    expect(findings.map((f) => [f.symbol, f.isStatementDead])).toEqual([
      ["unusedFn", false],
      ["UnusedType", false],
    ]);
  });

  test("treats local re-exports as references but direct module re-exports as separate", () => {
    const src = [
      `import { localReexport } from "./a";`,
      `import { shadowedByDirectReexport } from "./b";`,
      `export { localReexport };`,
      `export { shadowedByDirectReexport } from "./b";`,
    ].join("\n");

    const findings = findUnusedImportsInSource("src/reexport.ts", src);
    expect(findings.map((f) => f.symbol)).toEqual(["shadowedByDirectReexport"]);
  });

  test("distinguishes property access and keys from shorthand and value references", () => {
    const src = [
      `import { propKeyOnly, memberOnly, shorthandUsed, computedKeyUsed } from "./mod";`,
      `export function demo(obj: { memberOnly: number }) {`,
      `  return { propKeyOnly: obj.memberOnly, shorthandUsed, [computedKeyUsed]: 1 };`,
      `}`,
    ].join("\n");

    const findings = findUnusedImportsInSource("src/refs.ts", src);
    expect(findings.map((f) => f.symbol)).toEqual([
      "propKeyOnly",
      "memberOnly",
    ]);
  });

  test("excludes JSX attribute names while counting JSX tag and value references", () => {
    const src = [
      `import { Icon, size, usedVal, ns } from "./ui";`,
      `export function View() {`,
      `  return <Icon size={usedVal} ns:size={1} />;`,
      `}`,
    ].join("\n");

    const findings = findUnusedImportsInSource("src/view.tsx", src);
    expect(findings.map((f) => f.symbol)).toEqual(["size", "ns"]);
  });

  test("ignores shadowed parameter, local, catch, loop, and type-parameter references", () => {
    const src = [
      `import { paramShadow, localShadow, arrowShadow, catchShadow, loopShadow, typeShadow, genuinelyUsed } from "./mod";`,
      `export function demo(paramShadow: number) {`,
      `  const localShadow = paramShadow + 1;`,
      `  const fn = (arrowShadow: number) => arrowShadow + genuinelyUsed;`,
      `  for (const loopShadow of [1, 2]) { fn(loopShadow); }`,
      `  try { return localShadow; } catch (catchShadow) { return catchShadow; }`,
      `}`,
      `export function id<typeShadow>(v: typeShadow): typeShadow { return v; }`,
    ].join("\n");

    const findings = findUnusedImportsInSource("src/shadow.ts", src);
    expect(findings.map((f) => f.symbol)).toEqual([
      "paramShadow",
      "localShadow",
      "arrowShadow",
      "catchShadow",
      "loopShadow",
      "typeShadow",
    ]);
  });

  test("passes on all cleaned protected subsystems in the repository", () => {
    const { checkedFiles, findings } = checkUnusedImports(REPO_ROOT);
    expect(checkedFiles.length).toBeGreaterThanOrEqual(13);
    expect(findings).toEqual([]);
  });

  test("CLI exits non-zero when an unused import is present", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-unused-imports-"));
    try {
      const badFile = join(dir, "bad.ts");
      writeFileSync(
        badFile,
        `import { notUsed } from "./missing";\nexport const ok = true;\n`,
        "utf8",
      );
      const result = spawnSync(
        process.execPath,
        [join(REPO_ROOT, "scripts/check-unused-imports.ts"), badFile],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("notUsed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
