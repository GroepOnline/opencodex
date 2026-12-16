import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  contrastRatio,
  evaluateDesignTokenContrast,
  loadThemeTokens,
  MIN_NORMAL_TEXT_CONTRAST,
  NEUTRAL_SURFACES,
  parseCssColor,
  resolveTokenColor,
  THEME_MATRICES,
} from "../scripts/design-token-contrast.mjs";

const STYLES_CSS_PATH = fileURLToPath(
  new URL("../src/styles.css", import.meta.url),
);
const ADD_PROVIDER_FORM_PATH = fileURLToPath(
  new URL("../src/components/add-provider-form-pane.tsx", import.meta.url),
);

describe("design token WCAG 2.2 contrast gate", () => {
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
      /\.badge-green\s*\{[^}]*color:\s*var\(--green-ink\);/,
    );
    expect(stylesCss).toMatch(
      /\.badge-amber\s*\{[^}]*color:\s*var\(--amber-ink\);/,
    );

    expect(formPane).toContain('color: "var(--green-ink)"');
    expect(formPane).toContain('color: "var(--amber-ink)"');
    expect(formPane).not.toContain('color: "var(--green)"');
    expect(formPane).not.toContain('color: "var(--amber)"');
  });
});
