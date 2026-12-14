import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

test("test suite does not register skipped tests", () => {
  const directory = import.meta.dir;
  const skipCall = new RegExp(`\\.(?:skip|skipIf)\\b`);
  const offenders = readdirSync(directory)
    .filter((entry) => entry.endsWith(".test.ts"))
    .filter((entry) => entry !== "no-skipped-tests.test.ts")
    .flatMap((entry) => {
      const source = readFileSync(join(directory, entry), "utf8");
      return skipCall.test(source) ? [entry] : [];
    });

  expect(offenders).toEqual([]);
});
