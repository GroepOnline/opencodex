import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  buildBaseline,
  checkSourceQuality,
  countLines,
  inspectSourceFile,
  isProductionSourceFile,
  type SourceQualityPolicy,
} from "../scripts/check-source-quality";

function makeLines(count: number): string {
  return `${Array.from({ length: count }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`;
}

function makeComplexFunction(name: string, branches: number): string {
  const checks = Array.from(
    { length: branches },
    (_, i) => `  if (x === ${i}) return ${i};`,
  ).join("\n");
  return `export function ${name}(x: number): number {\n${checks}\n  return -1;\n}\n`;
}

describe("check-source-quality", () => {
  test("excludes generated protobuf, generated metadata, test files, and gui i18n dictionaries", () => {
    expect(isProductionSourceFile("src/server/index.ts")).toBe(true);
    expect(isProductionSourceFile("gui/src/App.tsx")).toBe(true);
    expect(isProductionSourceFile("src\\server\\index.ts")).toBe(true);

    expect(isProductionSourceFile("src/adapters/cursor/gen/agent_pb.ts")).toBe(
      false,
    );
    expect(
      isProductionSourceFile("src/generated/jawcode-model-metadata.ts"),
    ).toBe(false);
    expect(isProductionSourceFile("src/telemetry/posthog-server.test.ts")).toBe(
      false,
    );
    expect(isProductionSourceFile("gui/src/i18n/en.ts")).toBe(false);
    expect(isProductionSourceFile("gui/src/i18n/nl.ts")).toBe(false);
    expect(isProductionSourceFile("tests/config.test.ts")).toBe(false);
    expect(isProductionSourceFile("src/types.d.ts")).toBe(false);
  });

  test("counts physical lines matching wc -l including final unterminated line", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a\n")).toBe(1);
    expect(countLines("a\nb")).toBe(2);
    expect(countLines("a\r\nb\r\n")).toBe(2);
  });

  test("fails when a new file exceeds 500 lines", () => {
    const policy: SourceQualityPolicy = {
      maxFileLines: 500,
      maxFunctionComplexity: 25,
      fileLineCeilings: {},
      complexityCeilings: {},
    };
    const metric = inspectSourceFile("src/new-big.ts", makeLines(501));
    const report = checkSourceQuality([metric], policy);
    expect(report.issues.length).toBe(1);
    expect(report.issues[0]).toContain("src/new-big.ts");
    expect(report.issues[0]).toContain("501 lines");
    expect(report.issues[0]).toContain("500");
  });

  test("enforces exact ratchet on baseline file ceilings (growth and shrinkage both fail)", () => {
    const policy: SourceQualityPolicy = {
      maxFileLines: 500,
      maxFunctionComplexity: 25,
      fileLineCeilings: { "src/legacy.ts": 600 },
      complexityCeilings: {},
    };

    const exact = checkSourceQuality(
      [inspectSourceFile("src/legacy.ts", makeLines(600))],
      policy,
    );
    expect(exact.issues).toEqual([]);

    const grown = checkSourceQuality(
      [inspectSourceFile("src/legacy.ts", makeLines(601))],
      policy,
    );
    expect(grown.issues.length).toBe(1);
    expect(grown.issues[0]).toContain("exceeds baseline ceiling 600");

    const shrunk = checkSourceQuality(
      [inspectSourceFile("src/legacy.ts", makeLines(550))],
      policy,
    );
    expect(shrunk.issues.length).toBe(1);
    expect(shrunk.issues[0]).toContain("below stale ceiling 600");
    expect(shrunk.issues[0]).toContain("550");

    const retired = checkSourceQuality(
      [inspectSourceFile("src/legacy.ts", makeLines(400))],
      policy,
    );
    expect(retired.issues.length).toBe(1);
    expect(retired.issues[0]).toContain("stale fileLineCeilings");
  });

  test("enforces per-function cyclomatic complexity limit and exact ceilings", () => {
    const metric = inspectSourceFile(
      "src/complex.ts",
      makeComplexFunction("heavy", 25),
    );
    expect(metric.functions[0]?.complexity).toBe(26);

    const policy: SourceQualityPolicy = {
      maxFileLines: 500,
      maxFunctionComplexity: 25,
      fileLineCeilings: {},
      complexityCeilings: {},
    };
    const failReport = checkSourceQuality([metric], policy);
    expect(failReport.issues.length).toBe(1);
    expect(failReport.issues[0]).toContain("src/complex.ts:heavy");
    expect(failReport.issues[0]).toContain("complexity 26");

    const baseline = buildBaseline([metric]);
    expect(baseline.complexityCeilings["src/complex.ts:heavy"]).toBe(26);
    expect(checkSourceQuality([metric], baseline).issues).toEqual([]);
  });

  test("CLI exits non-zero on 501-line file and baseline +1 line growth", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "ocx-source-quality-"));
    try {
      mkdirSync(join(tmpRoot, "src"), { recursive: true });
      mkdirSync(join(tmpRoot, "ci"), { recursive: true });
      writeFileSync(join(tmpRoot, "src/legacy.ts"), makeLines(520), "utf8");
      writeFileSync(
        join(tmpRoot, "ci/source-quality.json"),
        JSON.stringify(
          {
            maxFileLines: 500,
            maxFunctionComplexity: 25,
            fileLineCeilings: { "src/legacy.ts": 520 },
            complexityCeilings: {},
          },
          null,
          2,
        ),
        "utf8",
      );

      const scriptPath = join(
        import.meta.dirname,
        "../scripts/check-source-quality.ts",
      );
      const okRun = spawnSync(
        process.execPath,
        [scriptPath, "--repo", tmpRoot],
        {
          encoding: "utf8",
        },
      );
      expect(okRun.status).toBe(0);

      // Grow baseline-tracked file by 1 line -> must fail.
      writeFileSync(join(tmpRoot, "src/legacy.ts"), makeLines(521), "utf8");
      const growRun = spawnSync(
        process.execPath,
        [scriptPath, "--repo", tmpRoot],
        { encoding: "utf8" },
      );
      expect(growRun.status).toBe(1);
      expect(growRun.stderr).toContain("src/legacy.ts");

      // Restore legacy file and add a new 501-line module -> must fail.
      writeFileSync(join(tmpRoot, "src/legacy.ts"), makeLines(520), "utf8");
      writeFileSync(join(tmpRoot, "src/new-file.ts"), makeLines(501), "utf8");
      const newRun = spawnSync(
        process.execPath,
        [scriptPath, "--repo", tmpRoot, "--files", "src/new-file.ts"],
        { encoding: "utf8" },
      );
      expect(newRun.status).toBe(1);
      expect(newRun.stderr).toContain("src/new-file.ts");

      // Scoped --write-baseline with --files must preserve unlisted file ceilings.
      const scopedWrite = spawnSync(
        process.execPath,
        [
          scriptPath,
          "--repo",
          tmpRoot,
          "--write-baseline",
          "--files",
          "src/new-file.ts",
        ],
        { encoding: "utf8" },
      );
      expect(scopedWrite.status).toBe(0);
      const updatedPolicy = JSON.parse(
        readFileSync(join(tmpRoot, "ci/source-quality.json"), "utf8"),
      ) as { fileLineCeilings: Record<string, number> };
      expect(updatedPolicy.fileLineCeilings["src/legacy.ts"]).toBe(520);
      expect(updatedPolicy.fileLineCeilings["src/new-file.ts"]).toBe(501);

      // Empty --files list must fail instead of exiting 0 without checking anything.
      const emptyFilesRun = spawnSync(
        process.execPath,
        [scriptPath, "--repo", tmpRoot, "--files"],
        { encoding: "utf8" },
      );
      expect(emptyFilesRun.status).toBe(1);
      expect(emptyFilesRun.stderr).toContain("--files requires");

      // --files with no matching existing production files must fail.
      const unmatchedFilesRun = spawnSync(
        process.execPath,
        [
          scriptPath,
          "--repo",
          tmpRoot,
          "--files",
          "README.md",
          "src/missing.ts",
        ],
        { encoding: "utf8" },
      );
      expect(unmatchedFilesRun.status).toBe(1);
      expect(unmatchedFilesRun.stderr).toContain("matched no existing");
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("assigns deterministic scope-qualified keys in source order for nested and duplicate functions", () => {
    const src = [
      "export function outerA() {",
      "  function helper() { return 1; }",
      "  return helper();",
      "}",
      "export function outerB() {",
      "  function helper() { return 2; }",
      "  return helper();",
      "}",
    ].join("\n");
    const metric = inspectSourceFile("src/nested.ts", src);
    expect(metric.functions.map((f) => f.key)).toEqual([
      "src/nested.ts:outerA",
      "src/nested.ts:outerA>helper",
      "src/nested.ts:outerB",
      "src/nested.ts:outerB>helper",
    ]);
  });
});
