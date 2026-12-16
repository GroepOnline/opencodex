---
title: Contributing
description: Develop opencodex — setup, layout, conventions, and how to add a provider or adapter.
---

## Setup

Source development requires the `bun` CLI on your `PATH`. The published npm package bundles its own
Bun runtime for users, but this checkout's scripts run through your local Bun installation.

```bash
git clone https://github.com/GroepOnline/opencodex.git
cd opencodex
bun install
bun run start        # proxy + packaged dashboard on localhost:10100
bash scripts/healthz-smoke.sh
bun run dev:proxy    # proxy API in dev mode
bun run dev:gui      # dashboard dev server (another terminal)
bun run typecheck    # bun x tsc --noEmit
bun run test         # bun test ./tests/
```

`bun run dev` remains an alias for `bun run dev:proxy`. The dashboard dev server is `bun run dev:gui`;
the packaged dashboard at `GET /` is produced by `bun run build:gui` (`gui/dist`).

To run the same Compose path production uses (image + file-backed token +
`127.0.0.1:10100/healthz`), copy [`.env.example`](https://github.com/GroepOnline/opencodex/blob/main/.env.example)
to `.env`, create a local token file, and `docker compose up -d --build`.
Dev Container setup is in [`.devcontainer/`](https://github.com/GroepOnline/opencodex/tree/main/.devcontainer).
Operator notes and Authentik OIDC (`chefgroep-ocx-oidc`; issuer
APPLY DONE 2026-09-18; consumer JWKS + `/oauth/login`; Cloudflare Access
remains the live public-host gate until the cutover checklist) are in
[`deploy/container/README.md`](https://github.com/GroepOnline/opencodex/blob/main/deploy/container/README.md).

## Git hooks

`bun install` runs Husky via the `prepare` script and installs committed hooks from
`.husky/` (pre-commit and pre-push). If hooks are missing after clone, run `bun run setup:hooks`
once.

- **Pre-commit:** runs `lint-staged` (Prettier on staged files) and
  `scripts/pre-commit.ts`, failing closed on formatting/lint errors, conflict
  markers, `bun run privacy:scan` / secret checks, and GUI ESLint for staged
  `gui/` changes. Do not bypass hooks with `--no-verify`.
- **Pre-push:** runs `scripts/pre-push.ts` and fails closed unless both a
  tree-bound verification receipt (`bun run verify:gate`) and an independent
  pre-push review receipt (`bun scripts/verify-receipt.ts write-review`) match
  the exact pushed tree SHA (`git rev-parse HEAD^{tree}`). `bun run verify:gate`
  (`scripts/verify-gate.sh`) runs the full local CI parity gate (`security-scan`,
  `privacy:scan`, `typecheck`, Prettier check, `test`, GUI tests,
  `lint:design-tokens`, GUI build, release-helper smoke, CLI help smoke,
  `doctor:gui:if-changed`, `bun audit --audit-level=high`, and docs build when
  relevant) with a 40-minute limit matching the CI verification job. Do not use
  `git push --no-verify`.

  The only receipt exemption is the maintainer-controlled release train's
  mechanical version commit: the hook recognizes that commit only when the exact
  release-train workflow context, GitHub Actions bot identity, triggering parent
  SHA, and a `package.json`-only stable semver increase all match. Publication
  still requires exact-SHA cross-platform CI, service lifecycle, and the release
  workflow's `expected-sha` check. This exception never applies to ordinary
  human or agent pushes.

## Build and test commands

The root package is Bun-native TypeScript; there is no separate server compile step. Use the checked-in
scripts so local commands match CI:

```bash
bun run typecheck                 # strict TypeScript check
bun run test                      # complete tests/ suite
bun test tests/router.test.ts     # focused test file
bun run build:gui                 # Vite GUI build + package preparation
bun run privacy:scan              # credential/privacy scan used by CI
bun run prepare:package           # refresh package launchers/assets
```

Most tests are flat `tests/*.test.ts` Bun tests. `tests/helpers/` contains shared fixtures and
`tests/e2e-style/` contains broader native-parity scenarios. Keep a focused regression near the
existing tests for the subsystem you change; run the full suite for shared routing, adapters, config,
or server behavior.

The docs site you're reading lives in `docs-site/` (Astro + Starlight):

```bash
cd docs-site && bun install && bun dev
```

## Docs publishing

The public docs publish to GitHub Pages at <https://opencodex.chefgroep.online/>. The
`.github/workflows/deploy-docs.yml` workflow runs on `main` pushes that touch `docs-site/**` or the
workflow itself, builds `docs-site`, and deploys the generated site. Before pushing docs changes,
run:

```bash
cd docs-site
bun install --frozen-lockfile
bun run build
```

## CI and releases

GitHub Actions intentionally stay small:

- **Cross-platform CI** (`.github/workflows/ci.yml`) runs on pull requests and `main` pushes that
  touch runtime, tests, package, script, TypeScript, or workflow files. Its Bun matrix covers Linux,
  Windows, and macOS with install, typecheck, tests, privacy scan, a release-helper build smoke, GUI
  build, and `ocx help`. A second three-OS lane proves npm global install works without a separately
  installed Bun by using the package's bundled runtime.
- **Release** (`.github/workflows/release.yml`) is manual. It does not act as a second full CI
  pipeline; before dry-run or publish it requires the exact release commit (`GITHUB_SHA`) to already
  have a successful Cross-platform CI run.

Use the helper for releases:

```bash
bun run release <version>           # commits/pushes the bump; publish workflow is dry-run by default
bun run release <version> --publish # publish after the CI-gated dry run is understood
bun run release:watch               # watch the newest Release workflow run
```

## Branches

- `main` is the single integration branch. Branch from its current
  tip and target it in your pull request.
- `dev` was retired on 2026-10-01. Do not target or recreate it.
- `preview` is an npm prerelease **dist-tag**, not a standing
  integration branch. Use an isolated topic branch for prerelease work;
  merging it does not publish anything. See
  [Versioning](https://github.com/GroepOnline/opencodex/blob/main/VERSIONING.md).

The `dev2-go` line that carried the Go native port has been retired, and the
dual-track carry policy with it. Its history is published read-only at
[GroepOnline/opencodex-go-archive](https://github.com/GroepOnline/opencodex-go-archive).
Bun-native TypeScript on `main` is the single runtime line.

Rebase pull requests are welcome. Bringing a stale branch onto the current head
is normal contribution rather than noise — note the source commits in the
description.

## Pull requests

- Target **`main`** — the only integration branch. The **`dev`** branch is
  retired and deleted; the required **`enforce-target`** check accepts **`main`**
  as the sole integration base.
- Branch from the current **`main`** tip. The required **`enforce-target`** check rejects heads that are 20 or more commits behind **`main`**.
- Write a real description: a **Summary** of what changed and why, plus a **Test plan** (or equivalent substance). Empty bodies, placeholder-only text, and descriptions that use escaped `\n` instead of real line breaks fail the check.
- The PR target enforcer and labeler use **`pull_request_target`** with trusted default-branch scripts; other PR checks use their configured triggers. Changes to those default-branch policy workflows become active only after landing on `main`.

## Project maintainers

The current maintainers, their responsibilities, and the review and merge policy are documented in
[`MAINTAINERS.md`](https://github.com/GroepOnline/opencodex/blob/main/MAINTAINERS.md). GitHub review
ownership for the repository and security-sensitive paths is declared in `.github/CODEOWNERS`.

## Security reporting

Do not disclose unpublished vulnerabilities or real credentials in a public issue.
Use [private vulnerability reporting](https://github.com/GroepOnline/opencodex/security/advisories/new)
and read the repository [security policy](https://github.com/GroepOnline/opencodex/blob/main/SECURITY.md).

## Conventions

- **ES Modules only** (`import`/`export`), TypeScript, `strict` mode. Keep `bun x tsc --noEmit` clean.
- **~500 lines per file max** — split by responsibility (the `web-search/` and `vision/` sidecars are
  good examples of small, focused modules behind a single `index.ts`).
- **Handle async errors at boundaries** — sidecars never throw into the request path; they degrade to
  a graceful marker.
- **Structure SOT** — current maintainer invariants live in `structure/`. Keep public user workflows
  in `docs-site/` and historical investigation notes in `docs/`.
- **Preserve exports** — other modules may depend on them.

## Adding a provider to the catalog

All provider pickers and seeds derive from the canonical registry (`src/providers/registry.ts`):

```ts
{
  id: "my-provider",
  label: "My Provider",
  baseUrl: "https://api.example.com/v1",
  adapter: "openai-chat",
  authKind: "key",
  dashboardUrl: "https://example.com/keys",
  models: ["model-a", "model-b"],
  defaultModel: "model-a",
  noVisionModels: ["model-a"],   // text-only models → vision sidecar describes images
},
```

`src/providers/derive.ts` feeds that entry into `ocx init`, `ocx provider`, dashboard presets,
API-key login, and OAuth config seeds. `enrichProviderFromCatalog()` copies model metadata and
capability classifications onto the saved provider config. OAuth protocol implementations still
live in `src/oauth/`; registry metadata alone is not an OAuth flow.

### Evidence required for a canonical preset

A registry entry is a maintained promise: opencodex ships the destination that a user's API key is
sent to. A preset therefore needs primary-source evidence, not a working code path. Pull requests
that add or promote a provider must supply all of the following in the description:

- **The documented OpenAI-compatible endpoints.** Link the vendor's own API reference for the chat
  endpoint and, when the entry sets `liveModels: true`, for authenticated `GET /v1/models`. A
  passing fixture test is not a substitute: it proves our code shape, not the upstream contract.
- **Terms of service and the operating legal entity.** An empty or placeholder legal page does not
  establish who runs the endpoint or under what terms user traffic is handled.
- **Resale or routing authorization for aggregators.** A gateway that sells access to Claude, GPT,
  Gemini, or other third-party models should show its authorization to route to them. Users read a
  built-in preset as a maintained route, not as an unverified reseller.
- **A named maintenance owner.** State who updates the preset when the base URL, authentication, or
  catalog contract changes, and how a break will be reported.
- **A citable verification date.** Record the primary source and the date it was checked, the same
  way `lastVerified` works in `docs/providers/free-directory.ts`. A date on an unverified row asserts
  provenance nobody produced.

Contributors adding their own service are welcome, and several current presets arrived that way.
Disclose the affiliation in the pull-request description so reviewers can weigh it; affiliation is
not a reason for rejection, and it does not lower the evidence bar either.

When the evidence is incomplete, the honest home is a reference row in
`docs/providers/free-directory.ts` rather than the canonical registry. Directory rows carry an
explicit `verification` grade (`official`, `primary`, `unverified`) and are inert: users can still
reach the service through the custom OpenAI-compatible flow, while opencodex avoids advertising a
preset it cannot stand behind. Promote the row to the registry once the evidence above exists.

## Adding an adapter

Implement `ProviderAdapter` (see [Adapters](/opencodex/reference/adapters/)) in `src/adapters/`,
register its name in `src/server/adapter-resolve.ts`, and bridge its output to internal
`AdapterEvent`s. Reuse `image.ts` for image handling and follow `openai-chat.ts` for ordinary
streaming/tool calls; use `fetchResponse` only when the adapter owns transport retries, or `runTurn`
for a genuinely bidirectional transport such as Cursor. Add focused tests under `tests/` and export
the factory from `src/index.ts` when it belongs to the public package API.

## Verify before you claim done

Run the narrowest command that proves your change — `bun run typecheck` for types, a focused
`bun test tests/<name>.test.ts` or runtime probe for behavior, then the broader gates appropriate to
the affected surface. opencodex favors small, verifiable commits over large batches.
