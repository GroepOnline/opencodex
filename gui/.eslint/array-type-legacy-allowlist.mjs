/**
 * Scoped legacy allowlist for pre-existing files that still contain `Array<T>`
 * or `ReadonlyArray<T>` annotations predating the `@typescript-eslint/array-type`
 * error rule. Do NOT add new entries here — use `T[]` / `readonly T[]` in all
 * new files and currently-clean files, and remove entries as legacy files are
 * updated.
 */
export const LEGACY_ARRAY_TYPE_FILES = [
  "src/components/AddProviderModal.tsx",
  "src/components/MemoryObservabilityCard.tsx",
  "src/components/QuotaBars.tsx",
  "src/components/primitives/field.tsx",
  "src/components/primitives/timestamp.tsx",
  "src/components/provider-catalog/provider-presets.ts",
  "src/components/provider-workspace/ProviderOverviewDashboard.tsx",
  "src/components/provider-workspace/ProviderWorkspaceShell.tsx",
  "src/components/storage-workspace/StorageWorkspace.tsx",
  "src/components/storage-workspace/storage-cleanup-card.tsx",
  "src/components/storage-workspace/storage-types.ts",
  "src/format-tokens.ts",
  "src/landing/Landing.tsx",
  "src/pages/ClaudeCode.tsx",
  "src/pages/Dashboard.tsx",
  "src/pages/Providers.tsx",
  "src/pages/Verkeer.tsx",
  "src/pages/claude-code-sections.tsx",
  "src/pages/providers-shared.ts",
  "src/provider-workspace/catalog.ts",
  "src/sentry.ts",
  "src/traffic-shared.ts",
  "tests/add-codex-account-login-url.test.tsx",
  "tests/add-provider-oauth-url-leak.test.tsx",
  "tests/api-auth-memory.test.ts",
  "tests/codex-auto-switch-controller.test.tsx",
  "tests/combo-copy-recovery.test.tsx",
  "tests/combo-workspace-empty.test.tsx",
  "tests/dashboard-data-states.test.tsx",
  "tests/models-empty-provider.test.tsx",
  "tests/models-workspace-selection.test.tsx",
  "tests/oauth-login-session-unification.test.tsx",
  "tests/provider-model-custom-add.test.tsx",
  "tests/use-copy-feedback-race.test.tsx",
];
