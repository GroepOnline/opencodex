import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  compositeOver,
  contrastRatio,
  parseCssColor,
  parseCustomProperties,
  resolveTokenColor,
  stripCssComments,
} from "../scripts/design-token-contrast.mjs";

interface ScopedRule {
  selector: string;
  body: string;
  mediaStack: string[];
}

function findMatchingBrace(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function collectScopedRules(
  css: string,
  mediaStack: string[] = [],
  start = 0,
  end = css.length,
  out: ScopedRule[] = [],
): ScopedRule[] {
  let index = start;
  while (index < end) {
    const open = css.indexOf("{", index);
    if (open === -1 || open >= end) break;
    const close = findMatchingBrace(css, open);
    if (close === -1 || close > end) break;

    const headerStart = Math.max(
      css.lastIndexOf("}", open - 1),
      css.lastIndexOf(";", open - 1),
      start - 1,
    );
    const header = css
      .slice(headerStart + 1, open)
      .replace(/\s+/g, " ")
      .trim();

    if (header.startsWith("@")) {
      if (/^@(media|supports|layer|container)\b/i.test(header)) {
        collectScopedRules(
          css,
          header.startsWith("@media") ? [...mediaStack, header] : mediaStack,
          open + 1,
          close,
          out,
        );
      }
    } else if (header !== "") {
      out.push({
        selector: header,
        body: css.slice(open + 1, close),
        mediaStack,
      });
    }
    index = close + 1;
  }
  return out;
}

function isForcedColorsNoneScoped(rule: ScopedRule): boolean {
  return rule.mediaStack.some((media) =>
    /\(forced-colors:\s*none\)/.test(media),
  );
}

function isPrefersContrastMoreScoped(rule: ScopedRule): boolean {
  return rule.mediaStack.some(
    (media) =>
      /\(prefers-contrast:\s*more\)/.test(media) &&
      /\(forced-colors:\s*none\)/.test(media),
  );
}

test("scoped media parser rejects rules placed outside a closed forced-colors block", () => {
  const brokenCss = `
    @media (forced-colors: none) {}
    :root[data-contrast="high"] { --text: #000000; }
  `;
  const rules = collectScopedRules(stripCssComments(brokenCss));
  const explicitRule = rules.find(
    (rule) => rule.selector === ':root[data-contrast="high"]',
  );
  expect(explicitRule).toBeDefined();
  expect(isForcedColorsNoneScoped(explicitRule!)).toBe(false);
});

test("explicit and OS high-contrast rules are strictly scoped inside forced-colors: none blocks", () => {
  const stylesCss = stripCssComments(
    readFileSync(new URL("../src/styles.css", import.meta.url), "utf8"),
  );
  const stylesRules = collectScopedRules(stylesCss);

  const explicitDevin = stylesRules.filter(
    (rule) => rule.selector === ':root[data-contrast="high"]',
  );
  const explicitStrak = stylesRules.filter(
    (rule) =>
      rule.selector === ':root[data-style="strak"][data-contrast="high"]',
  );
  const osDevin = stylesRules.filter(
    (rule) => rule.selector === ':root:not([data-contrast="standard"])',
  );
  const osStrak = stylesRules.filter(
    (rule) =>
      rule.selector ===
      ':root[data-style="strak"]:not([data-contrast="standard"])',
  );

  expect(explicitDevin).toHaveLength(1);
  expect(explicitStrak).toHaveLength(1);
  expect(osDevin).toHaveLength(1);
  expect(osStrak).toHaveLength(1);

  expect(isForcedColorsNoneScoped(explicitDevin[0]!)).toBe(true);
  expect(isForcedColorsNoneScoped(explicitStrak[0]!)).toBe(true);
  expect(isPrefersContrastMoreScoped(osDevin[0]!)).toBe(true);
  expect(isPrefersContrastMoreScoped(osStrak[0]!)).toBe(true);

  // Every data-contrast="high" rule in combos workspace CSS must also respect forced-colors: none.
  const combosCss = stripCssComments(
    readFileSync(
      new URL("../src/styles-combos-workspace.css", import.meta.url),
      "utf8",
    ),
  );
  const combosContrastRules = collectScopedRules(combosCss).filter((rule) =>
    rule.selector.includes('data-contrast="high"'),
  );
  expect(combosContrastRules.length).toBeGreaterThan(0);
  for (const rule of combosContrastRules) {
    expect(isForcedColorsNoneScoped(rule)).toBe(true);
  }
});

test("high-contrast palettes define WCAG 1.4.11 >= 3:1 border, track, and toggle-off tokens and keep --red fill separate", () => {
  const stylesCss = stripCssComments(
    readFileSync(new URL("../src/styles.css", import.meta.url), "utf8"),
  );
  const stylesRules = collectScopedRules(stylesCss);

  const selectors = [
    ':root[data-contrast="high"]',
    ':root[data-style="strak"][data-contrast="high"]',
    ':root:not([data-contrast="standard"])',
    ':root[data-style="strak"]:not([data-contrast="standard"])',
  ];
  const surfaces = ["--surface", "--bg", "--rail", "--raised"];
  const nonTextTokens = [
    "--border",
    "--border-soft",
    "--border-control",
    "--track-border",
    "--toggle-off-bg",
  ];

  for (const selector of selectors) {
    const rule = stylesRules.find((item) => item.selector === selector);
    expect(rule).toBeDefined();
    const tokens = parseCustomProperties(rule!.body);
    expect(tokens["--red"]).toBeUndefined();
    for (const token of nonTextTokens) {
      expect(tokens[token]).toBeDefined();
    }

    for (const scheme of ["light", "dark"] as const) {
      for (const surfaceToken of surfaces) {
        const bg = resolveTokenColor(surfaceToken, tokens, scheme);
        for (const borderToken of nonTextTokens) {
          const borderColor = resolveTokenColor(borderToken, tokens, scheme);
          const effective = compositeOver(borderColor, bg);
          const ratio = contrastRatio(effective, bg);
          expect(ratio).toBeGreaterThanOrEqual(3);
        }
      }

      const toggleOffBg = resolveTokenColor("--toggle-off-bg", tokens, scheme);
      const knob = parseCssColor(scheme === "light" ? "#ffffff" : "#ececec");
      const dot = parseCssColor("#ffffff");
      expect(contrastRatio(knob, toggleOffBg)).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(dot, toggleOffBg)).toBeGreaterThanOrEqual(3);
    }
  }
});
