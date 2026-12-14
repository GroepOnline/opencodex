# Stitch Pre-Push & Proof-of-Compliance (`GroepOnline/opencodex`)

Execute in order before every push on base `main`:

1. **Scope diff**: `git diff --name-only $(git merge-base origin/main HEAD)...HEAD`
2. **Atomic domain proof & preflight**: Run `run_stitch_preflight()` (via `opencodex-preflight-mcp` or `bun run preflight`) to execute `verify:domain-proof` + full verification (`exit 0`, `skipped = 0`) and write deterministic `.stitch/verified-manifest.json`, then `git add` code, derived proof artifacts, and `.stitch/verified-manifest.json` in the **same commit**.
3. **Clean tree & fast receipt check**: Verify `git status --porcelain` is empty and `bun run verify:receipt` passes (pre-push fails closed on dirty tree or manifest mismatch).
4. **Full local gate parity**: Run `bun run verify:gate` (`exit 0`, `skipped = 0`, zero relaxed gates) and record exact-tree review receipt (`bun scripts/verify-receipt.ts write-review --reviewer <id> --summary "<summary>"`). Never pass `--no-verify`, `-n`, or `HUSKY=0`.
5. **Post-push CI proof**: Verify exact `headRefOid` check-runs reach `conclusion == "success"`.

## Hard Prohibitions

- ZERO `.github/workflows/**` edits.
- Never weaken thresholds, skip checks, or push with a dirty working tree.
- Never bypass hooks (`--no-verify`, `-n`, `HUSKY=0`).
- Zero Python scripts in hooks/gates (POSIX `sh` / Bun TypeScript only).
