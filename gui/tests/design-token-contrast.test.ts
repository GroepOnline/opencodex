import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  contrastRatio,
  evaluateDesignTokenContrast,
  evaluateNonTextContrast,
  extractSelectorTokens,
  findAccentBlueTextViolations,
  formatContrastRatio,
  HIGH_CONTRAST_THEME_MATRICES,
  loadThemeTokens,
  MIN_NON_TEXT_CONTRAST,
  MIN_NORMAL_TEXT_CONTRAST,
  NEUTRAL_SURFACES,
  parseCssColor,
  parseCustomProperties,
  resolveTokenColor,
  THEME_MATRICES,
} from "../scripts/design-token-contrast.mjs";

const STYLES_CSS_PATH = fileURLToPath(
  new URL("../src/styles.css", import.meta.url),
);
const PRIMITIVES_CSS_PATH = fileURLToPath(
  new URL("../src/styles/primitives.css", import.meta.url),
);
const OCX_SYSTEM_CSS_PATH = fileURLToPath(
  new URL("../src/styles/ocx-system.css", import.meta.url),
);
const WORKSPACE_ORBIT_CSS_PATH = fileURLToPath(
  new URL("../src/styles/workspace-orbit.css", import.meta.url),
);
const ADD_PROVIDER_FORM_PATH = fileURLToPath(
  new URL("../src/components/add-provider-form-pane.tsx", import.meta.url),
);

