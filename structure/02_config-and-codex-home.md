# Config And Codex Home SOT

## Codex home

`src/codex/paths.ts` resolves explicit `CODEX_HOME` paths lexically during import and validates
them before Codex operations. An invalid explicit path is an error, never a fallback to `~/.codex`.
Without an explicit override, the default is `~/.codex`. The managed files are:

```text
$CODEX_HOME/config.toml
$CODEX_HOME/opencodex.config.toml
$CODEX_HOME/opencodex-catalog.json
$CODEX_HOME/models_cache.json
```

Never assume macOS-only paths. Windows, service installs, and app-launched Codex can all depend on
the resolved `CODEX_HOME`.

OpenCodex never overrides an explicit `CODEX_HOME`. On Windows, `ocx doctor` and `ocx status`
nevertheless diagnose the high-confidence Orca dual-home case: both `CODEX_HOME` and
`ORCA_CODEX_HOME` select Orca's `orca/codex-runtime-home/home`, while the ChatGPT/Codex app uses the
default `%USERPROFILE%\\.codex`. Sync and restore output always prints the exact target Codex home;
display and JSON paths redact the OS username. The diagnostic tells users to invoke OpenCodex with
the app home explicitly rather than silently claiming that an unrelated app was configured. If a
service was installed under the Orca home, it must first be uninstalled from that original Orca
environment and then reinstalled under the app home; changing only the current shell cannot migrate
the recorded service ownership.

[Decision Log]

- 목적과 의도: Make multi-home injection truthful without taking ownership of user environment variables.
- 기존 구현 및 제약 조건: CODEX_HOME is an intentional override, but Orca exports it for its own bundled runtime and the Windows app reads a different home.
- 검토한 주요 대안: Rewrite CODEX_HOME automatically, warn for every custom home, or detect only the Orca-owned signature and report the target path.
- 선택한 방식: Preserve the override, add a narrow Windows/Orca diagnostic, and qualify sync/restore success output with the effective home.
- 다른 대안 대신 이 방식을 선택한 이유: It fixes the silent failure while avoiding destructive or noisy behavior for intentional custom homes.
- 장점, 단점 및 영향: Orca users get an actionable warning; other multi-home products remain unchanged until they have an equally reliable signature.

`atomicWriteFile` uses a temp file named `{path}.ocx.{pid}.{seq}.tmp` (process ID + incrementing
sequence number) to avoid collisions when concurrent writers (e.g. `ocx stop` and the proxy's own
shutdown handler) both restore Codex config simultaneously. The temp is renamed atomically into place.
Non-secret executables reuse the same helper through `executableAtomicWriteIO(mode)`: the Codex
launcher shim on PATH is written to that temp sibling, given its executable mode, then renamed over
the old launcher (`renameAtomicFile` retries transient Windows locks), so PATH never holds a
truncated shim. `codex-shim.json` uses the default 0600 `atomicWriteFile` path.

Response-state loading performs a bounded recovery pass for interrupted snapshot writes. It only
matches regular files named `responses-state.json.ocx.<pid>.<sequence>.tmp`, waits at least 15
minutes, and skips the current or any live PID. Eligible files are truncated before unlinking so a
matching stale path is unlinked without following it. Path-based truncation is intentionally avoided:
a same-user replacement could otherwise turn cleanup into a write through a symlink. Unrelated
temporary files, symlinks, directories, and young/active writes are never touched; directory entries
are consumed incrementally and at most 512 stale files are attempted per process start.

[Decision Log]

- 목적과 의도: Bound disk and conversation-state retention after abrupt process termination.
- 기존 구현 및 제약 조건: Ordinary write failures clean up immediately, but a killed process cannot run that path and Windows may temporarily lock files.
- 검토한 주요 대안: Delete every `.tmp`, rely on manual cleanup, or recover only exact response-state remnants with age and PID guards.
- 선택한 방식: Run a capped, best-effort, unlink-only sweep on lazy response-state startup.
- 다른 대안 대신 이 방식을 선택한 이유: It repairs known remnants without broad authority over unrelated temp files or active writers.
- 장점, 단점 및 영향: Old dead-PID files are reclaimed automatically; locked or conservatively classified files remain for a later retry.

## Config injection

The default loopback install is an additive native-Codex integration. OpenCodex keeps the built-in
`openai` provider identity and the user's ordinary ChatGPT/Codex login, then points that native
provider at the local proxy with the supported root override:

