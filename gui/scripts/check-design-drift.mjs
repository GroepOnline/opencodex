#!/usr/bin/env node
/**
 * Design drift gate for CI — fails on reintroduced legacy dialects.
 * Counts are informational; hard failures are structural (depas import, class names).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateDesignTokenContrast,
  formatContrastRatio,
  MIN_NON_TEXT_CONTRAST,
  MIN_NORMAL_TEXT_CONTRAST,
} from "./design-token-contrast.mjs";

const ROOT = fileURLToPath(new URL("../src", import.meta.url));
const DEPAS_IMPORT = /depas\.css/;
const DEPAS_CLASS =
  /\bdepas-(?:view|app|nav|sheet|offline|main|topbar|brand|viewkop|viewsub)/g;
const LEGACY_TOKEN = /--(?:wijn|gietijzer)(?:-[a-z0-9]+)*\b/gi;
const HEX = /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(tsx?|css)$/.test(name)) out.push(p);
  }
  return out;
}

const files = walk(ROOT);
const failures = [];
let depasClassHits = 0;
let legacyTokenHits = 0;
const hexInTsx = new Set();

for (const file of files) {
  const rel = relative(join(ROOT, ".."), file);
  const text = readFileSync(file, "utf8");
  if (DEPAS_IMPORT.test(text)) {
    failures.push(`${rel}: imports depas.css`);
  }
  const depas = text.match(DEPAS_CLASS);
  if (depas) {
    depasClassHits += depas.length;
    failures.push(`${rel}: ${depas.join(", ")}`);
  }
  const legacy = text.match(LEGACY_TOKEN);
  if (legacy) {
    legacyTokenHits += legacy.length;
    failures.push(`${rel}: ${legacy.join(", ")}`);
  }
  if (file.endsWith(".tsx")) {
    for (const m of text.matchAll(HEX)) hexInTsx.add(m[0].toLowerCase());
  }
}

let contrast;
try {
  contrast = evaluateDesignTokenContrast({
    stylesCssPath: join(ROOT, "styles.css"),
    srcRoot: ROOT,
    minRatio: MIN_NORMAL_TEXT_CONTRAST,
  });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  contrast = {
    pairs: [],
    contrastFailures: [],
    nonTextPairs: [],
    nonTextContrastFailures: [],
    accentBlueTextViolations: [],
    minObservedRatio: Number.NaN,
    minNonTextObservedRatio: Number.NaN,
  };
  failures.push(`contrast evaluation failed: ${message}`);
}

for (const failure of contrast.contrastFailures) {
  failures.push(
    `contrast (${failure.theme}): ${failure.fg} on ${failure.bg} = ${formatContrastRatio(failure.ratio)}:1 (< ${MIN_NORMAL_TEXT_CONTRAST}:1)`,
  );
}
for (const failure of contrast.nonTextContrastFailures) {
  failures.push(
    `non-text contrast (${failure.theme}): ${failure.fg} on ${failure.bg} = ${formatContrastRatio(failure.ratio)}:1 (< ${MIN_NON_TEXT_CONTRAST}:1)`,
  );
}
for (const violation of contrast.accentBlueTextViolations) {
  failures.push(violation);
}

console.log("Design drift check");
console.log(`  files scanned: ${files.length}`);
console.log(`  depas class hits: ${depasClassHits}`);
console.log(`  legacy token hits: ${legacyTokenHits}`);
console.log(`  distinct hex in TSX: ${hexInTsx.size}`);
console.log(`  contrast pairs checked: ${contrast.pairs.length}`);
console.log(
  `  min observed contrast: ${Number.isFinite(contrast.minObservedRatio) ? `${contrast.minObservedRatio.toFixed(2)}:1` : "n/a"}`,
);
console.log(
  `  non-text contrast pairs checked: ${contrast.nonTextPairs.length}`,
);
console.log(
  `  min observed non-text contrast: ${Number.isFinite(contrast.minNonTextObservedRatio) ? `${contrast.minNonTextObservedRatio.toFixed(2)}:1` : "n/a"}`,
);

if (failures.length > 0) {
  console.error("\nFAIL — design drift or contrast violations detected:");
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}

console.log("\nPASS — no legacy dialect or WCAG 2.2 token contrast violations");
