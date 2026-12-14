# Contributing

Thanks for helping with opencodex.

- Start with the canonical guide: [Contributing](https://opencodex.me/contributing/)
- Public user docs live in [`docs-site/`](./docs-site)
- Current maintainer invariants live in [`structure/`](./structure)
- Maintainer roles and merge policy live in [`MAINTAINERS.md`](./MAINTAINERS.md)
- Historical investigations live in [`docs/`](./docs)

## Branches

- `main` is the only integration branch and the default pull-request base.
- Use a short-lived topic or prerelease-preparation branch based on the
  current `main` head; send its pull request to `main`.
- `dev` was retired and deleted on 2026-10-01. Do not target it.
- `preview` is an npm prerelease **dist-tag** (see
  [Versioning](./VERSIONING.md)), not a second integration branch.
  Preparing a preview release does not itself publish a package.

The `dev2-go` Go native-port line has been retired. Its history is archived at
[GroepOnline/opencodex-go-archive](https://github.com/GroepOnline/opencodex-go-archive),
and everything now goes to `main`. See [`MAINTAINERS.md`](./MAINTAINERS.md) for
the reasoning.

Rebase pull requests are welcome: bringing a stale branch onto the current head
is normal contribution. Note the source commits in the description.

Agent-facing repository and review rules live in [`AGENTS.md`](./AGENTS.md).

For local development commands, architecture notes, and release workflow details, use the hosted
contributing guide above instead of duplicating instructions here.

Source development requires the `bun` CLI on your `PATH`. The published npm package bundles its own
Bun runtime for end users, but contributor commands such as `bun install`, `bun run test`, and
`bun run prepush` run from your local Bun installation.

The production proxy path (Compose + systemd + `:10100/healthz`) has a complete local/dev
mirror: repo-root `compose.yml`, `.devcontainer/`, `.env.example`, and
`bash scripts/healthz-smoke.sh`. Authentik OIDC canary requires explicit,
deployment-owned values, for example:
`OIDC_ISSUER=https://id.example.com/application/o/opencodex/ OIDC_CLIENT_ID=opencodex bash scripts/oidc-authorize-canary.sh`. See
[`deploy/container/README.md`](./deploy/container/README.md) and
[`deploy/oidc/CUTOVER-CHECKLIST.md`](./deploy/oidc/CUTOVER-CHECKLIST.md).

## Git hooks

`bun install` runs Husky via the `prepare` script and installs committed hooks from
`.husky/` (pre-commit and pre-push). If hooks are missing after clone, run once:

```sh
bun run setup:hooks
```

**Pre-commit** runs `lint-staged` (Prettier on staged files) followed by
`scripts/pre-commit.ts`, failing closed on formatting/lint errors, merge conflict
markers, `bun run privacy:scan` / secret checks, and GUI ESLint when `gui/` is
staged. Do not bypass hooks with `--no-verify`.

**Pre-push** runs `scripts/pre-push.ts` and fails closed unless both a
tree-bound verification receipt (`bun run verify:gate`) and an independent
pre-push review receipt (`bun scripts/verify-receipt.ts write-review`) match the
exact pushed commit tree SHA (`git rev-parse HEAD^{tree}`). `bun run verify:gate`
(`scripts/verify-gate.sh`) runs the full local CI parity gate (`security-scan`,
`privacy:scan`, `typecheck`, changed-file Prettier check, `test`, GUI tests,
`lint:design-tokens`, GUI build, release helper build smoke, CLI help smoke,
`doctor:gui:if-changed`, `bun audit --audit-level=high`, and docs build when
relevant) with a 40-minute limit matching the CI verification job. Do not use
`git push --no-verify`.

The only receipt exemption is the maintainer-controlled release train's
mechanical version commit: the hook recognizes that commit only when the exact
release-train workflow context, GitHub Actions bot identity, triggering parent
SHA, and a `package.json`-only stable semver increase all match. Publication of
that commit still requires exact-SHA cross-platform CI, service lifecycle, and
the release workflow's `expected-sha` check. This exception never applies to
ordinary human or agent pushes.
