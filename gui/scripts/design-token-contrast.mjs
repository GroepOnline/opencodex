import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const MIN_NORMAL_TEXT_CONTRAST = 4.5;
export const MIN_NON_TEXT_CONTRAST = 3;

export const NON_TEXT_BASE_SURFACES = [
  "--surface",
  "--bg",
  "--rail",
  "--raised",
];

export const NON_TEXT_CONTROL_TOKENS = [
  "--border-control",
  "--track-border",
  "--toggle-off-bg",
];

export const NEUTRAL_SURFACES = [
  "--surface",
  "--bg",
  "--rail",
  "--raised",
  "--raised-hover",
];

export const SOFT_TINT_BASE_SURFACES = [
  "--surface",
  "--bg",
  "--rail",
  "--raised",
];

export const NON_TEXT_SURFACES = NON_TEXT_BASE_SURFACES;

export const NON_TEXT_TOKENS = [
  "--border",
  "--border-soft",
  ...NON_TEXT_CONTROL_TOKENS,
];

export const DEFAULT_TOGGLE_KNOB_COLOR = "light-dark(#ffffff, #ececec)";

export const NORMAL_TEXT_TOKENS = [
  "--text",
  "--muted",
  "--faint",
  "--accent-blue-ink",
  "--green-ink",
  "--amber-ink",
  "--red-ink",
];

export const SOFT_TINT_PAIRS = [
  { fg: "--accent-blue-ink", soft: "--accent-soft" },
  { fg: "--green-ink", soft: "--green-soft" },
  { fg: "--amber-ink", soft: "--amber-soft" },
  { fg: "--red-ink", soft: "--red-soft" },
];

export const STATUS_TOKEN_PAIRS = [
  { fg: "--status-healthy-fg", bg: "--status-healthy-bg" },
  { fg: "--status-degraded-fg", bg: "--status-degraded-bg" },
  { fg: "--status-rate-limited-fg", bg: "--status-rate-limited-bg" },
  { fg: "--status-cooldown-fg", bg: "--status-cooldown-bg" },
  { fg: "--status-expired-fg", bg: "--status-expired-bg" },
  { fg: "--status-auth-failed-fg", bg: "--status-auth-failed-bg" },
  { fg: "--status-disabled-fg", bg: "--status-disabled-bg" },
  { fg: "--status-unknown-fg", bg: "--status-unknown-bg" },
];

export const THEME_MATRICES = [
  { id: "devin-light", skin: "devin", scheme: "light" },
  { id: "devin-dark", skin: "devin", scheme: "dark" },
  { id: "strak-light", skin: "strak", scheme: "light" },
  { id: "strak-dark", skin: "strak", scheme: "dark" },
];

export const HIGH_CONTRAST_THEME_MATRICES = [
  { id: "devin-light-high-contrast", skin: "devin", scheme: "light" },
  { id: "devin-dark-high-contrast", skin: "devin", scheme: "dark" },
  { id: "strak-light-high-contrast", skin: "strak", scheme: "light" },
  { id: "strak-dark-high-contrast", skin: "strak", scheme: "dark" },
];

export const ALL_THEME_MATRICES = [
  ...THEME_MATRICES,
  ...HIGH_CONTRAST_THEME_MATRICES,
];

const DEFAULT_STYLES_PATH = fileURLToPath(
  new URL("../src/styles.css", import.meta.url),
);
const DEFAULT_SRC_ROOT = fileURLToPath(new URL("../src", import.meta.url));
const ALLOWED_NON_TEXT_ACCENT_BLUE_SELECTORS = new Set([".spin"]);