```toml
openai_base_url = "http://127.0.0.1:10100/v1"
model_catalog_json = "/absolute/path/to/opencodex-catalog.json"
```

The merged catalog is `$CODEX_HOME/opencodex-catalog.json`. While OpenCodex owns active routing,
that path is the only supported root `model_catalog_json`: a pre-existing custom catalog pointer is
journaled for restore but replaced for the active OCX session. Catalog refresh writes the canonical
path directly **before** injection changes the root pointer, so a user catalog is never mutated as an
intermediate OCX build target. Cache invalidation reads the exact path written by that refresh.
Restore cleanup also targets only the canonical OCX catalog after journal restore, never the restored
user catalog. Parallel merge artifacts such as `~/.codex/model-catalogs/native-plus-ocx.json` are
configuration drift and must not remain active.

If the managed catalog cannot be materialized, injection removes the active root catalog override
instead of leaving an unrelated or stale custom catalog in control. That deliberately falls back to
Codex's native model metadata. The pre-OCX config is still preserved in the journal and is restored
on stop/eject.

Native bare OpenAI rows in the managed catalog are account/client-authoritative: they come from the
native Codex model-discovery endpoint for the installed client and effective ChatGPT/Codex account.
Do not synthesize newly rolled-out native rows from a static template when a live row is available,
and do not drop native capability fields such as `context_window`, reasoning ladders,
`supports_search_tool`, `tool_mode`, or `use_responses_lite`.

Non-loopback binds still use the explicit `model_providers.opencodex` table because Codex's built-in
provider cannot carry the required admission-token headers. That transport exception does not make
OCX a second authority for native model metadata.

Root TOML keys must be written before the first `[table]`. Re-injection strips stale opencodex
blocks, stale root context-window overrides, and competing root catalog pointers before rewriting the
managed state.

Native Codex sub-agent defaults are a separate, explicit opt-in. When
`syncCodexSubagentDefaults` is true and `injectionModel` is set, injection writes marker-owned
`agents.default_subagent_model` and, when configured,
`agents.default_subagent_reasoning_effort`. Unmarked values are user-owned and must never be
overwritten. Disabling the option and fallback restore remove only marker-owned values; journal
restore must preserve later user edits while stripping those managed values.

If the root config selects a provider other than `openai` or `opencodex`, injection must leave the
config byte-for-byte unchanged and skip profile creation/updates and history migration. External
provider managers own that routing configuration, and replacing their provider id can hide
otherwise intact Codex sessions. A user-owned root `openai_base_url` is the same kind of ownership
boundary for loopback routing.

`supports_websockets = true` is appended only when `websocketsEnabled(config)` returns true.

## Profile and fast tier

When opencodex owns routing, it also writes `$CODEX_HOME/opencodex.config.toml` as an explicit profile
target. Codex config uses `service_tier = "fast"` and `[features].fast_mode = true`;
catalog/request tier metadata may use `priority`. Do not collapse these spellings into one value.

## Provider output defaults

`OcxProviderConfig.defaultMaxOutputTokens` and `modelMaxOutputTokens` are OpenAI Chat wire defaults,
not context-window metadata. They are applied only when a Responses request omits
`max_output_tokens`; an explicit request value wins, then a model-specific configured value, then
the provider default, then the adapter omits `max_tokens`.

Both fields must stay positive finite integers at disk-config and management validation boundaries.
Registry entries may seed them through `providerConfigSeed`, key-login derivation, OAuth reconcile,
and `routeModel`, but user config overrides registry defaults per field/key.

## Restore

`ocx stop`, `ocx restore` / `ocx eject`, `ocx service stop`, and `ocx service uninstall` must strip
opencodex config and routed catalog entries without damaging native Codex state.

Full `ocx uninstall` config cleanup is ownership-manifest based. A fresh config directory receives a
root-bound owner marker and an uninstall manifest before its first atomic config write. Uninstall
validates both bounded metadata files, rejects path traversal and a symlink/junction config root,
and removes only normalized manifest entries. Manifest-owned directory links are unlinked without
traversing their targets. Unknown files remain in place and make the command report a partial
uninstall with their exact paths.

Legacy nonempty config directories are deliberately not retroactively claimed. If either ownership
file is missing, malformed, or bound to another root, uninstall refuses config deletion and reports
the residual directory for manual review; there is no recursive-delete fallback.
