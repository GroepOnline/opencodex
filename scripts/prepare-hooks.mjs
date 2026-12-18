/**
 * Git-aware, fail-closed Husky hook installer for `package.json#prepare`.
 *
 * - Outside a git checkout (e.g. an npm tarball or source archive without `.git`),
 *   skips cleanly and exits 0 so `npm-global-smoke` and non-git installs succeed.
 * - Inside a git checkout, runs Husky fail-closed without masking errors.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = resolve(scriptDir, "..");

/**
 * @typedef {object} PrepareHooksOptions
 * @property {string} [repoRoot]
 * @property {string} [huskyBin]
 * @property {typeof execFileSync} [execFileSyncFn]
 * @property {typeof existsSync} [existsSyncFn]
 */

/**
 * @param {PrepareHooksOptions} [options]
 * @returns {"installed" | "skipped"}
 */
export function runPrepareHooks(options = {}) {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const huskyBin =
    options.huskyBin ?? join(repoRoot, "node_modules", "husky", "bin.js");
  const execFileSyncFn = options.execFileSyncFn ?? execFileSync;
  const existsSyncFn = options.existsSyncFn ?? existsSync;

  try {
    execFileSyncFn("git", ["rev-parse", "--git-dir"], {
      cwd: repoRoot,
      stdio: "ignore",
    });
  } catch (error) {
    if (!existsSyncFn(join(repoRoot, ".git"))) {
      return "skipped";
    }
    throw error;
  }

  if (!existsSyncFn(huskyBin)) {
    throw new Error(
      `prepare-hooks: husky binary not found at ${huskyBin}; run 'bun install' or 'npm install' to install devDependencies.`,
    );
  }

  execFileSyncFn(process.execPath, [huskyBin], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  return "installed";
}

const isMain =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  runPrepareHooks();
}