export function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function findMatchingBrace(text, openIndex) {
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

function scanCssRules(cleaned, visit, start = 0, end = cleaned.length) {
  let index = start;

  while (index < end) {
    const open = cleaned.indexOf("{", index);
    if (open === -1 || open >= end) break;
    const close = findMatchingBrace(cleaned, open);
    if (close === -1 || close > end) break;

    const headerStart = Math.max(
      cleaned.lastIndexOf("}", open - 1),
      cleaned.lastIndexOf(";", open - 1),
      start - 1,
    );
    const selector = cleaned
      .slice(headerStart + 1, open)
      .replace(/\s+/g, " ")
      .trim();
    const bodyStart = open + 1;

    if (selector.startsWith("@")) {
      if (/^@(media|supports|layer|container)\b/i.test(selector)) {
        scanCssRules(cleaned, visit, bodyStart, close);
      }
    } else if (selector !== "") {
      visit(selector, cleaned.slice(bodyStart, close));
    }
    index = close + 1;
  }
}

export function extractSelectorTokens(css, targetSelector) {
  const cleaned = stripCssComments(css);
  const tokens = {};

  scanCssRules(cleaned, (selector, body) => {
    if (selector === targetSelector) {
      Object.assign(tokens, parseCustomProperties(body));
    }
  });

  return tokens;
}

export function parseCustomProperties(block) {
  const props = {};
  const declRe = /(--[a-z0-9-]+)\s*:\s*([^;]+?)\s*(?:;|$)/gi;
  for (const match of block.matchAll(declRe)) {
    props[match[1].trim()] = match[2].replace(/\s+/g, " ").trim();
  }
  return props;
}

function splitLightDark(expr) {
  const inner = expr.slice("light-dark(".length, -1);
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      return [inner.slice(0, i).trim(), inner.slice(i + 1).trim()];
    }
  }
  throw new Error(`Malformed light-dark() expression: ${expr}`);
}

function assertValidColor(color, raw) {
  const channels = [color.r, color.g, color.b];
  if (
    channels.some(
      (channel) => !Number.isFinite(channel) || channel < 0 || channel > 255,
    ) ||
    !Number.isFinite(color.a) ||
    color.a < 0 ||
    color.a > 1
  ) {
    throw new Error(`Invalid CSS color: ${raw}`);
  }
  return color;
}

export function parseCssColor(raw) {
  const value = raw.trim().toLowerCase();
  if (value.startsWith("#")) {
    return parseHexColor(value);
  }
  const rgbaMatch =
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(
      value,
    );
  if (rgbaMatch) {
    return assertValidColor(
      {
        r: Number(rgbaMatch[1]),
        g: Number(rgbaMatch[2]),
        b: Number(rgbaMatch[3]),
        a: rgbaMatch[4] === undefined ? 1 : Number(rgbaMatch[4]),
      },
      raw,
    );
  }
  throw new Error(`Unsupported CSS color format: ${raw}`);
}