describe("design token WCAG 2.2 contrast gate", () => {
  test("reports opaque status pairs once and still checks translucent pairs on every surface", () => {
    const { pairs } = evaluateDesignTokenContrast();
    const keys = pairs.map(({ theme, fg, bg }) => `${theme}/${fg}/${bg}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const { id } of THEME_MATRICES) {
      const opaque = pairs.filter(
        (pair) => pair.theme === id && pair.fg === "--status-cooldown-fg",
      );
      const tinted = pairs.filter(
        (pair) => pair.theme === id && pair.fg === "--status-healthy-fg",
      );
      expect(opaque.map((pair) => pair.bg)).toEqual(["--status-cooldown-bg"]);
      expect(tinted.length).toBeGreaterThan(1);
    }
  });

  test("all active text tokens, soft tints, and status pairs meet >= 4.5:1 across all four themes", () => {
    const report = evaluateDesignTokenContrast();

    expect(report.pairs.length).toBeGreaterThan(0);
    expect(report.contrastFailures).toEqual([]);
    expect(report.minObservedRatio).toBeGreaterThanOrEqual(
      MIN_NORMAL_TEXT_CONTRAST,
    );
  });

  test("preserves three-tier text hierarchy (--text > --muted > --faint >= 4.5:1) in every theme", () => {
    const skins = loadThemeTokens(STYLES_CSS_PATH);

    for (const theme of THEME_MATRICES) {
      const tokenMap = skins[theme.skin];
      for (const surfaceName of NEUTRAL_SURFACES) {
        const bg = resolveTokenColor(surfaceName, tokenMap, theme.scheme);
        const textRatio = contrastRatio(
          resolveTokenColor("--text", tokenMap, theme.scheme),
          bg,
        );
        const mutedRatio = contrastRatio(
          resolveTokenColor("--muted", tokenMap, theme.scheme),
          bg,
        );
        const faintRatio = contrastRatio(
          resolveTokenColor("--faint", tokenMap, theme.scheme),
          bg,
        );

        expect(textRatio).toBeGreaterThan(mutedRatio);
        expect(mutedRatio).toBeGreaterThan(faintRatio);
        expect(faintRatio).toBeGreaterThanOrEqual(MIN_NORMAL_TEXT_CONTRAST);
      }
    }
  });

  test("keeps vibrant fill tokens unchanged for destructive buttons while separating *-ink text tokens", () => {
    const skins = loadThemeTokens(STYLES_CSS_PATH);
    const white = parseCssColor("#ffffff");

    const lightRedFill = resolveTokenColor("--red", skins.devin, "light");
    const lightRedInk = resolveTokenColor("--red-ink", skins.devin, "light");
    const darkRedFill = resolveTokenColor("--red", skins.devin, "dark");
    const darkRedInk = resolveTokenColor("--red-ink", skins.devin, "dark");

    expect(contrastRatio(white, lightRedFill)).toBeGreaterThanOrEqual(
      MIN_NORMAL_TEXT_CONTRAST,
    );
    // Dark-mode --red fill stays darker than --red-ink so white button text stays legible.
    expect(contrastRatio(white, darkRedFill)).toBeGreaterThan(
      contrastRatio(white, darkRedInk),
    );
    expect(lightRedInk).not.toEqual(lightRedFill);
  });

  test("all non-text control, track, and toggle-off tokens meet >= 3:1 across all 8 default and high-contrast palettes", () => {
    const report = evaluateNonTextContrast();
    const expectedPaletteCount =
      THEME_MATRICES.length + HIGH_CONTRAST_THEME_MATRICES.length;

    expect(expectedPaletteCount).toBe(8);
    expect(report.pairs.length).toBeGreaterThanOrEqual(expectedPaletteCount * 15);
    expect(report.contrastFailures).toEqual([]);
    expect(report.minObservedRatio).toBeGreaterThanOrEqual(
      MIN_NON_TEXT_CONTRAST,
    );
  });

  test("maps shared primitives and interactive workspace controls to --border-control, --track-border, and --toggle-off-bg while keeping decorative borders soft", () => {
    const primitivesCss = readFileSync(PRIMITIVES_CSS_PATH, "utf8");
    const stylesCss = readFileSync(STYLES_CSS_PATH, "utf8");
    const ocxSystemCss = readFileSync(OCX_SYSTEM_CSS_PATH, "utf8");
    const workspaceOrbitCss = readFileSync(WORKSPACE_ORBIT_CSS_PATH, "utf8");

    expect(primitivesCss).toContain("--color-border: var(--border-soft);");
    expect(primitivesCss).toContain("--color-input: var(--border-control);");
    expect(primitivesCss).toMatch(
      /\[data-slot="switch"\]\[data-size="touch"\]::before\s*\{[^}]*background:\s*var\(--toggle-off-bg\)\s*;/,
    );

    expect(workspaceOrbitCss).toMatch(
      /\.session-identity\s*\{[^}]*border:\s*1px solid var\(--border-control\)\s*;/,
    );
    expect(workspaceOrbitCss).toMatch(
      /\.admin-token-input\s*\{[^}]*border:\s*1px solid var\(--border-control\)\s*;/,
    );

    expect(stylesCss).toMatch(
      /\.budget-bar-track\s*\{[^}]*background:\s*var\(--track-border\)\s*;/,
    );
    expect(stylesCss).toMatch(
      /\.budget-field input\[type="password"\]\s*\{[^}]*border:\s*1px solid var\(--border-control\)\s*;/,
    );
    expect(stylesCss).toMatch(
      /\.toggle\s*\{[^}]*border:\s*1px solid var\(--border-control\)\s*;/,
    );

    // Interactive workspace overrides must not regress to low-contrast --border-soft.
    expect(ocxSystemCss).toMatch(
      /\.ocx-workspace \.input,\s*\.ocx-workspace textarea\.input\s*\{[^}]*border-color:\s*var\(--border-control\)\s*;/,
    );
    expect(ocxSystemCss).toMatch(
      /\.ocx-workspace \.select-trigger\s*\{[^}]*border-color:\s*var\(--border-control\)\s*;/,
    );
    expect(ocxSystemCss).toMatch(
      /\.ocx-workspace \.btn-ghost\s*\{[^}]*border-color:\s*var\(--border-control\)\s*;/,
    );
  });

  test("no active text selector in gui/src/ uses color: var(--accent-blue)", () => {
    const report = evaluateDesignTokenContrast();
    expect(report.accentBlueTextViolations).toEqual([]);
  });

  test("shared badges, operational status variables, and form notices consume *-ink tokens", () => {
    const stylesCss = readFileSync(STYLES_CSS_PATH, "utf8");
    const formPane = readFileSync(ADD_PROVIDER_FORM_PATH, "utf8");

    expect(stylesCss).toContain("--status-healthy-fg: var(--green-ink);");
    expect(stylesCss).toContain("--status-degraded-fg: var(--amber-ink);");
    expect(stylesCss).toContain("--status-expired-fg: var(--red-ink);");
    expect(stylesCss).toContain("--status-auth-failed-fg: var(--red-ink);");
    expect(stylesCss).toMatch(
      /\.badge-green\s*\{[^}]*(?<![-\w])color:\s*var\(--green-ink\)\s*;/,
    );
    expect(stylesCss).toMatch(
      /\.badge-amber\s*\{[^}]*(?<![-\w])color:\s*var\(--amber-ink\)\s*;/,
    );

    expect(formPane).toMatch(
      /(?<![-\w])color\s*:\s*["']var\(\s*--green-ink\s*\)["']/,
    );
    expect(formPane).toMatch(
      /(?<![-\w])color\s*:\s*["']var\(\s*--amber-ink\s*\)["']/,
    );
    expect(formPane).not.toMatch(
      /(?<![-\w])color\s*:\s*["']var\(\s*--green\s*\)["']/,
    );
    expect(formPane).not.toMatch(
      /(?<![-\w])color\s*:\s*["']var\(\s*--amber\s*\)["']/,
    );
  });

  test("parses a final custom property without a trailing semicolon", () => {
    expect(
      parseCustomProperties(
        "--first: #112233;\n--final: light-dark(#ffffff, #000000)",
      ),
    ).toEqual({
      "--first": "#112233",
      "--final": "light-dark(#ffffff, #000000)",
    });
  });

  test("extracts selector tokens from rules nested in media and supports queries", () => {
    const css = `
      :root { --ink: #111111; }
      @media (min-width: 40rem) {
        :root[data-style="strak"] { --ink: #222222 }
      }
      @supports (color: var(--ink)) {
        :root[data-style="strak"] { --ink: #333333 }
      }
    `;

    expect(extractSelectorTokens(css, ':root[data-style="strak"]')).toEqual({
      "--ink": "#333333",
    });
  });

  test("rejects malformed hex colors instead of admitting NaN contrast", () => {
    expect(() => parseCssColor("#ggg")).toThrow();
    expect(() => parseCssColor("#ff00zz")).toThrow();
    expect(() => parseCssColor("#12")).toThrow();
  });

  test("formats below-threshold contrast ratios without rounding up to the minimum", () => {
    expect(formatContrastRatio(4.496)).toBe("4.496");
    expect(formatContrastRatio(4.5)).toBe("4.5");
  });

  test("accent-blue scan inspects nested media rules without flagging non-text colors", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-contrast-fixture-"));
    const root = join(parent, "src");
    mkdirSync(root);
    try {
      writeFileSync(
        join(root, "fixture.css"),
        `@media (min-width: 40rem) {
          .bad { color: var(--accent-blue); }
        }
        @supports (color: var(--accent-blue)) {
          .bad-support { color: var(--accent-blue); }
        }
        .ok { background-color: var(--accent-blue); border-color: var(--accent-blue); }
      `,
      );
      writeFileSync(
        join(root, "fixture.tsx"),
        `export const ok = { backgroundColor: "var(--accent-blue)", borderColor: "var(--accent-blue)" };
         export const bad = { color: 'var(--accent-blue)' };
        `,
      );
      writeFileSync(
        join(root, "fixture-template.tsx"),
        "export const badTemplate = { color: `var(--accent-blue)` };\n",
      );
      writeFileSync(
        join(root, "fixture-expressions.tsx"),
        `export const ternary = { color: active ? "var(--accent-blue)" : "var(--text)" };
         export const concat = { color: prefix + "var(--accent-blue)" };
         export const templatePrefix = { color: \`prefix var(--accent-blue)\` };
        `,
      );
      for (const extension of ["jsx", "js", "mjs"]) {
        writeFileSync(
          join(root, `fixture-script.${extension}`),
          "export const bad = { color: 'var(--accent-blue)' };\n",
        );
      }

      expect(findAccentBlueTextViolations(root).sort()).toEqual(
        [
          "src/fixture-template.tsx: inline style uses color: var(--accent-blue)",
          "src/fixture-expressions.tsx: inline style uses color: var(--accent-blue)",
          "src/fixture.css: .bad uses color: var(--accent-blue)",
          "src/fixture.css: .bad-support uses color: var(--accent-blue)",
          "src/fixture.tsx: inline style uses color: var(--accent-blue)",
          "src/fixture-script.jsx: inline style uses color: var(--accent-blue)",
          "src/fixture-script.js: inline style uses color: var(--accent-blue)",
          "src/fixture-script.mjs: inline style uses color: var(--accent-blue)",
        ].sort(),
      );
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("design drift reports contrast evaluator failures without a stack trace", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-drift-fixture-"));
    const guiRoot = join(parent, "gui");
    const scriptsDir = join(guiRoot, "scripts");
    const srcDir = join(guiRoot, "src");
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(srcDir);

    try {
      for (const name of [
        "check-design-drift.mjs",
        "design-token-contrast.mjs",
      ]) {
        copyFileSync(
          fileURLToPath(new URL(`../scripts/${name}`, import.meta.url)),
          join(scriptsDir, name),
        );
      }

      const result = spawnSync(
        process.execPath,
        [join(scriptsDir, "check-design-drift.mjs")],
        { encoding: "utf8" },
      );

      expect(result.status).toBe(1);
      expect(result.stdout).toContain("Design drift check");
      expect(result.stderr).toContain("contrast evaluation failed");
      expect(result.stderr).not.toContain("at loadThemeTokens");
      expect(result.stderr).not.toContain("at Object.<anonymous>");
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
