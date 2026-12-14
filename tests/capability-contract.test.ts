import { expect, test } from "bun:test";
import { testUnless } from "./helpers/conditional-test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function canCreateSymlink(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "ocx-capability-"));
  try {
    const target = join(dir, "target");
    writeFileSync(target, "capability probe\n");
    symlinkSync(target, join(dir, "link"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Capability-dependent security tests may remain unregistered on a platform where
// they are irrelevant, but the CI lanes that supply coverage must positively prove
// the capability exists. Otherwise a missing runner tool could silently erase the
// check while the zero-skip gate still passes.
testUnless(
  process.env.GITHUB_ACTIONS !== "true",
  "CI test lanes provide the capabilities their conditional security tests require",
  () => {
    const matrixOs = process.env.MATRIX_OS;
    expect(["ubuntu-latest", "windows-latest"]).toContain(matrixOs);

    if (matrixOs === "ubuntu-latest") {
      expect(Boolean(Bun.which("bash"))).toBe(true);
      expect(Boolean(Bun.which("python3"))).toBe(true);
      expect(Boolean(Bun.which("node"))).toBe(true);
      expect(canCreateSymlink()).toBe(true);
    }

    if (matrixOs === "windows-latest") {
      expect(Boolean(Bun.which("pwsh"))).toBe(true);
      expect(Boolean(Bun.which("node"))).toBe(true);
    }
  },
);
