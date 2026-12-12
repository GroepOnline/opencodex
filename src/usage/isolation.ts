import { lstatSync, readlinkSync } from "node:fs";
import {
  dirname,
  isAbsolute,
  join,
  parse,
  resolve,
  sep,
} from "node:path";
import { tmpdir } from "node:os";

const MAX_SYMLINK_DEPTH = 40;

function resolveSymlinkAliases(path: string, depth = 0): string {
  const resolved = resolve(path);
  if (depth >= MAX_SYMLINK_DEPTH) return resolved;

  const { root } = parse(resolved);
  const segments = resolved.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      if (!lstatSync(current).isSymbolicLink()) continue;
      const target = readlinkSync(current);
      const targetPath = isAbsolute(target)
        ? target
        : resolve(dirname(current), target);
      current = resolveSymlinkAliases(targetPath, depth + 1);
    } catch {
      // Missing ancestors are valid future destinations; compare their spelling as-is.
    }
  }
  return current;
}

function canonicalPath(path: string): string {
  return resolve(resolveSymlinkAliases(path));
}

function isPathInside(path: string, root: string): boolean {
  const resolved = canonicalPath(path);
  const resolvedRoot = canonicalPath(root);
  return (
    resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${sep}`)
  );
}

/**
 * Refuse usage.jsonl writes that would land in the operator's live home.
 *
 * Tests historically called `appendUsageEntry` with `OPENCODEX_HOME` unset, so
 * `getConfigDir()` resolved to `~/.opencodex` and fixtures polluted production.
 * Active only when a test preload (or `BUN_TEST`) marked the process.
 */
export function assertUsageLogPathIsolatedForTests(path: string): void {
  const inTests =
    Boolean(process.env.OPENCODEX_TEST_HOME?.trim()) ||
    process.env.BUN_TEST === "1";
  if (!inTests) return;

  const realHome = process.env.OPENCODEX_REAL_HOME?.trim();
  if (realHome) {
    const liveDir = resolve(join(realHome, ".opencodex"));
    if (isPathInside(path, liveDir)) {
      throw new Error(
        "usage.jsonl write escaped test isolation: refused the live OPENCODEX home",
      );
    }
  }

  if (!isPathInside(path, tmpdir())) {
    throw new Error(
      "usage.jsonl write escaped test isolation: destination is not under the system temp directory",
    );
  }
}
