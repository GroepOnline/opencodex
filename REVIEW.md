# Code Review & Pre-Push Guardrails (`GroepOnline/opencodex`)

This document complements [`AGENTS.md`](./AGENTS.md) and [`MAINTAINERS.md`](./MAINTAINERS.md) with concrete pre-push and PR review checks that prevent recurring CI, Datadog static-analysis, and automated review findings.

## 1. Static Analysis Parity (Catch Locally Before Push)

Both root (`eslint.config.mjs`) and dashboard (`gui/eslint.config.js`) enforce:

- **`no-unneeded-ternary` (`error`)**: Never write redundant boolean ternaries such as `cond ? true : false` or `x ? x : y`.
- **`@typescript-eslint/array-type` (`["error", { default: "array" }]`)**: Always use `T[]` / `readonly T[]` instead of `Array<T>` / `ReadonlyArray<T>`. Never add new entries to `.eslint/array-type-legacy-allowlist.mjs` or `gui/.eslint/array-type-legacy-allowlist.mjs`.
- **`local-boolean-prop/boolean-prop-naming` (`error` in `gui/`)**: New boolean React component props must use clear boolean prefixes (`is`/`has`/`should`/`can`/`did`/`will`/`show`/`hide`/`allow`/`enable`/`disable`/`auto`, matching Datadog's `boolean-prop-naming` convention). Never add new entries to `gui/.eslint/boolean-prop-legacy-allowlist.mjs`.

Run `bun run lint` (or `bun run verify:gate`) locally before committing and pushing.

## 2. PR Hygiene (Fail-Closed Checklists)

- **Never check off PR body gates when merge conflicts or unresolved review findings exist.** Every checked box in `.github/PULL_REQUEST_TEMPLATE.md` is a verified claim for the exact pushed `HEAD` commit.
- Confirm the branch is cleanly mergeable onto `main` and all substantive review threads (human, Datadog, CodeRabbit, Codex) are either fixed with exact-head verification or explicitly addressed before marking a PR ready to merge.
- Keep `git status --porcelain` empty and commit code, proof artifacts, and `.stitch/verified-manifest.json` atomically in the same commit SHA.

## 3. Regression-Test Prevention

- **Security & URL parsing edge cases**: Any change touching URL/origin/redirect parsing, host/loopback checks, CORS, auth/OAuth callbacks, or input sanitization MUST include focused unit tests covering malformed inputs, scheme/host confusion, IPv6/loopback variants, userinfo/query/fragment edge cases, and boundary rejections.
- **UI state resets when props/lists change**: Any React component or hook holding derived selection, form, filter, modal, or pagination state MUST include unit tests proving stale state resets cleanly when backing props, selected items, or lists change (including empty-list and item-removal transitions).
