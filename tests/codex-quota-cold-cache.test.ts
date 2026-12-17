import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearAccountQuota,
  setAccountQuotaFromParsed,
  updateAccountQuota,
} from "../src/codex/quota";

test("the first account mutation after startup preserves other accounts on disk", async () => {
  const previousHome = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "ocx-cold-quota-"));
  const path = join(home, "codex-quota-cache.json");
  process.env.OPENCODEX_HOME = home;
  try {
    for (const [mutate, expected] of [
      [
        () => setAccountQuotaFromParsed("first", { resetCredits: 1 }),
        { weeklyPercent: 10, resetCredits: 1 },
      ],
      [() => updateAccountQuota("first", 30), { weeklyPercent: 30 }],
      [() => clearAccountQuota("first"), null],
    ] as const) {
      clearAccountQuota();
      const second = { weeklyPercent: 40, updatedAt: Date.now() };
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          quotas: {
            first: { weeklyPercent: 10, updatedAt: Date.now() },
            second,
          },
        }),
      );
      mutate();
      // Read the file, not getAccountQuota(), which would hydrate the cache.
      await Bun.sleep(350);
      const { quotas } = JSON.parse(readFileSync(path, "utf8"));
      expect(quotas.second).toEqual(second);
      if (expected) expect(quotas.first).toMatchObject(expected);
      else expect(quotas.first).toBeUndefined();
    }
  } finally {
    clearAccountQuota();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});