function parseHexColor(hex) {
  const digits = hex.slice(1);
  if (!/^[0-9a-f]+$/i.test(digits)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  if (digits.length === 3 || digits.length === 4) {
    const r = parseInt(digits[0] + digits[0], 16);
    const g = parseInt(digits[1] + digits[1], 16);
    const b = parseInt(digits[2] + digits[2], 16);
    const a =
      digits.length === 4 ? parseInt(digits[3] + digits[3], 16) / 255 : 1;
    return { r, g, b, a };
  }
  if (digits.length === 6 || digits.length === 8) {
    const r = parseInt(digits.slice(0, 2), 16);
    const g = parseInt(digits.slice(2, 4), 16);
    const b = parseInt(digits.slice(4, 6), 16);
    const a = digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }
  throw new Error(`Unsupported hex color: ${hex}`);
}

export function compositeOver(fg, bg) {
  const alpha = fg.a + bg.a * (1 - fg.a);
  if (alpha <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  const invFg = 1 - fg.a;
  return {
    r: (fg.r * fg.a + bg.r * bg.a * invFg) / alpha,
    g: (fg.g * fg.a + bg.g * bg.a * invFg) / alpha,
    b: (fg.b * fg.a + bg.b * bg.a * invFg) / alpha,
    a: alpha,
  };
}

function linearizeChannel(channel255) {
  const s = channel255 / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(rgb) {
  return (
    0.2126 * linearizeChannel(rgb.r) +
    0.7152 * linearizeChannel(rgb.g) +
    0.0722 * linearizeChannel(rgb.b)
  );
}

export function contrastRatio(fg, bg) {
  const compositedFg = fg.a < 1 ? compositeOver(fg, bg) : fg;
  const l1 = relativeLuminance(compositedFg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function formatContrastRatio(ratio) {
  const floored = Math.floor(ratio * 1000) / 1000;
  return String(floored).replace(/\.0+$/, "");
}

export function resolveColorValue(raw, tokenMap, scheme, depth = 0) {
  if (depth > 10) {
    throw new Error(`Circular CSS variable reference in ${raw}`);
  }
  const trimmed = raw.trim().replace(/\s*!important$/i, "");
  const varMatch = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(trimmed);
  if (varMatch) {
    return resolveTokenColor(varMatch[1], tokenMap, scheme, depth + 1);
  }
  if (trimmed.startsWith("light-dark(") && trimmed.endsWith(")")) {
    const [lightExpr, darkExpr] = splitLightDark(trimmed);
    const chosen = scheme === "light" ? lightExpr : darkExpr;
    return resolveColorValue(chosen, tokenMap, scheme, depth + 1);
  }
  return parseCssColor(trimmed);
}

function extractBackgroundColorFromBlock(block) {
  let value = null;
  const declRe =
    /(?:^|;)\s*(background-color|background)\s*:\s*([^;]+?)\s*(?=;|$)/gi;
  for (const match of block.matchAll(declRe)) {
    value = match[2].replace(/\s+/g, " ").trim();
  }
  return value;
}

export function extractToggleKnobColorExpression(css, theme) {
  const cleaned = stripCssComments(css);
  const isStrak = theme.skin === "strak";
  const isHighContrast =
    Boolean(theme.highContrast) || theme.id.endsWith("-high-contrast");

  const tiers = [
    new Set([".toggle-knob"]),
    isStrak
      ? new Set([
          ':root[data-style="strak"] .toggle-knob',
          '[data-style="strak"] .toggle-knob',
        ])
      : new Set(),
    isHighContrast
      ? new Set([
          ':root[data-contrast="high"] .toggle-knob',
          '[data-contrast="high"] .toggle-knob',
        ])
      : new Set(),
    isStrak && isHighContrast
      ? new Set([
          ':root[data-style="strak"][data-contrast="high"] .toggle-knob',
          '[data-style="strak"][data-contrast="high"] .toggle-knob',
        ])
      : new Set(),
  ];
  const matched = [null, null, null, null];

  scanCssRules(cleaned, (selector, body) => {
    const bg = extractBackgroundColorFromBlock(body);
    if (!bg) return;
    const parts = selector.split(",").map((part) => part.trim());
    for (let tier = 0; tier < tiers.length; tier += 1) {
      if (parts.some((part) => tiers[tier].has(part))) {
        matched[tier] = bg;
      }
    }
  });

  const resolved = matched[3] ?? matched[2] ?? matched[1] ?? matched[0];
  if (!resolved) {
    throw new Error(
      `Missing .toggle-knob background color for theme ${theme.id}`,
    );
  }
  return resolved;
}

export function resolveTokenColor(tokenName, tokenMap, scheme, depth = 0) {
  if (depth > 10) {
    throw new Error(`Circular CSS variable reference for ${tokenName}`);
  }
  const raw = tokenMap[tokenName];
  if (!raw) {
    throw new Error(`Missing CSS custom property: ${tokenName}`);
  }
  return resolveColorValue(raw, tokenMap, scheme, depth);
}

export function extractSelectorProperty(css, targetSelector, propertyName) {
  const cleaned = stripCssComments(css);
  const propRe = new RegExp(
    `(?:^|[;\\s])${propertyName}\\s*:\\s*([^;]+?)\\s*(?:;|$)`,
    "i",
  );
  let found;

  scanCssRules(cleaned, (selector, body) => {
    if (selector === targetSelector) {
      const match = propRe.exec(body);
      if (match) {
        found = match[1].replace(/\s+/g, " ").trim();
      }
    }
  });

  return found;
}

export function loadThemeTokens(stylesCssPath = DEFAULT_STYLES_PATH) {
  const css = readFileSync(stylesCssPath, "utf8");
  const devin = extractSelectorTokens(css, ":root");
  const strakOverrides = extractSelectorTokens(
    css,
    ':root[data-style="strak"]',
  );
  const strak = { ...devin, ...strakOverrides };
  const devinHighContrastOverrides = extractSelectorTokens(
    css,
    ':root[data-contrast="high"]',
  );
  const strakHighContrastOverrides = extractSelectorTokens(
    css,
    ':root[data-style="strak"][data-contrast="high"]',
  );
  return {
    devin,
    strak,
    devinHighContrast: { ...devin, ...devinHighContrastOverrides },
    strakHighContrast: { ...strak, ...strakHighContrastOverrides },
  };
}

export function loadHighContrastThemeTokens(
  stylesCssPath = DEFAULT_STYLES_PATH,
) {
  const css = readFileSync(stylesCssPath, "utf8");
  const base = loadThemeTokens(stylesCssPath);
  const devinHighContrast = extractSelectorTokens(
    css,
    ':root[data-contrast="high"]',
  );
  const strakHighContrast = extractSelectorTokens(
    css,
    ':root[data-style="strak"][data-contrast="high"]',
  );
  return {
    devin: { ...base.devin, ...devinHighContrast },
    strak: { ...base.strak, ...devinHighContrast, ...strakHighContrast },
  };
}

function walkSourceFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const fullPath = join(dir, name);
    const st = statSync(fullPath);
    if (st.isDirectory()) walkSourceFiles(fullPath, out);
    else if (/\.(css|tsx?|jsx?|mjs)$/.test(name)) out.push(fullPath);
  }
  return out;
}

function scanCssAccentBlueText(filePath, relPath) {
  const violations = [];
  const cleaned = stripCssComments(readFileSync(filePath, "utf8"));

  scanCssRules(cleaned, (selector, body) => {
    if (
      !ALLOWED_NON_TEXT_ACCENT_BLUE_SELECTORS.has(selector) &&
      /(?:^|[;\s])color\s*:\s*var\(\s*--accent-blue\b(?![-a-z0-9])/i.test(body)
    ) {
      violations.push(`${relPath}: ${selector} uses color: var(--accent-blue)`);
    }
  });

  return violations;
}

function posixRelativePath(from, to) {
  return relative(from, to).split(sep).join("/");
}

export function findAccentBlueTextViolations(srcRoot = DEFAULT_SRC_ROOT) {
  const violations = [];
  const files = walkSourceFiles(srcRoot);

  for (const file of files) {
    const rel = posixRelativePath(join(srcRoot, ".."), file);
    if (file.endsWith(".css")) {
      violations.push(...scanCssAccentBlueText(file, rel));
    } else {
      const content = readFileSync(file, "utf8");
      if (
        /(?<![-\w])color\s*:\s*[^,;}]*["'`][^"'`]*var\(\s*--accent-blue\b(?![-a-z0-9])/.test(
          content,
        )
      ) {
        violations.push(`${rel}: inline style uses color: var(--accent-blue)`);
      }
    }
  }

  return violations;
}

function evaluateThemeMatrix(theme, tokenMap) {
  const pairs = [];
  const { id, scheme } = theme;

  for (const surfaceName of NEUTRAL_SURFACES) {
    const surface = resolveTokenColor(surfaceName, tokenMap, scheme);
    for (const fgName of NORMAL_TEXT_TOKENS) {
      const fg = resolveTokenColor(fgName, tokenMap, scheme);
      pairs.push({
        theme: id,
        fg: fgName,
        bg: surfaceName,
        ratio: contrastRatio(fg, surface),
      });
    }
  }

  for (const surfaceName of SOFT_TINT_BASE_SURFACES) {
    const surface = resolveTokenColor(surfaceName, tokenMap, scheme);

    for (const { fg: fgName, soft } of SOFT_TINT_PAIRS) {
      const fg = resolveTokenColor(fgName, tokenMap, scheme);
      const tint = resolveTokenColor(soft, tokenMap, scheme);
      const effectiveBg = compositeOver(tint, surface);
      pairs.push({
        theme: id,
        fg: fgName,
        bg: `${soft} over ${surfaceName}`,
        ratio: contrastRatio(fg, effectiveBg),
      });
    }
  }

  for (const { fg: fgName, bg: bgName } of STATUS_TOKEN_PAIRS) {
    const fg = resolveTokenColor(fgName, tokenMap, scheme);
    const bg = resolveTokenColor(bgName, tokenMap, scheme);
    if (bg.a === 1) {
      pairs.push({
        theme: id,
        fg: fgName,
        bg: bgName,
        ratio: contrastRatio(fg, bg),
      });
      continue;
    }
    for (const surfaceName of SOFT_TINT_BASE_SURFACES) {
      const surface = resolveTokenColor(surfaceName, tokenMap, scheme);
      pairs.push({
        theme: id,
        fg: fgName,
        bg: `${bgName} over ${surfaceName}`,
        ratio: contrastRatio(fg, compositeOver(bg, surface)),
      });
    }
  }

  return pairs;
}

function evaluateNonTextMatrix(theme, tokenMap, stylesCss) {
  const pairs = [];
  const { id, scheme } = theme;

  for (const surfaceName of NON_TEXT_BASE_SURFACES) {
    const surface = resolveTokenColor(surfaceName, tokenMap, scheme);
    for (const tokenName of NON_TEXT_TOKENS) {
      const fg = resolveTokenColor(tokenName, tokenMap, scheme);
      pairs.push({
        theme: id,
        fg: tokenName,
        bg: surfaceName,
        ratio: contrastRatio(fg, surface),
      });
    }
  }

  const toggleOffBg = resolveTokenColor("--toggle-off-bg", tokenMap, scheme);
  const knobExpr = extractToggleKnobColorExpression(stylesCss, theme);
  const knobColor = resolveColorValue(knobExpr, tokenMap, scheme);
  const dotColor = resolveTokenColor("--toggle-dot-color", tokenMap, scheme);
  const touchThumbColor = resolveTokenColor("--surface", tokenMap, scheme);

  const toggleIndicators = [
    { fg: ".toggle-knob (off)", color: knobColor },
    { fg: "--toggle-dot-color", color: dotColor },
    { fg: "touch-switch-thumb (--surface)", color: touchThumbColor },
  ];

  if (toggleOffBg.a === 1) {
    for (const indicator of toggleIndicators) {
      pairs.push({
        theme: id,
        fg: indicator.fg,
        bg: "--toggle-off-bg",
        ratio: contrastRatio(indicator.color, toggleOffBg),
      });
    }
  } else {
    for (const surfaceName of NON_TEXT_BASE_SURFACES) {
      const surface = resolveTokenColor(surfaceName, tokenMap, scheme);
      const effectiveToggleBg = compositeOver(toggleOffBg, surface);
      for (const indicator of toggleIndicators) {
        pairs.push({
          theme: id,
          fg: indicator.fg,
          bg: `--toggle-off-bg over ${surfaceName}`,
          ratio: contrastRatio(indicator.color, effectiveToggleBg),
        });
      }
    }
  }

  return pairs;
}

export function evaluateNonTextContrast({
  stylesCssPath = DEFAULT_STYLES_PATH,
  minRatio = MIN_NON_TEXT_CONTRAST,
} = {}) {
  const stylesCss = readFileSync(stylesCssPath, "utf8");
  const defaultSkins = loadThemeTokens(stylesCssPath);
  const highContrastSkins = loadHighContrastThemeTokens(stylesCssPath);
  const pairs = [];

  for (const theme of THEME_MATRICES) {
    pairs.push(
      ...evaluateNonTextMatrix(theme, defaultSkins[theme.skin], stylesCss),
    );
  }
  for (const theme of HIGH_CONTRAST_THEME_MATRICES) {
    pairs.push(
      ...evaluateNonTextMatrix(theme, highContrastSkins[theme.skin], stylesCss),
    );
  }

  const contrastFailures = pairs.filter((entry) => entry.ratio < minRatio);
  const minObservedRatio = pairs.reduce(
    (min, entry) => Math.min(min, entry.ratio),
    Number.POSITIVE_INFINITY,
  );

  return {
    pairs,
    contrastFailures,
    minObservedRatio,
  };
}

export function evaluateDesignTokenContrast({
  stylesCssPath = DEFAULT_STYLES_PATH,
  srcRoot = DEFAULT_SRC_ROOT,
  minRatio = MIN_NORMAL_TEXT_CONTRAST,
  minNonTextRatio = MIN_NON_TEXT_CONTRAST,
} = {}) {
  const skins = loadThemeTokens(stylesCssPath);
  const pairs = [];

  for (const theme of THEME_MATRICES) {
    pairs.push(...evaluateThemeMatrix(theme, skins[theme.skin]));
  }

  const nonText = evaluateNonTextContrast({
    stylesCssPath,
    minRatio: minNonTextRatio,
  });

  const contrastFailures = pairs.filter((entry) => entry.ratio < minRatio);
  const accentBlueTextViolations = findAccentBlueTextViolations(srcRoot);
  const minObservedRatio = pairs.reduce(
    (min, entry) => Math.min(min, entry.ratio),
    Number.POSITIVE_INFINITY,
  );

  return {
    pairs,
    contrastFailures,
    nonTextPairs: nonText.pairs,
    nonTextContrastFailures: nonText.contrastFailures,
    minNonTextObservedRatio: nonText.minObservedRatio,
    accentBlueTextViolations,
    minObservedRatio,
  };
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  const report = evaluateDesignTokenContrast();
  console.log(
    `Text contrast pairs checked: ${report.pairs.length} (min ${formatContrastRatio(report.minObservedRatio)}:1, threshold ${MIN_NORMAL_TEXT_CONTRAST}:1)`,
  );
  console.log(
    `Non-text contrast pairs checked: ${report.nonTextPairs.length} (min ${formatContrastRatio(report.minNonTextObservedRatio)}:1, threshold ${MIN_NON_TEXT_CONTRAST}:1)`,
  );

  const allFailures = [
    ...report.contrastFailures.map(
      (f) =>
        `text (${f.theme}): ${f.fg} on ${f.bg} = ${formatContrastRatio(f.ratio)}:1 (< ${MIN_NORMAL_TEXT_CONTRAST}:1)`,
    ),
    ...report.nonTextContrastFailures.map(
      (f) =>
        `non-text (${f.theme}): ${f.fg} on ${f.bg} = ${formatContrastRatio(f.ratio)}:1 (< ${MIN_NON_TEXT_CONTRAST}:1)`,
    ),
    ...report.accentBlueTextViolations,
  ];

  if (allFailures.length > 0) {
    console.error("FAIL — WCAG 2.2 design token contrast violations:");
    for (const failure of allFailures) {
      console.error(`  ${failure}`);
    }
    process.exit(1);
  }
  console.log("PASS — all text and non-text design token contrast checks met");
}
