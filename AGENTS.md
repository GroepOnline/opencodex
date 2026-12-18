# AGENTS.md

Guidance for AI agents (and humans) working on or reviewing this repository.

## What this project is

opencodex (`ocx`) is a universal provider proxy for OpenAI Codex and Claude Code:
one local proxy that lets Codex CLI/App/SDK and Claude Code use many LLM
providers (Claude, Gemini, Grok, DeepSeek, Ollama, and more). The runtime is
Bun-native TypeScript with no separate server compile step.

## Repository layout

- `src/` — proxy runtime: routing, provider adapters, config, management API.
- `tests/` — flat Bun tests (`tests/*.test.ts`); shared fixtures in
  `tests/helpers/`, broader scenarios in `tests/e2e-style/`.
- `gui/` — React + Vite dashboard; packaged output is served from `gui/dist`.
- `docs-site/` — public docs (Astro + Starlight), deployed to GitHub Pages.
- `structure/` — maintainer invariants and architecture notes; read before
  changing shared subsystems.
- `scripts/` — release and maintenance tooling; `scripts/release.ts` is the
  release authority.
- `devlog/` — maintainer-only planning and investigation notes. This is a
  **private submodule** (`GroepOnline/opencodex-internal`), not a directory of
  this repository. See "The `devlog` submodule" below.

Read the nearest nested `AGENTS.md` before changing files in a scoped
directory (`src/`, `gui/`, `docs-site/`, `scripts/`, `.github/`).

## The `devlog` submodule

Planning notes, triage matrices, and investigation artifacts live in the private
`GroepOnline/opencodex-internal` repository, wired in as the `devlog` submodule.
They quote live infrastructure state, provider behaviour, unfixed defects, and
internal triage reasoning, so a public clone should carry the runtime and its
docs and nothing else.

The pointer is deliberately **loose**, so a missing or stale `devlog` can never
fail a check:

- `.gitmodules` declares `ignore = dirty`, `update = none`, and `shallow = true`.
  A dirty or moved submodule working tree does not show up in `git status` on
  the parent, and `git submodule update` will not touch it unless asked
  explicitly.
- No workflow checks it out. `actions/checkout` runs without `submodules:`, so
  CI clones the public tree only and the private URL is never resolved.
- Nothing in the build, test, typecheck, or privacy-scan path reads from
  `devlog/`. Contributors without access see an empty directory and every gate
  still passes.
- `devlog/` stays listed in `.gitignore` for the working tree; the submodule
  gitlink is tracked, its contents are not.

Two rules keep it that way. Never commit anything under `devlog/` to _this_
repository — commit inside the submodule, then update the pointer here as a
separate commit. And never nest a git repository inside the submodule: a
`160000` gitlink in a tree that CI does not initialize breaks
`actions/checkout` for every contributor, which is exactly what happened before
this split.

## Security working notes

**Security work is done in scratch space, never in a tracked directory.** That
includes unreleased findings, severity assessments, draft advisories, exploit
or bypass reasoning, reproduction steps for an unfixed defect, and
pre-disclosure patch plans.

Use `.tmp/` in the working tree (already gitignored) or a `mktemp -d` path.
`devlog/` is **not** an acceptable location, and neither is a private
repository: both get cloned across machines and CI, both outlive the embargo,
and neither history is practical to purge afterwards.

Only the published outcome reaches a repository — the fix itself, its
regression test, the release note, the advisory once it is public. Draft the
advisory in scratch space and delete the scratch directory once the advisory is
live.

This applies to `AGENTS.md`-following agents as much as to humans. If a task
asks you to write up a security finding, put the write-up in scratch space and
say where it is; do not add it to `devlog/`, `structure/`, or `docs-site/`.

## Native Codex + OpenCodex coexistence invariant

OpenCodex extends native Codex; it does not replace the native OpenAI identity or create a second
authority for native model metadata.

- On the normal loopback install, keep Codex's built-in `openai` provider identity and the user's
  ordinary ChatGPT/Codex login. Route it through OCX with the managed `openai_base_url` override;
  do not re-tag native threads to an OCX provider.
