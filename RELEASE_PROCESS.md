# RELEASE_PROCESS.md

How to ship a new version of `@groeponline/opencodex` to npm. Follow this end-to-end; the release
helper automates the whole path but every step below is also executable by hand.

## Prerequisites

- Working tree clean, on `main`.
- `gh` CLI installed and authenticated with permission to create and merge ordinary pull requests.
- Enterprise, organization, and repository policy must allow that identity to create pull requests.
  The automated train uses `GITHUB_TOKEN` with `pull-requests: write` only in its trusted publish job;
  adding this scope cannot override a provider policy that disables Actions-created pull requests.
- No earlier version with the same number on npm, on the `v<version>` Git tag, or on GitHub
  Releases — the helper refuses to proceed if any of the three already exists.

## Automated main release train (npm + GHCR)

Releasable merges on `main` trigger `.github/workflows/release-train.yml`.
The baseline is the latest **published GitHub Release** rather than the highest git
tag, because this repository retains historic upstream v2.x tags unrelated to the
current published v1.x package.
A daily reconciliation (`17 6 * * *` UTC) catches missed events. A push to
`main` still releases immediately. The train is serialized and
restricted to `main`, and skips docs-only changes.
Unpublished release candidates can resume at their exact commit with
`bun scripts/release.ts --resume --publish` without another version bump.

The release requires typecheck, isolated tests, privacy scan, manual full-platform CI
and Service lifecycle, then `release.yml` with an exact SHA. It publishes npm,
the GitHub Release and both linux/amd64 and linux/arm64 GHCR image variants.
The train validates the tag's immutable image digest artifact and independently
inspects the OCI manifest for both `linux/amd64` and `linux/arm64`. npm alone is
never sufficient for a successful release.

A new version lands through a normal protected pull request from `release/v<version>-<baseSha12>`;
an already open exact legacy `release/v<version>` lane may be continued only when its parent,
tree, and version already match. Before creating a base-suffixed lane, the helper inventories open same-version release
pull requests; a valid already-open lane is continued, while conflicting or ambiguous lanes stop the run
instead of opening a duplicate.
`GITHUB_TOKEN`-authored branches and pull requests do not start their own push/PR workflows,
so the helper dispatches full CI explicitly for the exact topic SHA. It then requests a normal
merge pinned to that SHA, verifies the actual merge commit, and dispatches full CI and service
checks again on that merged SHA before publication. The separate private production deployment
remains gated.

If policy rejects PR creation, the run stops before merge, tags, or publication and retains only
the isolated mechanical version branch. An authorized owner must resolve the provider policy;
the helper never requests an administrative permission, changes policy, or switches identities.
After policy is restored, retry from the unchanged main base: a branch with the exact same parent,
tree, and package version is reused at its existing SHA, even if a freshly prepared commit has a
different timestamp. A differing branch or an unexpected closed/draft/foreign PR stops the run.
An already merged `--resume` candidate does not need to create another PR.

Ordinary releasable main merges continue to trigger the train. The candidate is `next` when the
package version equals the latest published stable release and `resume` when the package version
is ahead. A successful source merge therefore does not prove that provider policy permits the
subsequent automatic version PR or that a package was published.

## Quick start (recommended)

```bash
bun scripts/release.ts 1.0.1                 # bump + protected PR/merge + full CI + dry-run
bun scripts/release.ts 1.0.1 --publish       # actually publish
bun scripts/release.ts watch                 # watch the most recent Release run
```

What the helper does:

1. **Preflight** — clean tree, on `main`, version shape and dist-tag valid, npm/tag/Release
   unused, then local gates: `bun x tsc --noEmit`, `bun run test`,
   `bun run privacy:scan`.
2. **Bump and admit** — `npm version <version> --no-git-tag-version --ignore-scripts`, commit
   `release: v<version>` with agent/issue/run trailers, and push only the isolated version branch.
   Open/reuse the same-repository PR against the exact main base, run full CI on its exact head,
   and merge through normal protected-branch rules. There is no direct push to `main`.
3. **CI wait** — verify the resulting merge ancestry, unchanged candidate tree and package version,
   then wait for Cross-platform CI **and** Service lifecycle on the actual merged SHA.
4. **Dispatch** — re-verifies the live remote head still equals the release commit (the
   `expected-sha` guard), then dispatches `release.yml` with `dry-run=true` (default) or
   `dry-run=false` with `--publish`.
5. **Watch** — waits for the Release workflow run and prints each status change once.
   It does not replay the child run's annotations.

A dry run builds + packs the tarball but does **not** publish. Re-run with `--publish` for real.

## Manual dispatch (without the helper)

1. Bump only `version` in `package.json` on a topic branch and land it through a normal protected
   pull request targeting `main`. The release workflow only publishes the exact `GITHUB_SHA` it runs on.
