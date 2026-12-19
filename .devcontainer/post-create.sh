#!/usr/bin/env bash
# Idempotent source bootstrap for the coding devcontainer.
# The prod-like proxy path is repo-root compose.yml + scripts/healthz-smoke.sh.
set -euo pipefail

cd "$(dirname "$0")/.."

bash scripts/bootstrap-env.sh

if [ ! -f .env ]; then
  cp .env.example .env
fi