- While OCX owns active routing, `$CODEX_HOME/opencodex-catalog.json` is the only active merged
  catalog. Never create or point Codex at parallel merge files such as
  `~/.codex/model-catalogs/native-plus-ocx.json`.
- Managed sync/build must target that canonical catalog **before** config injection. Never use the
  current root `model_catalog_json` as an OCX write target: it may still be the user's pre-OCX
  catalog. Cache invalidation must consume the exact catalog path written by the same sync.
- Restore/eject may restore a user-owned catalog pointer from the journal, but catalog cleanup must
  still target only the canonical OCX-managed catalog. Never strip routed rows from that restored
  user catalog.
- Bare native OpenAI rows must come from authoritative native discovery for the installed Codex
  client/account and retain upstream capability metadata. In particular, do not drop or synthesize
  `context_window`, reasoning ladders, `supports_search_tool`, `tool_mode`, or
  `use_responses_lite` for newly rolled-out models.
- If the OCX merged catalog cannot be materialized, or it does not contain the currently selected
  bare native GPT/Codex model, prefer Codex's native catalog over generic fallback metadata or a
  stale/custom root `model_catalog_json`. The injection journal preserves the user's prior
  config/catalog pointer and restores it on stop/eject.
- A user-owned external `model_provider` or root `openai_base_url` remains an ownership boundary;
  OCX must not silently take it over.

Any change to injection, catalog sync, native discovery, install/start/ensure, or restore must keep
these invariants covered by focused regression tests.

## Commands

```bash
bun install
bun run setup:hooks    # activate Husky git hooks
bun run typecheck      # bun x tsc --noEmit && bun x tsc -p tsconfig.check.json --noEmit (strict)
bun run lint:root      # root ESLint (eslint .)
bun run format:check   # repo-wide Prettier check (bun x prettier --check .)
bun run test           # full tests/ suite
bun run lint:gui       # GUI eslint
bun run privacy:scan   # credential/privacy scan used by CI
bun run build:gui      # Vite GUI build
```

Run `bun run typecheck`, `bun run lint:root`, `bun run format:check`, and
`bun run test` before proposing or approving any non-trivial change. CI runs
these across Linux, Windows, and macOS (with `static-checks` running in parallel
with `test`).

## Cursor Cloud

`.cursor/environment.json` is the Cloud Agent environment source of truth for
this repository. The default base image does not include Bun. `install`
reads the Bun version pinned in `.bun-version`, installs it into `$HOME/.bun/bin`
when that exact version is missing, links `bun` and `bunx` into `/usr/local/bin`
so non-login agent shells can find them, and runs `bash scripts/bootstrap-env.sh`
(shared with `.devcontainer/post-create.sh`) to execute frozen-lockfile installs
for the repo root and `gui/` and activate Husky hooks via `bun run setup:hooks`.

After the feature-branch checkout, `start` runs `bash scripts/bootstrap-env.sh`
to refresh the root and GUI lockfile installs and git hooks, then rebuilds `gui/dist` from the checked-out code so the dashboard
matches that branch rather than the base image. `start` then launches the gateway with `bun run src/cli/index.ts start --port 10100 --proxy-only`
when `http://127.0.0.1:10100/healthz` is not already an OpenCodex identity.
`--proxy-only` leaves Codex config, shell hooks, and client launchers unchanged.
The process stays in the foreground. A second boot skips startup only when
`/healthz` is valid JSON with both `status: "ok"` and `service: "opencodex"`.
Malformed, unavailable, or foreign responses do not suppress startup.

## Live checkouts

A deployed working tree (for example the fleet proxy checkout) is never a
working copy you edit. Rescue snowflake changes onto a branch, push, then check
that branch out so HEAD is named and the tree is clean. Never `git reset --hard`
while porcelain is dirty, and never deploy a tag that is not a descendant of
live HEAD.

