#!/usr/bin/env sh
# Single local CI parity gate for GroepOnline/opencodex.
# Mirrors .github/workflows/ci.yml, security-audit.yml, design-system-contract.yml,
# and react-doctor.yml, then writes a tree-bound verification receipt on clean pass.
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT" || exit 1

# Prefer the repo-pinned Bun runtime installed under node_modules/.bin.
if [ -x "$REPO_ROOT/node_modules/.bin/bun" ]; then
  PATH="$REPO_ROOT/node_modules/.bin:$PATH"
  export PATH
fi

if ! command -v bun >/dev/null 2>&1; then
  echo "verify-gate: bun is required on PATH (or installed in node_modules/.bin/bun)." >&2
  exit 1
fi

BUN_VERSION="$(bun --version)"
echo "verify-gate: starting full CI parity gate (bun $BUN_VERSION)"

PASSED_CHECKS=""
record_check() {
  if [ -z "$PASSED_CHECKS" ]; then
    PASSED_CHECKS="$1"
  else
    PASSED_CHECKS="${PASSED_CHECKS},$1"
  fi
}

run_step() {
  step_name="$1"
  shift
  echo "verify-gate: [step] $step_name"
  "$@"
  record_check "$step_name"
}

check_changed_format() {
  base_ref=""
  if git rev-parse --verify origin/main >/dev/null 2>&1; then
    base_ref="origin/main"
  elif git rev-parse --verify main >/dev/null 2>&1; then
    base_ref="main"
  fi

  if [ -z "$base_ref" ]; then
    echo "verify-gate: no main/origin/main ref for changed-file format diff; skipping"
    return 0
  fi

  changed_files="$(git diff --name-only --diff-filter=ACMR "${base_ref}...HEAD" || true)"
  if [ -z "$changed_files" ]; then
    echo "verify-gate: no changed files vs $base_ref for Prettier check"
    return 0
  fi

  # Check only existing files that Prettier supports.
  tmp_list="$(mktemp)"
  printf '%s\n' "$changed_files" | while IFS= read -r rel_path; do
    if [ -n "$rel_path" ] && [ -f "$rel_path" ]; then
      printf '%s\n' "$rel_path" >> "$tmp_list"
    fi
  done

  if [ ! -s "$tmp_list" ]; then
    rm -f "$tmp_list"
    return 0
  fi

  # shellcheck disable=SC2046
  if ! xargs bun x prettier --ignore-unknown --check < "$tmp_list"; then
    rm -f "$tmp_list"
    echo "verify-gate: formatting check failed. Run 'bun x prettier --write' on changed files." >&2
    return 1
  fi
  rm -f "$tmp_list"
}

run_gui_tests() {
  (cd "$REPO_ROOT/gui" || exit 1; bun test tests --isolate)
}

run_gui_lint_and_tokens() {
  (cd "$REPO_ROOT/gui" || exit 1; bun run lint:design-tokens)
}

run_gui_build() {
  (cd "$REPO_ROOT/gui" || exit 1; bun run build)
}

run_release_helper_check() {
  bun build scripts/release.ts --target=bun --outdir=.tmp/ci-release-script-check
}

run_cli_help_smoke() {
  bun run src/cli/index.ts help >/dev/null
}

run_bun_audit() {
  bun audit --audit-level=high
  (cd "$REPO_ROOT/gui" || exit 1; bun audit --audit-level=high)
}

run_docs_build_if_relevant() {
  base_ref=""
  if git rev-parse --verify origin/main >/dev/null 2>&1; then
    base_ref="origin/main"
  elif git rev-parse --verify main >/dev/null 2>&1; then
    base_ref="main"
  fi

  docs_changed=""
  if [ -n "$base_ref" ]; then
    docs_changed="$(git diff --name-only "${base_ref}...HEAD" -- docs-site/ || true)"
  fi

  if [ -n "$docs_changed" ] || [ -d "$REPO_ROOT/docs-site/node_modules" ] || [ "${OCX_VERIFY_DOCS:-0}" = "1" ]; then
    (cd "$REPO_ROOT/docs-site" || exit 1; bun install --frozen-lockfile && bun run build)
  else
    echo "verify-gate: docs-site unchanged and docs-site/node_modules absent; skipping docs build"
  fi
}

run_verify_receipt_if_present() {
  if [ "${OCX_PREFLIGHT_INNER:-0}" = "1" ]; then
    echo "verify-gate: running inside run_stitch_preflight; deferring manifest receipt check"
    return 0
  fi
  if [ -f "$REPO_ROOT/.stitch/verified-manifest.json" ]; then
    bun run src/cli/index.ts verify-receipt --repo "$REPO_ROOT"
  else
    echo "verify-gate: .stitch/verified-manifest.json not present yet; skipping manifest verification"
  fi
}

run_step "security-scan" bun scripts/security-scan.ts
run_step "source-quality" bun run check:source-quality
run_step "domain-proof" bun scripts/domain-proof.ts
run_step "verify-receipt" run_verify_receipt_if_present
run_step "typecheck" bun run typecheck
run_step "lint-src" bun run lint:src
run_step "root-lint" bun run lint:root
run_step "unused-imports" bun run lint:imports
run_step "format-check" check_changed_format
run_step "test" bun scripts/ci-test-shard.ts 0 1
run_step "gui-test" run_gui_tests
run_step "gui-lint-design-tokens" run_gui_lint_and_tokens
run_step "gui-build" run_gui_build
run_step "release-helper-build" run_release_helper_check
run_step "cli-help-smoke" run_cli_help_smoke
run_step "doctor-gui-if-changed" bun run doctor:gui:if-changed
run_step "bun-audit" run_bun_audit
run_step "docs-build" run_docs_build_if_relevant

if [ -n "$(git status --porcelain --ignore-submodules=dirty)" ]; then
  if [ "${OCX_PREFLIGHT_INNER:-0}" = "1" ]; then
    echo "verify-gate: all checks passed inside run_stitch_preflight (tree-bound receipt deferred until commit)."
    exit 0
  fi
  echo "verify-gate: all checks passed, but working tree is dirty — skipping tree-bound receipt." >&2
  echo "verify-gate: commit your changes and re-run 'bun run verify:gate' before pushing." >&2
  exit 1
fi

bun scripts/verify-receipt.ts write-verify --repo "$REPO_ROOT" --checks "$PASSED_CHECKS"
echo "verify-gate: PASS — tree-bound verification receipt recorded for $(git rev-parse HEAD^{tree})"
