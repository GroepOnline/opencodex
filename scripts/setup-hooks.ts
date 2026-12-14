/**
 * Ensures Husky git hooks are active after clone.
 * Normally automatic via `bun install` → prepare → husky.
 * Run manually if hooks are missing: bun run setup:hooks
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");

try {
  execFileSync("git", ["rev-parse", "--git-dir"], {
    cwd: repoRoot,
    stdio: "ignore",
  });
} catch {
  console.error("setup-hooks: must be run from inside a git repository.");
  process.exit(1);
}

execFileSync(process.execPath, ["x", "husky"], {
  cwd: repoRoot,
  stdio: "inherit",
});
console.log("Husky hooks installed (.husky/pre-commit and .husky/pre-push).");
console.log(
  "Pre-commit fails closed on formatting/lint errors, conflict markers, privacy/secret leaks, and GUI lint.",
);
console.log(
  "Pre-push fails closed unless tree-bound verify:gate and independent pre-push review receipts match HEAD^{tree}; only the narrowly validated release-train mechanical version commit is exempt.",
);