`scripts/assert-live-checkout-safe.sh <checkout-dir> [target-sha]` refuses a dirty
tree, and if a target SHA is given refuses unless `HEAD` is an ancestor of that
SHA (would drop live-only commits). `ocx doctor` and `__startup-health` report
sha / branch / detached / dirty only — never the diff.

## Branch policy

- `main` — the single integration branch and the target for every pull request.
- `dev` — retired on 2026-10-01. Its content had fully landed on `main`
  (#181) and the branch was deleted. The `dev` → `main` promotion exception
  and the `dev` CI lanes were removed with it; do not recreate `dev` as an
  integration or feature base.
- `preview` is an npm prerelease dist-tag, not a second integration branch. Use a short-lived topic branch for prerelease preparation and target `main`.

Bun-native TypeScript on `main` is the only runtime line. If native code
returns, the expectation is an incremental module (for example Rust via N-API)
landing on `main`, not a second full-runtime branch.

Stacked child pull requests that target another **open** PR's head branch are
an intentional review workflow, not an alternate integration line. The
**`enforce-target`** check skips the wrong-base gate for those children; after
the parent lands or closes, retarget the child to `main`.

Rebase pull requests are welcome. Bringing a stale branch onto the current head
is ordinary maintenance — open it as a normal pull request and name the source
commits in the description.

The **`enforce-target`** CI check accepts **`main`** as the only integration
base. The same-repository **`dev`** → **`main`** promotion leftover exception
was removed from the check when `dev` was retired. It rejects empty, thin, or
malformed descriptions and heads that are 20 or more commits behind
their pull-request base; authors with repository push permission skip the
ancestry check only. Required technical checks apply even when branch
protection is not configured. External approval is advisory, never a blocker.

[`MAINTAINERS.md`](./MAINTAINERS.md) is authoritative for review and merge
policy (review, CI requirements, security analysis, promotion). This file
summarizes; it never overrides it.

During authorized implementation and PR/release completion, a valid in-scope
finding means repair plus verification, not a report-only stopping point.
Continue the inspect → fix → test → land loop while safe authorized work remains.
Explicit read-only requests remain read-only. Never fabricate independent review
or bypass actual repository permissions; do not wait for an external reviewer.

## Review guidelines

These rules apply to all code reviews on this repository, including automated
reviewers (Codex, CodeRabbit).

- **Language:** always review in English, regardless of the PR or issue
  language. Be detailed and specific: name the file and line, describe the
  concrete failure mode, and suggest a fix. Avoid vague or purely stylistic
  commentary.
- **Branch targeting:** flag any pull request that does not target `main`
  (stacked children are the only exception).
- **Security boundary (highest priority):** changes touching authentication,
  credential/token handling, OAuth flows, GitHub Actions workflows, release
  automation (`scripts/release.ts`, `.github/workflows/release.yml`), or
  dependency installation require explicit security analysis per
  `MAINTAINERS.md`. Treat token logging/serialization, secret exposure,
  workflow permission escalation, and mutable third-party action refs as
  release blockers.
- **Runtime constraints:** the proxy is Bun-native. Flag Node-only APIs,
  assumptions about a compile step, or code paths that break `bun run
typecheck` / `bun run test`.
- **Tests:** behavior changes in `src/` need a focused regression test near
  the existing tests for that subsystem. Shared routing, adapter, config, or
  server changes need the full suite green.
- **Docs sync:** user-facing behavior changes should update `docs-site/` (and
  keep translated locales from contradicting the English source).
- **Privacy:** `bun run privacy:scan` must stay green; never introduce
  logging of request bodies, API keys, or account identifiers.

## Agent skills

### Issue tracker

Issues are tracked in Linear through the MCP workflow; GitHub Issues are not used. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the canonical labels `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

This repository uses a single-context domain layout with root `CONTEXT.md` (when present) and `docs/adr/`. See `docs/agents/domain.md`.

Compound Engineering overlay: `.compound-engineering/` (tracked `config.yaml`, gitignored `config.local.yaml`). Artifact root `.compound-engineering/artifacts/`. Portable skills `~/.agents/skills/ce-*`; native Cursor plugin is fallback only when this overlay is absent.
