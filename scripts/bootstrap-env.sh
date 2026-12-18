#!/usr/bin/env bash
# Shared idempotent environment bootstrap for devcontainers and cloud agents.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

bun install --frozen-lockfile
bun install --frozen-lockfile --cwd gui
bun run setup:hooks
