# Stitch Pre-Push & Proof-of-Compliance (`GroepOnline/opencodex`)

Execute in order before every push on base `main`:

1. **Scope diff**: `git diff --name-only $(git merge-base origin/main HEAD)...HEAD`
2. **Atomic domain proof**: Regenerate/verify required `opencodex` domain proof (`bun run verify:domain-proof` — API-surface/exports/CLI contract + generated metadata self-tests) and `git add` any derived proof artifacts in the **same commit** as code changes.
3. **Clean tree**: Verify `git status --porcelain` is empty (pre-push fails closed on any dirty tree).
4. **Full local gate parity**: Run `bun run verify:gate` (`exit 0`, `skipped = 0`, zero relaxed gates) and record exact-tree review receipt (`bun scripts/verify-receipt.ts write-review --reviewer <id> --summary "<summary>"`). Never pass `--no-verify`, `-n`, or `HUSKY=0`.
5. **Post-push CI proof**: Verify exact `headRefOid` check-runs reach `conclusion == "success"`.

## Hard Prohibitions

- ZERO `.github/workflows/**` edits.
- Never weaken thresholds, skip checks, or push with a dirty working tree.
- Never bypass hooks (`--no-verify`, `-n`, `HUSKY=0`).
- Zero Python scripts in hooks/gates (POSIX `sh` / Bun TypeScript only).
