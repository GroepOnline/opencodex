# Maintainers

This document lists the people responsible for maintaining opencodex and defines the project's
review and merge policy.

## Current maintainers

| GitHub account                                   | Project role                  | Responsibilities                                |
| ------------------------------------------------ | ----------------------------- | ----------------------------------------------- |
| [@GroepOnline](https://github.com/GroepOnline)   | Organization owner            | Project direction and governance                |
| [@MisterWanted](https://github.com/MisterWanted) | Maintainer / repository admin | Integration, release decisions, security triage |
| [@ChefGroep](https://github.com/ChefGroep)       | Maintainer / repository admin | Repository operations, review routing, releases |

These are the current review contacts, not an exhaustive list of every
account with repository access. CODEOWNERS can only route requests to
GitHub users or teams with appropriate permissions; the organization
handle alone is not a valid code owner.

The table describes project responsibilities. Actual repository permissions remain controlled
through GitHub repository settings.

`main` is the only integration line. The former `dev2-go` carry duty is retired;
see [The retired `dev2-go` line](#the-retired-dev2-go-line).

## Review and merge policy

- Pull requests target `main`. It is the only integration line. The
  target-branch check accepts `main` as the integration base. The
  same-repository `dev` → `main` promotion leftover exception was removed
  when `dev` was retired on 2026-10-01; a feature or fork head targeting `dev`
  is `wrong_base`.
- The **`enforce-target`** CI check rejects empty, thin, or malformed
  descriptions and heads that are 20 or more commits behind their
  pull-request base; authors with repository push permission skip the ancestry
  check only. Required technical checks must succeed on the exact
  head being merged, whether enforced by branch protection or by the operator.
  The stable `merge-gate` check runs for every PR to `main` and requires all
  cross-platform CI jobs to succeed, including security and workflow linting.
  Failed, cancelled, skipped, or missing dependency results cannot admit a merge.
- External review and GitHub approval are advisory, never a prerequisite for
  authorized execution, merge, release, or deployment. Missing, delayed, stale,
  or unavailable external review must not stop the work.
- The executing maintainer or agent must inspect the exact diff, repair valid
  in-scope findings, and verify the resulting head before merging. A review
  status is not a substitute for evaluating its concrete findings.
- Do not manufacture approval, switch identities to self-approve, or describe
  self-review as independent review. Record the verification actually performed.
- Authentication, credential handling, GitHub Actions, release automation, dependency installation,
  and other security-boundary changes require explicit, recorded security analysis.
  The executing agent may perform that analysis; an external reviewer is optional.
  Unfixed security defects and failed or unknown required technical checks still
  block release. Repository permissions and protected-branch rules are not bypassed.
- A new or promoted provider preset is a credential-destination change. Before merge it needs the
  primary-source evidence listed under [Adding a provider to the
  catalog](https://opencodex.me/contributing/#evidence-required-for-a-canonical-preset): documented
  OpenAI-compatible endpoints (including authenticated `GET /v1/models` when the entry declares
  `liveModels`), terms of service and operating legal entity, resale or routing authorization for
  aggregators, a named maintenance owner, and a citable verification date. Contributor affiliation
  with the service is disclosed, not disqualifying, and it does not lower the evidence bar. When the
  evidence is incomplete, open an issue to track the proposal or use a custom OpenAI-compatible
  provider configuration instead of adding a canonical registry entry.
- Additional maintainer review is welcome when available, without waiting for it.
- Direct pushes are reserved for maintainer-owned integration work, urgent repairs, or incident
  recovery. The same CI and documentation requirements still apply.
- npm releases are maintainer-controlled. (The `dev` → `main` promotion path
  ended when `dev` was retired on 2026-10-01.)

### Review means repair within the authorized task

During implementation, PR completion, release, or deployment work, noticing,
finding, or reviewing a valid in-scope defect means reproducing it, fixing it,
adding appropriate regression coverage, and continuing through verification.
A findings list or handoff does not finish executable work. Explicitly read-only
reviews, audits, and diagnosis requests remain read-only unless fixes are also
authorized; unrelated work and actions needing new authority stay out of scope.

## The retired `dev2-go` line

`dev2-go` was a parallel integration line that rebuilt the runtime as a Go
native port, and policy required every merge into `dev` to be rebased onto it
and ported under `go/`. That policy is withdrawn as of 2026-07-30.

The dual-track cost outran its return: the carry backlog never cleared (17
commits and 9 open `needs-go-port` issues at the time of the decision, against
594 commits of divergence), and dogfooding the Go runtime kept producing new
defects. Bun-native TypeScript is the single runtime line again — then on
`dev`, whose leftover branch was retired on 2026-10-01 once its content had
fully landed on `main`.

- The branch has been deleted from this repository. Its full history is
  published at
  [GroepOnline/opencodex-go-archive](https://github.com/GroepOnline/opencodex-go-archive),
  and its final tip stays reachable here as the `archive/dev2-go` tag.
- A merge into `dev` carries no port obligation. The nine open `needs-go-port`
  issues (#661, #663, #666, #670, #674, #678, #680, #685, #703) were closed as
  not planned, and the `needs-go-port` label no longer exists on the
  repository.
- Future native work is expected to be an incremental module landing on `main`
  (Rust via N-API is the current candidate), not a second integration branch.
  Reopening a parallel runtime line is an owner decision.

## Maintainer changes

Adding or removing a maintainer requires:

1. agreement from the project owner,
2. review by another current maintainer when available, and
3. updates to this file and [`.github/CODEOWNERS`](./.github/CODEOWNERS).

### Change log

- 2026-10-08 — Synchronized the active maintainer roster and CODEOWNERS
  with the repository's verified collaborators. This documentation change
  does not grant or revoke GitHub access. GitHub settings remain authoritative.

- 2026-07-27 — [@Wibias](https://github.com/Wibias) added as a maintainer.
  Requirement 1 (agreement from the project owner) is met: the owner requested
  the addition. **Requirement 2 (review by another current maintainer) was
  never satisfied in the form this document describes.** The three commits that
  carried the addition (`a2693c02`, `dc3a4ade`, `02bbd47a`) landed on `dev` as
  direct owner pushes with no associated pull request, so no second maintainer
  reviewed them. Requirement 3 is met by this file and `.github/CODEOWNERS`.
  At the time of the original addition, this account had write access and
  contributed to integration work. That is historical context, not a claim
  of current repository access or an active CODEOWNERS assignment. A later
  maintainer change should update both the roster and GitHub permissions.

  Scope covers issue and pull-request triage, `dev` integration, and
  provider/CI maintenance. (This entry originally also described carrying
  merged `dev` work onto `dev2-go`; that duty ended when the line was retired
  on 2026-07-30.) Security-boundary ownership in `.github/CODEOWNERS` is
  remained limited to the then-current owners. The present review contacts
  are recorded above and in the current CODEOWNERS file.

  This entry describes the policy at that time. The current review policy above
  makes external approval advisory while retaining technical and security checks.
  CODEOWNERS routes review requests; it does not itself enforce branch protection.
  Always inspect current repository settings rather than infer them from this log.

## Security reports

Private vulnerability reports are handled by the current maintainers according to
[`SECURITY.md`](./SECURITY.md). Do not disclose secrets or exploit details in a public issue.
