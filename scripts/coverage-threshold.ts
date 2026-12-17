import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface CoverageSummary {
  linesHit: number;
  linesFound: number;
  linePct: number;
  functionsHit: number;
  functionsFound: number;
  functionPct: number;
}

export interface CoverageRatchet {
  lines: number;
  functions: number;
}

export interface CoverageCheckResult {
  isOk: boolean;
  summary: CoverageSummary;
  ratchet: CoverageRatchet;
  errors: string[];
}

export function parseLcovSummary(lcovContent: string): CoverageSummary {
  let linesFound = 0;
  let linesHit = 0;
  let functionsFound = 0;
  let functionsHit = 0;

  for (const rawLine of lcovContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("LF:")) {
      linesFound += Number.parseInt(line.slice(3), 10) || 0;
    } else if (line.startsWith("LH:")) {
      linesHit += Number.parseInt(line.slice(3), 10) || 0;
    } else if (line.startsWith("FNF:")) {
      functionsFound += Number.parseInt(line.slice(4), 10) || 0;
    } else if (line.startsWith("FNH:")) {
      functionsHit += Number.parseInt(line.slice(4), 10) || 0;
    }
  }

  const linePct = linesFound > 0 ? (linesHit / linesFound) * 100 : 0;
  const functionPct =
    functionsFound > 0 ? (functionsHit / functionsFound) * 100 : 0;

  return {
    linesHit,
    linesFound,
    linePct,
    functionsHit,
    functionsFound,
    functionPct,
  };
}

function formatThresholdValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  return String(value);
}

/**
 * Compares `hit / found` against a percentage `floorPct` (0..100) using exact
 * BigInt cross-multiplication so IEEE-754 rounding (e.g. `(29 / 100) * 100`
 * producing `28.999999999999996`) never causes an exact floor match to fail.
 */
export function meetsCoverageFloor(
  hit: number,
  found: number,
  floorPct: number,
): boolean {
  if (found <= 0) return floorPct <= 0;
  const normalized = floorPct.toFixed(6).replace(/\.?0+$/, "");
  const dotIdx = normalized.indexOf(".");
  const decimals = dotIdx === -1 ? 0 : normalized.length - dotIdx - 1;
  const scale = 10n ** BigInt(decimals);
  const floorNumerator = BigInt(normalized.replace(".", ""));
  return (
    BigInt(Math.trunc(hit)) * 100n * scale >=
    floorNumerator * BigInt(Math.trunc(found))
  );
}

export function readCoverageRatchet(
  bunfigPath: string,
  env: Record<string, string | undefined> = process.env,
): CoverageRatchet {
  const parsed = Bun.TOML.parse(readFileSync(bunfigPath, "utf8")) as {
    test?: {
      coverageRatchet?: {
        lines?: unknown;
        functions?: unknown;
      };
    };
  };
  const cfg = parsed.test?.coverageRatchet;
  const linesRaw = env.OCX_COVERAGE_MIN_LINES?.trim();
  const funcsRaw = env.OCX_COVERAGE_MIN_FUNCTIONS?.trim();

  const lines =
    linesRaw !== undefined && linesRaw !== ""
      ? Number(linesRaw)
      : Number(cfg?.lines);
  const functions =
    funcsRaw !== undefined && funcsRaw !== ""
      ? Number(funcsRaw)
      : Number(cfg?.functions);

  if (!Number.isFinite(lines) || lines < 0 || lines > 100) {
    throw new Error(
      `[coverage] invalid lines threshold: ${formatThresholdValue(linesRaw ?? cfg?.lines)} in ${bunfigPath}`,
    );
  }
  if (!Number.isFinite(functions) || functions < 0 || functions > 100) {
    throw new Error(
      `[coverage] invalid functions threshold: ${formatThresholdValue(funcsRaw ?? cfg?.functions)} in ${bunfigPath}`,
    );
  }

  return { lines, functions };
}

export function evaluateCoverageThreshold(
  summary: CoverageSummary,
  ratchet: CoverageRatchet,
): CoverageCheckResult {
  const errors: string[] = [];
  if (summary.linesFound === 0) {
    errors.push("lcov report contains 0 instrumented lines");
  }
  if (
    !meetsCoverageFloor(summary.linesHit, summary.linesFound, ratchet.lines)
  ) {
    errors.push(
      `line coverage ${summary.linePct.toFixed(2)}% is below ratchet floor ${ratchet.lines.toFixed(2)}% (${summary.linesHit}/${summary.linesFound})`,
    );
  }
  if (
    !meetsCoverageFloor(
      summary.functionsHit,
      summary.functionsFound,
      ratchet.functions,
    )
  ) {
    errors.push(
      `function coverage ${summary.functionPct.toFixed(2)}% is below ratchet floor ${ratchet.functions.toFixed(2)}% (${summary.functionsHit}/${summary.functionsFound})`,
    );
  }
  return {
    isOk: errors.length === 0,
    summary,
    ratchet,
    errors,
  };
}

export function checkLcovCoverageThreshold(
  lcovPath: string,
  bunfigPath: string,
  env: Record<string, string | undefined> = process.env,
): CoverageCheckResult {
  if (!existsSync(lcovPath)) {
    throw new Error(`[coverage] lcov report not found at ${lcovPath}`);
  }
  const summary = parseLcovSummary(readFileSync(lcovPath, "utf8"));
  const ratchet = readCoverageRatchet(bunfigPath, env);
  return evaluateCoverageThreshold(summary, ratchet);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const lcovIdx = args.indexOf("--lcov");
  const bunfigIdx = args.indexOf("--bunfig");
  const lcovPath = resolve(
    lcovIdx !== -1 && args[lcovIdx + 1]
      ? args[lcovIdx + 1]!
      : "coverage/lcov.info",
  );
  const bunfigPath = resolve(
    bunfigIdx !== -1 && args[bunfigIdx + 1]
      ? args[bunfigIdx + 1]!
      : "bunfig.toml",
  );

  try {
    const result = checkLcovCoverageThreshold(lcovPath, bunfigPath);
    const { summary, ratchet } = result;
    const lineSummary = `lines ${summary.linePct.toFixed(2)}% >= ${ratchet.lines.toFixed(2)}%, functions ${summary.functionPct.toFixed(2)}% >= ${ratchet.functions.toFixed(2)}%`;
    if (!result.isOk) {
      console.error("[coverage] FAILED coverage ratchet:");
      for (const err of result.errors) {
        console.error(`  - ${err}`);
      }
      process.exit(1);
    }
    console.log(`[coverage] PASSED (${lineSummary})`);
    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exit(1);
  }
}
