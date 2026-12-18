# Docs And Release SOT

## Verified checkpoint (2026-10-14)

GitHub Release [v1.5.5](https://github.com/GroepOnline/opencodex/releases/tag/v1.5.5) was published 2026-10-14 01:33:49 UTC from tag `fb7d3a130257b9542b5adc10b740baf4c1a78c8a`; release notes report npm `@groeponline/opencodex@1.5.5` as `latest`. Later merges [#355](https://github.com/GroepOnline/opencodex/pull/355) and [#349](https://github.com/GroepOnline/opencodex/pull/349) exist on `main`, **not** in that published tag. Do not conflate current source, npm metadata, a deployed GUI, an installed third-party client, and an end-to-end model request. The [roadmap](../ROADMAP.md) owns changing delivery status; this document owns stable release and docs invariants.

## Public docs

The public documentation site lives in `docs-site/` and is built with Astro + Starlight. English is
served at the site root, Korean under `/ko`, and Simplified Chinese under `/zh-cn`.

Manual navigation is defined in `docs-site/astro.config.mjs`. When adding a public page, update the
sidebar and either add localized copies or intentionally accept Starlight fallback behavior.

## GitHub Pages

`.github/workflows/deploy-docs.yml` publishes the docs to:

```text
https://opencodex.chefgroep.online/
```

The workflow runs on `main` pushes touching `docs-site/**` or the workflow itself, builds
`docs-site`, uploads the artifact, and deploys with GitHub Pages.

[Decision Log]

- 목적과 의도: Serve this fork's public documentation on a ChefGroep hostname, proxied by Cloudflare.
- 기존 구현 및 제약 조건: Upstream Pages still owns `opencodex.me`. GitHub project Pages at `/opencodex` 404s root-relative `/_astro` assets. `ocx.chefgroep.online` is the live GUI tunnel, not docs.
- 검토한 주요 대안: Keep `groeponline.github.io/opencodex` as canonical; steal `opencodex.me`; put docs on the ocx tunnel.
- 선택한 방식: GitHub Actions Pages + custom domain `opencodex.chefgroep.online`, Cloudflare proxied CNAME to `groeponline.github.io`, root-relative assets. `ocx.chefgroep.online` stays the GUI.
- 다른 대안 대신 이 방식을 선택한 이유: Direct Pages hosting preserves the existing deployment and HTTPS lifecycle without adding a second proxy or redirect service.
- 장점, 단점 및 영향: Public links and canonical metadata become stable and branded. DNS and the Pages custom-domain setting are now deployment dependencies, and old hardcoded `/opencodex` links must not be reintroduced.

Local validation:

```bash
cd docs-site
bun install --frozen-lockfile
bun run build
```

## GitHub workflow map

| Workflow                                  | Trigger                                                                                          | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `.github/workflows/ci.yml`                | `pull_request`, `push` to `main`/`preview`, or manual dispatch when runtime/package paths change | Cross-platform runtime/package quality gate. The full `test` job (Bun) runs typecheck, the canonical test suite, the privacy scan, release-helper syntax check, GUI lint/build, and `ocx help` on Linux for ordinary push/PR validation and on Linux plus Windows for manual pre-release/tag validation. Desktop-client regression coverage runs on native Windows and macOS; `npm-global-smoke` (Node only, **no setup-bun**) builds package assets, packs the tarball, installs it globally, and runs `ocx help` to prove the bundled-Bun launcher works without a separate Bun install. |
| `.github/workflows/release.yml`           | Manual dispatch only                                                                             | npm publish/dry-run workflow. It requires the exact `GITHUB_SHA` to have a successful Cross-platform CI run before publish or dry-run.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `.github/workflows/deploy-docs.yml`       | `push` to `main` touching `docs-site/**` or the workflow, or manual dispatch                     | Build and publish the Astro/Starlight docs site to GitHub Pages.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `.github/workflows/service-lifecycle.yml` | `push` touching `src/service.ts`, `src/cli/index.ts`, or the workflow, or manual dispatch        | Linux systemd smoke test: install, verify, `ocx stop` stops the service, uninstall.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

The npm `preview` dist-tag is not an alternate integration branch.
Any temporary prerelease-preparation branch still targets `main`.
The workflow may retain a `preview` push trigger for compatibility; a
branch trigger does not create or authorize an integration branch.

Docs-only changes intentionally route through the docs workflow instead of the runtime CI gate. If a
docs change also edits runtime/package/release files, run the relevant local runtime checks before
push and let `ci.yml` provide the Linux/Windows confirmation. Service-related changes
(`src/service.ts`, `src/cli/index.ts`) additionally trigger the `service-lifecycle.yml` smoke test on Linux.

## Root README

The root READMEs are the concise product entrypoint. They should explain what opencodex does, how to
install/start it, where Codex state is touched, and where the full docs live. Deep implementation
invariants belong in `structure/`, not the README.

## Historical docs

`docs/` contains investigations and diagnostic notes. Do not treat it as the current public user
manual. When an investigation graduates into a maintained invariant, summarize it here under
`structure/` and link public workflows from `docs-site/`.

## Maintenance governance

`MAINTAINERS.md` is the source of truth for current project roles and the review and merge policy.
`.github/CODEOWNERS` declares default reviewers and repeats ownership for authentication, repository
automation, release, and governance paths where an explicit security review is required. GitHub
repository settings remain the source of truth for actual account permissions and protected-branch
enforcement. CODEOWNERS entries must name real GitHub users or teams with write access; validate
that GitHub reports no unknown-owner errors after changing the roster.

[Decision Log]

- 목적과 의도: Make project ownership and review authority discoverable without exposing credentials or treating a documentation file as an access-control mechanism.
- 기존 구현 및 제약 조건: Contribution and security docs referred to maintainers generically, while the repository had no maintainer roster or CODEOWNERS policy. GitHub permissions can change independently of the source tree.
- 검토한 주요 대안: Keep the roster only in GitHub settings; introduce a larger standalone governance charter; list raw GitHub permission levels in the repository.
- 선택한 방식: Add a concise maintainer roster and merge policy, use CODEOWNERS for review routing, and keep actual permission state authoritative in GitHub settings.
- 다른 대안 대신 이 방식을 선택한 이유: A two-maintainer project needs clear ownership and sensitive-path review rules but does not yet need a separate governance framework.
- 장점, 단점 및 영향: Contributors can identify reviewers and merge expectations directly from the repository. The roster must be updated when responsibilities change, and CODEOWNERS still requires branch-protection configuration to enforce approvals.

## Package runtime (bundled Bun)

The source runs on Bun, but the published package does **not** require a user-installed Bun.
`package.json` `bin` points at `bin/ocx.mjs` (a Node shim), and the Bun runtime ships as the `bun`
npm dependency (esbuild-style: a tiny main package plus platform-specific `@oven/bun-*`
`optionalDependencies`, finalized by the dependency's own `postinstall: node install.js`).

Invariants:

- `bin/ocx.mjs` resolves the bundled binary via `require.resolve("bun/package.json")` and a size gate
  (`>= 1 MB`) that rejects the ~450-byte placeholder stub left by `--ignore-scripts`/pnpm; it then
  lazy-runs `install.js` and execs `src/cli/index.ts` under Bun, propagating exit code and signal.
- `package.json` carries `"trustedDependencies": ["bun"]` so `bun install` runs the dependency's
  postinstall, and `"engines": { "node": ">=18" }` (Bun is no longer a user prerequisite).
- `src/service.ts` and `src/codex/shim.ts` bake `durableBunPath()` (the bundled binary, stable under
  the npm global prefix) into launchd/systemd/Task Scheduler and the Codex autostart shim, so those
  durable artifacts keep resolving across `ocx update`.
- Public docs (root READMEs + `docs-site` installation pages, all locales) state Node 18+ as the only
  prerequisite. Do not reintroduce "install Bun first" / "bun must be on PATH" guidance for npm users.

## Release workflow

Package release is npm-focused. `package.json` exposes `opencodex` and `ocx`, `prepublishOnly` runs
typecheck and GUI build. `scripts/release.ts` runs local typecheck, the canonical test suite, and
`bun run privacy:scan` before the mechanical version bump, protected pull-request admission,
Cross-platform CI wait, and GitHub Release workflow dispatch. The trusted release train deliberately isolates that verification: a read-only verification job
runs `--preflight-only` with no `GH_TOKEN`/`GITHUB_TOKEN`, while the publish job starts from a fresh
exact-candidate checkout with no dependency installation. In that clean publish workspace it creates
the mechanical version commit with `--prepare-only`, explicitly validates it through `scripts/pre-push.ts`
before the write token is exposed to the release helper, and then uses `--resume --publish --verified-preflight` for the write-token
phase. Repo-controlled tests, dependency tooling, checkout/merge hooks, and version-commit tooling
therefore never execute while the write-scoped token is present. Docs publishing is separate from npm release publishing.

`scripts/release-pr.ts` admits only a one-parent, package-version-only commit whose parent is the live
main SHA. It creates/reuses `release/v<version>-<baseSha12>` (or continues an already open exact legacy lane)
without force updates, inventories open same-version release PRs before creating another lane,
continues only the valid already-open lane, refuses conflicting or ambiguous lanes, validates same-repository PR
identity and exact head/base, dispatches full CI explicitly, and requests a normal SHA-pinned merge.
The resulting two-parent merge must preserve the candidate tree and version and still be live main.
Only then does an expected-old local ref update adopt the merged SHA for full main CI, service
lifecycle and the final `expected-sha` release dispatch. A retry can reuse a matching parent/tree/version
branch despite a different preparation timestamp; differing or ambiguous refs/PRs fail closed.

The trusted publish job adds only `pull-requests: write` to its existing permissions. Provider policy
must independently allow Actions-created PRs. Denial stops before merge/tag/publish, retaining the
isolated version branch for recovery; it does not cause a token fallback, administrative merge, or
policy mutation. A candidate already on remote main keeps the existing resume path. Main pushes and
the daily reconciliation retain their existing candidate selection and serialized execution.

## Release metadata invariants

Every npm release version must map cleanly across four surfaces:

| Surface        | Required state                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `package.json` | `version` equals the release workflow `version` input.                                                                   |
| npm registry   | `@groeponline/opencodex@<version>` does not exist before publish, then exists after publish with the requested dist-tag. |
| Git tag        | `v<version>` does not exist before publish, then points at the exact release commit.                                     |
| GitHub Release | `v<version>` does not exist before publish, then is created from the exact release commit.                               |

The release must fail before `npm publish` if npm, the Git tag, or the GitHub Release already has the
requested version. This prevents partial releases where npm is published but GitHub Release creation
fails afterward.

Do not force-move public version tags by default. If release metadata is already inconsistent, treat
the version as consumed and publish the next unused patch version instead. Only rewrite a public tag
after an explicit human decision that the public history rewrite is acceptable.

Manual preflight checks when debugging a release:

```bash
npm view @groeponline/opencodex@<version> version
git ls-remote origin refs/tags/v<version>
gh release view v<version>
```

If any of these commands reports an existing artifact for the requested version, stop before
publishing. For a non-destructive recovery, choose the next unused patch version and release that
version through `scripts/release.ts`.

## Cross-platform CI

`.github/workflows/ci.yml` is the ordinary quality gate for runtime/package changes. The full test
matrix is Linux for ordinary push/PR validation and Linux plus Windows for manual pre-release/tag
validation; native macOS coverage is the desktop-client regression subset, not the full test matrix.
The job families are:

```bash
bun install --frozen-lockfile
bun x tsc --noEmit
bun run test
bun run privacy:scan
bun build scripts/release.ts --target=bun --outdir=.tmp/ci-release-script-check
cd gui && bun install --frozen-lockfile && bun run lint && bun run build
bun run src/cli/index.ts help
```

and the Node-only global-install smoke path:

```bash
npm install
npm run build:gui
npm pack --json > pack.json
npm install -g ./groeponline-opencodex-*.tgz
ocx help
```

A parallel non-blocking Ubuntu `coverage` job outside `merge-gate` also runs an informational
coverage pass through `scripts/test.ts` with `OCX_TEST_COVERAGE=1`, which adds
`--coverage --coverage-reporter=lcov` and uploads `coverage/lcov.info` as
`test-coverage-ubuntu-shard-1`. Coverage collection and upload are non-blocking; ordinary test
failures still block CI. The canonical runner reports hang-kills, retries, and successful recovery
with attempt durations in Actions warnings and the step summary. The coverage pass raises the
runner's hang-kill boundary through `OCX_TEST_KILL_AFTER_MS` because instrumented, unsharded runs
are roughly twice as slow as the default boundary was calibrated for. Remote Ubuntu/RDP smoke tests
stay outside the default gate.

The Release workflow remains manual and publish-focused. Before any dry-run or publish step, it
checks that the exact release commit (`GITHUB_SHA`) already has a successful Cross-platform CI run.
This keeps release runs short and makes release a deployment of a verified commit rather than a
second CI pipeline.
