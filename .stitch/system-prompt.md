# Stitch Pre-Push & Proof-of-Compliance (`GroepOnline/opencodex`)

Execute in order before every push on base `main`:

1. **Scope diff**: `git diff --name-only $(git merge-base origin/main HEAD)...HEAD`
2. **Atomic domain proof & preflight**: Run `run_stitch_preflight()` (via `opencodex-preflight-mcp` or `bun run preflight`) to execute `verify:domain-proof` + full verification (`exit 0`, `skipped = 0`) and write deterministic `.stitch/verified-manifest.json`, then `git add` code, derived proof artifacts, and `.stitch/verified-manifest.json` in the **same commit**.
3. **Clean tree & fast receipt check**: Verify `git status --porcelain` is empty and `bun run verify:receipt` passes (pre-push fails closed on dirty tree or manifest mismatch).
4. **Full local gate parity**: Run `bun run verify:gate` (`exit 0`, `skipped = 0`, zero relaxed gates) and record exact-tree review receipt (`bun scripts/verify-receipt.ts write-review --reviewer <id> --summary "<summary>"`). Never pass `--no-verify`, `-n`, or `HUSKY=0`.
5. **Post-push CI proof**: Verify exact `headRefOid` check-runs reach `conclusion == "success"`.

The only receipt exception is the maintainer-controlled release train's mechanical `package.json` version commit, and only when `scripts/pre-push.ts` validates the exact workflow context, GitHub Actions bot identity, triggering parent SHA, and stable-version-only diff. Human and agent pushes never use that exception.

## Hard Prohibitions

- ZERO `.github/workflows/**` edits in Stitch/autonomous-agent pushes. The sole exception is a maintainer-authorized release-automation repair (including verification lanes required as evidence for that repair) whose exact tree receives the required independent security review before push; that exception is limited to the reviewed diff and must not broaden triggers, write permissions, token exposure, release eligibility, or publish capability. Any other workflow edit remains prohibited.
- Never weaken thresholds, skip checks, or push with a dirty working tree.
- Never bypass hooks (`--no-verify`, `-n`, `HUSKY=0`).
- Zero Python scripts in hooks/gates (POSIX `sh` / Bun TypeScript only).