2. Dispatch full Cross-platform CI and Service lifecycle on the resulting main commit and wait for
   both to pass. Use that merged commit, not the pre-merge topic SHA.
3. Dispatch `Actions → Release` with inputs:
   - `version`: must equal `package.json` version
   - `tag`: `latest` for stable, `preview` for prerelease
   - `dry-run`: `true` first, then `false` for the real publish
   - `expected-sha`: mandatory release commit SHA (fail-fast if the branch moved)

**Do not push release tags manually.** The canonical `Release` workflow publishes npm first, creates the Git tag and GitHub Release, then dispatches GHCR publication. The former tag-triggered npm publish workflow was removed: pushing a `v*` tag never publishes to npm, and `Release` is the only npm publish path.

## Version selection

- Stable fixes/features: bump `PATCH` (or `MINOR`/`MAJOR` for intentional breaking changes).
- Preview trains: `X.Y.Z-preview.N` on the `preview` dist-tag. Matching preview notes are
  aggregated into the stable changelog (see `scripts/release-notes.ts`).
- Never reuse a version that already exists on npm, as a Git tag, or as a GitHub Release. If
  release metadata is inconsistent, treat the version as consumed and ship the next unused patch
  (see `structure/06_docs-and-release.md`).

## What publishing does

The Release workflow (manual dispatch, `concurrency: release`):

- Verifies `GITHUB_SHA` equals `expected-sha` (when supplied).
- Publishes to npm via **Trusted Publishing (OIDC)** on a GitHub-hosted runner. The `publish`
  job inherits `id-token: write` from the workflow permissions and must not set its own
  `permissions` block, because that would replace the inherited set. npm matches the workflow
  **filename** `release.yml` and the repository `GroepOnline/opencodex`, not the display name
  `Release`. Leave the publisher environment blank unless this job declares the same environment.
  If the OIDC `npm publish` exits non-zero, an isolated `Publish token fallback` step runs **once**
  with the `NPM_TOKEN` secret and `--ignore-scripts`. The job does not loop that fallback. Neither
  that fallback nor the `first-publish` path generates a provenance attestation, so fixing the
  trusted publisher is preferable to shipping a fallback publish.
  The one-time `first-publish` dispatch input skips OIDC entirely and
  publishes only through that token step. No other workflow may reference that secret (enforced by
  `tests/ci-workflows.test.ts`); revoke it once OIDC succeeds and the fallback step is removed.
- Creates the `v<version>` Git tag and GitHub Release from the exact release commit, with a
  changelog body derived from `scripts/release-notes.ts` (PR/commit history since the prior
  release, including carried preview deltas).

`prepublishOnly` runs typecheck + `build:gui` (bundled `gui/dist`) before the pack.

The registry may still be processing a successful upload. Before creating any tag or GitHub
Release, the workflow waits for public npm metadata, the expected Git commit, tarball integrity,
both CLI bin entries, and the correct dist-tag. A timeout is **not** permission to retry npm
publishing or create an unverified GitHub Release: first reconcile the npm version and its
gitHead against the audited commit. This avoids repeating the partial 1.5.2 release.

After a real publish the `rollout` job continues only the immutable artifact chain on the
exact tag. The tag is pushed with `GITHUB_TOKEN`, and GitHub never starts `push` runs for refs
created by that token, so `container.yml` is dispatched explicitly on `refs/tags/v<version>`.

The rollout job waits for the GHCR workflow on the **same tag and commit** to finish.
It verifies that the image-publish job succeeded and that the GHCR image has a
sha256 digest; a mere workflow dispatch is not release success. The optional
Homebrew tap bump never blocks container publication.

Runtime cutover is intentionally not part of release publication. The former Azure deploy
route is permanently retired; leave the `deploy` input at its default `false`. Deploying the
private production service is a separate operation with its own immutable artifact, health and
rollback evidence.

## Post-release

- Verify: `npm view @groeponline/opencodex@<version> version`
- Install smoke: `npm install -g @groeponline/opencodex@<tag>` and `ocx help`.
- Update `CHANGELOG.md` with the released entry (the GitHub Release body is generated; the
  changelog file is the durable record).
- Docs deploys are independent of npm release (`deploy-docs.yml` on `main` docs pushes).

## Troubleshooting

| Symptom                                      | Cause / fix                                                                                  |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `must be on main`                            | The helper only releases from `main`.                                                        |
| `working tree not clean`                     | Commit or stash uncommitted changes first.                                                   |
| `Release tag mismatch`                       | Stable must use `latest`, prerelease `preview`; the helper validates the shape.              |
| `version is already partially or fully used` | Pick the next unused patch version.                                                          |
| `origin/main moved while waiting`            | The remote head changed during CI wait; re-run from the new head.                            |
| `error: branch moved` (workflow)             | The dispatched branch no longer matches `expected-sha`; re-dispatch from the audited commit. |
