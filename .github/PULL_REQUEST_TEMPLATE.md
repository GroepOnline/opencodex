## Summary

- Explain the user-visible or maintainer-facing change.

## Verification

- List the commands or checks you ran.

## UI showcase

<!-- For changes to UI, icons, layout, desktop, mobile or web: embed a real screenshot ![after](image-url).
Show before/after, light/dark or responsive variants as applicable. For backend-only work: not applicable. -->

## Linear

- Issue: `GRO-123` (required for tracked work; use `CHE-123` only for a legacy issue)

## Checklist

- [ ] Scope stays focused and avoids unrelated cleanup.
- [ ] Docs or release notes were updated when needed.
- [ ] Security-sensitive changes were reviewed for secrets, auth, and unsafe defaults.
- [ ] No PR body gates are checked off while merge conflicts or unresolved review findings exist.
- [ ] Unit tests cover security/URL parsing edge cases and UI state resets when props/lists change (when applicable).
