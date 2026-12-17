import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("explicit high-contrast tokens do not override forced colors", () => {
  const css = readFileSync(
    new URL("../src/styles.css", import.meta.url),
    "utf8",
  );
  const explicitMedia = css.indexOf("@media (forced-colors: none)");
  const explicitRule = css.indexOf(
    ':root[data-contrast="high"]',
    explicitMedia,
  );
  const strakRule = css.indexOf(
    ':root[data-style="strak"][data-contrast="high"]',
    explicitRule,
  );
  const osDetectedMedia = css.indexOf(
    "@media (prefers-contrast: more)",
    strakRule,
  );

  expect(explicitMedia).toBeGreaterThanOrEqual(0);
  expect(explicitRule).toBeGreaterThan(explicitMedia);
  expect(strakRule).toBeGreaterThan(explicitRule);
  expect(osDetectedMedia).toBeGreaterThan(strakRule);

  const explicitBlock = css.slice(explicitMedia, osDetectedMedia);
  expect(explicitBlock).not.toContain("--red:");
});
