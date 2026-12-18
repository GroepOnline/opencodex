---
title: Configuration Reference
description: Every field in ~/.opencodex/config.json — top-level options, providers, and sidecars.
---

opencodex is configured by `~/.opencodex/config.json`. It's written by `ocx init` and the dashboard,
but you can edit it directly; the proxy reloads it on start. **Prefer stopping the proxy (or using the
dashboard / management API) before hand-editing** while a service is running: the live process keeps
config in memory and any mid-run save can rewrite the file from that snapshot. Since v2.7.41, hand
edits to the `claudeCode` subtree are preserved across those saves; other keys (for example
`providers`) can still be overwritten. If the file cannot be parsed (e.g. truncated or invalid JSON),
opencodex backs it up to `config.json.invalid-<timestamp>`, prints a console warning, and starts with
defaults. Missing files also fall back to a default (a single `openai` forward provider).

## Project environment files and launcher trust

When launched through the npm/Node entrypoint, OpenCodex preserves exported host
settings but ignores privileged paths, executable overrides and admission credentials
introduced only by a project's `.env` file. Ordinary provider configuration remains
available from project environment files. OpenCodex's own admission key is injected
into Claude only for the managed loopback route, never an arbitrary provider URL.

Use the npm/Node entrypoint in untrusted project directories. Direct Bun execution
cannot reconstruct which variables existed before Bun loaded project environment files.

## Host role: `gatewayMode`

`gatewayMode` decides whether this host **runs** the gateway or only **consumes** one.

| Value               | Behaviour                                                                                                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"local"` (default) | Binds `port` and serves the gateway on this host.                                                                                                                                      |
| `"external"`        | Never binds. `ocx start` verifies the upstream `/healthz` and exits (interactive) or supervises it quietly (service-managed). `ocx service install` refuses to install a gateway unit. |

`OCX_GATEWAY_MODE` overrides the config value, so a service unit can pin one host's role
without touching the shared config file. Invalid values are reported and ignored — they never
reset providers: a typo in the environment falls back to the config value, and a typo in
`config.json` warns (at load and in `ocx config show --source`) that this host keeps running its
own gateway.

Use `"external"` on every host whose `127.0.0.1:<port>` is published by a tunnel, socket unit, or
another box. Without it, an enabled gateway service and the tunnel race for the same port: the
service can never bind, restart-loops on `EADDRINUSE`, and every client still looks healthy
because the forwarded gateway answers `/healthz`. `ocx service install` also refuses when the port
already answers as an opencodex gateway that this host's PID file does not own; a deliberate
takeover needs `OCX_SERVICE_INSTALL_FORCE=1`.

## Optional Sentry environment variables

Server: `OCX_SENTRY_DSN` (fallback `SENTRY_DSN`),
`OCX_SENTRY_ENVIRONMENT` (fallback `SENTRY_ENVIRONMENT`),
`OCX_SENTRY_RELEASE` (fallback `SENTRY_RELEASE`).

GUI: `VITE_SENTRY_DSN`, `VITE_SENTRY_ENVIRONMENT`, `VITE_SENTRY_RELEASE`.

## Reserved OpenAI providers

`openai` and `openai-apikey` are fixed reserved ids. `openai.codexAccountMode` is `"pool"` by
default and selects across main plus added accounts; `"direct"` uses only the current caller/main
login. API uses only its configured API key/key pool. Use a bare model or
`openai-apikey/<model>`; there is no cross-route credential fallback. API GPT-5.6 rows carry
1,050,000 context / 922,000 max input metadata and Pro
virtual ids rewrite to the base wire model with `reasoning.mode: "pro"`.

`openaiProviderTierVersion: 2` marks the current single-provider projection. Before migrating a
shipped v1 config, opencodex creates `config.json.pre-openai-tiers-v2.bak` without replacing a
differing backup and rewrites known legacy namespaced selected ids to bare ids.

## Top level (`OcxConfig`)

| Field                                 | Type                                       | Default                                 | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------- | ------------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `port`                                | `number`                                   | `10100`                                 | Port the proxy listens on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `hostname?`                           | `string`                                   | `"127.0.0.1"`                           | Bind address. Set `"0.0.0.0"` to expose on the LAN (requires `OPENCODEX_API_AUTH_TOKEN`; see [Remote access](#remote-access) below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `gatewayMode?`                        | `string`                                   | `"local"`                               | Host role: `"local"` binds `port` and serves the gateway here, `"external"` never binds and instead verifies the gateway published by a tunnel, socket unit, or another box. See [Host role](#host-role-gatewaymode).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `proxy?`                              | `string`                                   | —                                       | Outbound HTTP(S) proxy URL or `${ENV_VAR}` reference. Applied to `HTTP_PROXY` / `HTTPS_PROXY` when those env vars are unset; loopback stays in `NO_PROXY`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `providers`                           | `Record<string, OcxProviderConfig>`        | —                                       | Map of provider name → config.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `openaiProviderTierVersion?`          | `2`                                        | set by migration                        | Marks the single option-aware OpenAI projection as complete.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `defaultProvider`                     | `string`                                   | `"openai"`                              | Provider used when routing finds no better match.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `subagentModels?`                     | `string[]`                                 | `gpt-5.5`, GPT-5.6 trio, `gpt-5.4-mini` | Up to 5 native slugs or `provider/model` ids featured first in Codex's subagent picker. The v2 guidance roster is the configured intersection of Codex's picker-visible, v2-compatible, priority-sorted first five, using canonical catalog slugs and available effort ladders; excluded entries remain configured. An explicit empty list is preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `injectionModel?`                     | `string`                                   | —                                       | Preferred native or routed sub-agent model. OpenCodex-authored v2 guidance tells delegation to pass this exact model to `spawn_agent` with `fork_turns: "none"`; the separate `syncCodexSubagentDefaults` opt-in can also apply it as Codex's native default for new tasks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `injectionEffort?`                    | `string`                                   | —                                       | Preferred sub-agent reasoning effort (`low` through `ultra`). Only meaningful with `injectionModel`; used by delegation guidance and, when opted in, the native Codex subagent default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `syncCodexSubagentDefaults?`          | `boolean`                                  | `false`                                 | Opt in to applying `injectionModel` and optional `injectionEffort` as native Codex `[agents]` defaults during sync/restart when OpenCodex manages the active Codex routing. External user-managed provider configs remain untouched. The defaults affect newly created Codex tasks and do not themselves cause delegation. Unmarked user-owned target entries are preserved as conflicts instead of being overwritten and remain authoritative. Requires `injectionModel`; clearing the model clears this opt-in. Exposed by `GET/PUT /api/injection-model` as a partial-update field.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `effortCap?`                          | `string`                                   | —                                       | Hard per-request ceiling for reasoning effort. A multi-agent V2 feature: it applies to main turns whose own tool list carries the V2 collab surface, plus spawned-child turns marked with exactly `x-openai-subagent: collab_spawn` or `"subagent_kind": "thread_spawn"` in `x-codex-turn-metadata` (marked children qualify regardless of their own tool surface). Plain and V1-surface main turns are untouched, compaction turns always bypass caps, and `multiAgentMode: "v1"` disables caps entirely (the Dashboard hides the panel). Accepts `low` through `ultra`; caps only lower, never raise. Snaps down to the highest supported rung at or below the cap. If the model exposes no effort control, or no supported rung fits under the cap, the effort field is removed and the provider default applies. `max` and `ultra` are accepted but do not impose a lower rank ceiling (requests arrive as `low` through `max` after the client's `ultra` → `max` conversion), though known model ladders may still cause snap-down or strip. The Dashboard picker offers `low` through `xhigh`. Managed via `GET /api/effort-caps` and `PUT /api/effort-caps`. |
| `subagentEffortCap?`                  | `string`                                   | —                                       | The same hard ceiling, applied only to spawned-child turns identified by codex-rs markers matched exactly: `x-openai-subagent: collab_spawn` or `"subagent_kind": "thread_spawn"` in `x-codex-turn-metadata`. Other internal sub-agent categories (review, compaction, memory consolidation) never trip this cap, and `multiAgentMode: "v1"` disables it entirely. Accepts `low` through `ultra`; when both caps are set, the lower one wins, and caps only lower, never raise. Snaps down to the highest supported rung at or below the cap. If the model exposes no effort control, or no supported rung fits under the cap, the effort field is removed and the provider default applies. `max` and `ultra` are accepted but do not impose a lower rank ceiling (requests arrive as `low` through `max` after the client's `ultra` → `max` conversion), though known model ladders may still cause snap-down or strip. The Dashboard picker offers `low` through `xhigh`. Managed via `GET /api/effort-caps` and `PUT /api/effort-caps`.                                                                                                                         |
| `injectionPrompt?`                    | `string`                                   | —                                       | Custom override for the injected v2 guidance body. Replaces the built-in text; `{{model}}`, `{{effort}}`, and `{{roster}}` placeholders are substituted. Firing gates are unchanged. Settable via `PUT /api/injection-model` (`prompt` key).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `multiAgentGuidanceEnabled?`          | `boolean`                                  | `true`                                  | Controls only OpenCodex-authored multi-agent developer guidance. Unset/`true` preserves v1/v2 guidance; `false` suppresses both without changing native Codex `[agents]` defaults, the collaboration surface, `subagentModels`, routing, or effort caps. `GET/PUT /api/injection-model` exposes the effective value; PUT is a partial update.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `disabledModels?`                     | `string[]`                                 | —                                       | Models **hidden** from Codex's catalog and `/v1/models` (not blocked at the proxy). Routed `provider/model` ids are excluded from listings; bare native GPT slugs (e.g. `gpt-5.4`) flip their catalog entry to `visibility: "hide"` and drop from the bare `/v1/models` list. Exact model ids remain directly callable. Toggleable per model from the dashboard Models page.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `multiAgentMode?`                     | `"v1" \| "default" \| "v2"`                | `"default"`                             | 3-state multi-agent surface override. `"v1"` forces all models to the v1 surface (overrides upstream pins); `"default"` respects upstream model pins (sol/terra=v2, luna=v1); `"v2"` forces all models to v2. Settable from the dashboard Models page or `ocx v2 mode`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `providerContextCaps?`                | `Record<string,number>`                    | `{}`                                    | Per-provider Codex-visible context caps. A cap only lowers known context windows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `contextCapValue?`                    | `number`                                   | `350000`                                | Value used by the dashboard's context-cap controls; changing it updates every enabled entry in `providerContextCaps`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `stallTimeoutSec?`                    | `number`                                   | `300`                                   | Seconds without upstream data before the bridge aborts and emits `response.incomplete`. Minimum 1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `connectTimeoutMs?`                   | `number`                                   | `200000`                                | Per-attempt deadline for DNS/TCP/TLS and final response headers only; it ends before response-body generation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `shutdownTimeoutMs?`                  | `number`                                   | `5000`                                  | Graceful drain deadline before active turns are aborted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `websockets?`                         | `boolean`                                  | `false`                                 | Advertise `supports_websockets` so Codex uses the Responses WebSocket path. Omit or set `false` to keep HTTP/SSE.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `storageCleanupPolicy?`               | `StorageCleanupPolicy`                     | unset / `enabled: false`                | **Opt-in** archived auto-cleanup (issue #42 Phase 3). Default **OFF** — never enabled implicitly. When enabled, runs on `schedule` (`startup` / `daily` / `weekly` / `manual`) once archived bytes exceed `trigger.archivedBytesOver`, selecting oldest archives toward `target` (`reduceToBytes` or `removeOldestPercent`) in `mode` (`quarantine` default, or explicit `permanent`). Persists `lastRun` / `nextRun`. Configure via Storage page or `GET`/`PUT /api/storage/cleanup-policy`; `POST /api/storage/cleanup-policy/run` for manual.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `apiKeys?`                            | `OcxApiKey[]`                              | `[]`                                    | Additional generated `ocx_…` credentials accepted by management and data-plane auth on non-loopback binds. Managed by the dashboard; entry fields are listed below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `rateLimit?`                          | `OcxRateLimitConfig`                       | unset / `enabled: false`                | **Opt-in** admission-aware rate limiting per API surface. Default **OFF** — omitting it keeps behavior exactly as before. See [Rate limiting](#rate-limiting) below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `codexAutoStart?`                     | `boolean`                                  | `true`                                  | Let the Codex shim run `ocx ensure` before launching Codex. `false` makes `ocx ensure` a no-op.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `codexShimAutoRestore?`               | `boolean`                                  | `true`                                  | Restore a previously installed Codex shim when a completed external Codex update replaces it. Set `false`, or set `OPENCODEX_CODEX_SHIM_AUTO_RESTORE=0` for a process-level opt-out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `syncResumeHistory?`                  | `boolean`                                  | `true`                                  | Reversible Codex App history compatibility mode. opencodex backs up original Codex thread metadata, remaps old OpenAI interactive rows to `opencodex`, and temporarily promotes opencodex-created `exec` rows to an app-visible source. `ocx stop` / `ocx restore` restore backed-up OpenAI rows and eject remaining opencodex user threads to OpenAI so native Codex can resume them after the proxy is removed from `config.toml`. Set `false` to opt out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `codexAccounts?`                      | `CodexAccount[]`                           | `[]`                                    | ChatGPT/Codex pool account metadata managed by the Codex Auth dashboard. Secrets live separately in `codex-accounts.json`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `pausedCodexAccountIds?`              | `string[]`                                 | `[]`                                    | Accounts excluded from every future Pool selection until resumed in Codex Auth. Includes the main `__main__` account when paused.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `codexAccountNamespaces?`             | `Record<string,string>`                    | —                                       | Optional public model-selector namespace → stored Codex account target map. This foundation layer validates and persists the map but does not add picker rows or change routing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `activeCodexAccountId?`               | `string`                                   | —                                       | Manually selected Pool account. Selection clears existing thread affinity and applies to the next request; in-flight requests keep their captured account.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `autoSwitchThreshold?`                | `number`                                   | `80`                                    | Usage percent threshold for new-session auto-switching. The score uses the hottest known 5h, weekly, or 30d quota window. Set `0` to disable quota auto-switching. Used by the `quota` strategy and as the drain threshold for `fill-first`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `accountPoolStrategy?`                | `"quota" \| "round-robin" \| "fill-first"` | `"quota"`                               | New-session rotation strategy for the Codex pool. Applies to **new sessions only**; existing thread ids keep affinity. `quota` — today's default: pick the lowest known usage when the active account crosses `autoSwitchThreshold`. `round-robin` — even spread across eligible accounts via smooth weighted selection. `fill-first` — keep the active account until it cools down, becomes unusable, or crosses `autoSwitchThreshold` when set (unknown usage does not force a switch), then advance to the next eligible account in stable sorted order.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `accountPoolStickyLimit?`             | `number`                                   | `1`                                     | Successful new-session binds retained on one round-robin selection before advancing. Range 1–100; only applies when `accountPoolStrategy` is `round-robin`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `upstreamFailoverThreshold?`          | `number`                                   | `3`                                     | Consecutive transient upstream failures before future new sessions fail over to another eligible pool account. Set `0` to disable failure failover.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `modelCacheTtlMs?`                    | `number`                                   | `300000`                                | Freshness window for the per-provider `/models` cache (5 min).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `hideUnavailableModels?`              | `boolean`                                  | `false`                                 | When true, omit models from client `/v1/models` and the Codex new-session picker while the provider is dead (disabled, all OAuth accounts need reauth, or N consecutive discovery failures). Admin Models keeps the full last-good catalog with a reason. Single-account cooldown never hides. Active sessions keep routing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `hideUnavailableAfterDiscoveryFails?` | `number`                                   | `3`                                     | Consecutive live discovery failures before client hide when `hideUnavailableModels` is on. Transient failures below this threshold keep serving last-good in the picker.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `cacheRetention?`                     | `"none" \| "short" \| "long"`              | `"short"`                               | Anthropic prompt-cache policy: disabled, 5-minute ephemeral, or 1-hour extended.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `webSearchSidecar?`                   | `OcxWebSearchSidecarConfig`                | on                                      | Web-search sidecar options (see below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `visionSidecar?`                      | `OcxVisionSidecarConfig`                   | on                                      | Vision sidecar options (see below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `images?`                             | `OcxImagesConfig`                          | automatic OpenAI selection              | Standalone Images relay options for Codex's built-in `image_gen` tool (see below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `tokenGuardian?`                      | `OcxTokenGuardianConfig`                   | off                                     | Optional proactive OAuth refresh and Codex-account warmup policy; fields are listed below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `corsAllowOrigins?`                   | `string[]`                                 | `[]`                                    | Additional exact origins allowed by CORS. Loopback origins are always allowed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

`codexAccountNamespaces` keys are public selectors: 1–64 characters, starting and ending with an
ASCII letter or number, with letters, numbers, `.`, `_`, or `-` inside; reserved JavaScript object
names are rejected. Each value is either a valid pool-account id (never the internal `__main__`) or
`"@main"` for the Codex Desktop account. Provider and reserved `openai` / `combo` collisions are
checked case-insensitively; a namespaced combo alias cannot reuse a selector as its namespace prefix,
and configured pool ids or selector targets also cannot reuse a selector. Keep raw
account ids and emails private—the selector is the public name. In this foundation layer the map is
inert: it does not create model-picker entries, pin sessions, or alter Pool or Direct routing.

`maxConcurrentThreadsPerSession` is the camel-case field used by `PUT /api/v2`, not a
`config.json` key. `ocx v2 threads <n>` persists the corresponding
`max_concurrent_threads_per_session` value under `[features.multi_agent_v2]` in Codex's
`$CODEX_HOME/config.toml`; enable v2 first so that table exists.

## Provider diagnostic outbound safety

The dashboard provider connection test and live model discovery use a bounded GET-only outbound
transport. Without an outbound proxy, opencodex resolves the provider hostname once and connects
only to that validated address. HTTPS keeps the original hostname for Host, SNI, and certificate
verification; certificate verification cannot be disabled by provider config.

When `HTTP_PROXY`, `HTTPS_PROXY`, or `ALL_PROXY` applies, these two operations keep Bun's native fetch
so existing proxy behavior is not silently bypassed. URL/literal checks still run. Successful local DNS answers
are classified, but a local DNS failure is allowed through because proxy-only networks commonly
delegate name resolution to the proxy. The proxy chooses the final route, DNS answer, and peer, so
opencodex logs that this path cannot pin or verify the proxy-selected peer. This is an explicit
security limitation, not equivalent protection against DNS rebinding.

Private/local provider destinations require both `allowPrivateNetwork: true` and a matching
`NO_PROXY` entry whenever an outbound proxy is configured. Loopback entries are added to `NO_PROXY`
automatically. A LAN provider such as `192.168.1.50` must be added explicitly; otherwise connection
tests and model discovery reject it with an actionable message instead of sending it to the proxy.
Metadata and link-local destinations remain blocked even when `allowPrivateNetwork` is enabled.
The safety guard accepts exact hosts, domain suffixes, optional ports, bracketed IPv6, and `*` in
`NO_PROXY`; it does not interpret CIDR entries, so list each private provider host or address explicitly.

Both direct and proxied diagnostic paths reject redirects and report a credential-stripped target;
configure the final provider URL directly. Ordinary provider requests, streaming responses, and
retry paths are not migrated in this phase. Their redirect handling and per-hop destination review
remain deferred, so this phase does not close the main-request redirect finding.

## Combos (`config.combos`)

Failover / round-robin aliases live under `combos.<id>` with `targets` (provider + model), optional
`strategy`, `alias`, and `defaultEffort`. A combo is always routable by `combo/<id>` or its alias
when requested explicitly.

Catalog listing is stricter. `ocx sync`, `/v1/models`, and Codex's model picker only include a combo
when **every** target has discoverable capabilities that can be intersected:

- a positive `contextWindow` (from live `/models`, registry hints, or provider
  `modelContextWindows` / `contextWindow`)
- a non-empty `inputModalities` intersection (defaults to `["text"]` when a member omits modalities)

When a member is a bare relay id with no context metadata, or when members advertise **disjoint**
`inputModalities` (empty intersection), the combo is **omitted from the catalog** even though direct
requests still work. `ocx sync` surfaces a summary warning (and `console.warn` once per combo); the
Combos dashboard flags it under Needs attention. Fix by setting `modelContextWindows` / matching
modalities on the relay provider, or by pointing targets at models that already advertise compatible
fields.

If an older development build already ran `syncResumeHistory` before backup support existed, you can
also force the same native-provider recovery with `ocx recover-history --legacy-openai`.

:::note[Codex account pool]
Use the dashboard's **Codex Auth** page to add pool accounts and refresh quotas. The config stores
non-secret account metadata only; access and refresh tokens are kept in the hardened Codex account
credential store. Existing thread ids keep account affinity, while new sessions auto-route based on
`accountPoolStrategy`, quota, cooldown, and health. A pre-stream upstream **429**/**402** on one pool
account is retried once on an eligible alternate account in the same request (so Codex CLI does not
stall on a depleted primary while another account still has quota).
Pause keeps an account and its quota metadata visible, but excludes it from automatic switching,
retry/failover selection, cooldown recovery probes, and manual activation. Pausing also clears that
account's thread-affinity map: in-flight requests keep their captured credentials, but subsequent
turns are re-routed and cannot reuse the paused account. The exclusion survives
restarts; if every account is paused, Pool routing fails instead of silently selecting one.
**Pause exhausted** first refreshes eligible accounts that have credentials available and pauses
only those whose relevant quota window is freshly confirmed at 100%; accounts without credentials
and unknown or failed quota refreshes are left unchanged.
:::

**Rotation strategies** (new sessions only; bound threads are unchanged):

| Strategy          | Behaviour                                                                                                                                                                                                |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quota` (default) | When the active account's known usage crosses `autoSwitchThreshold`, pick the lowest-usage eligible account across 5h, weekly, and 30d windows. `autoSwitchThreshold: 0` disables quota-based picking.   |
| `round-robin`     | Even spread across eligible accounts. `accountPoolStickyLimit` (default `1`, range 1–100) keeps that many successful new-session binds on one pick before advancing.                                     |
| `fill-first`      | Drain the active account until cooldown, reauthentication, or (when set) `autoSwitchThreshold`; unknown usage does not force a switch. Then advance to the next eligible account in stable sorted order. |

Rotation strategies do not protect against provider enforcement — multi-account use may violate
provider terms of service.

For the Codex account pool and the OAuth account pools below, hard cooldown entries are
restart-safe: they are stored in `account-runtime-health.json` under the opencodex home, expired
entries are ignored, and the manual clear-cooldown action removes the persisted entry. Codex
reauthentication quarantines are stored there as well and are removed after successful
reauthentication. Codex Desktop `__main__` entries are bound to a SHA-256 fingerprint of the
physical ChatGPT account id rather than the raw id, so a replacement login does not inherit the
previous login's restrictions. Session affinity, probe leases, and transient failure counters
remain process-local and are lost on restart.

### anthropicAccountPool (experimental)

Opt-in routing across **multiple Anthropic OAuth accounts** already stored in `auth.json`
(issue [#294](https://github.com/GroepOnline/opencodex/issues/294)). **Default off.** This is
experimental and not battle-tested — enable only if you accept the risk that Anthropic may
restrict accounts that look like automated multi-account rotation. Accounts under the same
organization can share quota; pooling those will not help. Saving a second Anthropic account
turns the pool on automatically; you can still turn it off afterwards.

| Key                                         | Type                                       | Default   | Description                                                                                                                                                                                                                                                                                             |
| ------------------------------------------- | ------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `anthropicAccountPool.enabled?`             | `boolean`                                  | `false`   | When true, sticky session affinity + 429/529 overload cooldown failover across eligible Anthropic OAuth accounts.                                                                                                                                                                                       |
| `anthropicAccountPool.autoSwitchThreshold?` | `number`                                   | `80`      | For **new** sessions only: if the active account's **known** cached 5-hour usage is at/above this percent, pick the lowest-usage eligible account. Unknown usage does not force a switch. `0` disables quota-based picking (affinity + active only). Also used as the drain threshold for `fill-first`. |
| `anthropicAccountPool.strategy?`            | `"quota" \| "round-robin" \| "fill-first"` | `"quota"` | New-session rotation strategy when the pool is enabled. Same round-robin/fill-first semantics as `accountPoolStrategy`; `quota` uses 5-hour bars only (not Codex multi-window scoring). Applies to **new** sessions only.                                                                               |
| `anthropicAccountPool.stickyLimit?`         | `number`                                   | `1`       | Successful new-session binds retained on one round-robin selection before advancing. Range 1–100; only when `strategy` is `round-robin`.                                                                                                                                                                |

Reliability contract when enabled:

- A provider **429 or 529 overload** records cooldown from `Retry-After` (capped) or a default backoff, clears
  that account's affinities, and may rotate within the request (bounded attempts).
- Affinity maps are **process-local** (lost on restart) and size-bounded.
- Credential **401/403** failures mark `needsReauth` and exclude the account until login is fixed.
- When all eligible accounts are cooling, clients receive **429** with `Retry-After` when known —
  not an authentication error.

Toggle and warning also appear on **Providers → anthropic → Accounts** in the GUI.
:::caution[Experimental]
Leave this disabled unless you understand Anthropic account policy risk. Prefer manual
`ocx account use anthropic <id>` switching when unsure.
:::

### googleAntigravityAccountPool (experimental)

Opt-in routing across multiple `google-antigravity` OAuth accounts. The pool is off by
default. It uses the same Antigravity session id as thought-signature replay, and each
selected account supplies its own OAuth token and Cloud Code Assist project id.
Saving a second Antigravity account turns the pool on automatically; you can still turn
it off afterwards. The dashboard pool card on Providers → google-antigravity → Accounts
matches this config.

| Key                                                 | Type                                       | Default   | Description                                                                                                                    |
| --------------------------------------------------- | ------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `googleAntigravityAccountPool.enabled?`             | `boolean`                                  | `false`   | Enables sticky session affinity and 429/529 overload cooldown failover.                                                        |
| `googleAntigravityAccountPool.autoSwitchThreshold?` | `number`                                   | `80`      | New-session threshold for known cached 5-hour usage. Unknown usage keeps the active account. `0` disables quota-based picking. |
| `googleAntigravityAccountPool.strategy?`            | `"quota" \| "round-robin" \| "fill-first"` | `"quota"` | Selects new accounts for new sessions. Affinity still wins for an existing session.                                            |
| `googleAntigravityAccountPool.stickyLimit?`         | `number`                                   | `1`       | Number of successful new-session binds retained by round-robin before it advances. Range 1–100.                                |

The failover rule is strict. Only an explicit upstream HTTP 429 or HTTP 529 / `overloaded_error`
cools an account and allows an in-request rotation, with at most three failovers. Client
cancellation, HTTP 400, HTTP 502, EOF, and other transport failures do not rotate or cool
an account. Thought-signature replay state remains intact after a successful 429 failover.

Manage the pool through `/api/oauth/accounts/pool?provider=google-antigravity`,
`/api/oauth/accounts/clear-cooldown`, and the ordinary OAuth active-account endpoint.

:::caution[Experimental]
Multi-account rotation may conflict with provider account policies. Leave this disabled
unless you accept that risk.
:::

### cursorAccountPool (experimental)

Opt-in routing across multiple Cursor accounts added with `ocx login cursor` or by pasting a
Cursor user API key (JWT) on the Providers Cursor login surface. The pool is off by default
and turns on automatically when a second distinct account is saved. It does not probe or warm
accounts in the background. The dashboard pool card, `/api/oauth/accounts/pool?provider=cursor`,
`/api/oauth/accounts/import-key`, `/api/oauth/accounts/clear-cooldown`, and the ordinary OAuth
active-account endpoint all manage the same config.

| Key                                      | Type                                       | Default   | Description                                                                                                                     |
| ---------------------------------------- | ------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `cursorAccountPool.enabled?`             | `boolean`                                  | `false`   | Enables sticky session affinity and reactive quota failover.                                                                    |
| `cursorAccountPool.autoSwitchThreshold?` | `number`                                   | `80`      | New-session threshold for known cached account usage. Unknown usage keeps the active account. `0` disables quota-based picking. |
| `cursorAccountPool.strategy?`            | `"quota" \| "round-robin" \| "fill-first"` | `"quota"` | Selects accounts for new sessions. Existing sessions keep their affinity while that account remains eligible.                   |
| `cursorAccountPool.stickyLimit?`         | `number`                                   | `1`       | Number of successful new-session binds retained by round-robin before it advances. Range 1–100.                                 |

Cursor rotation occurs only when the adapter reports an explicit pre-output HTTP 429,
HTTP 529 / `overloaded_error`, `RESOURCE_EXHAUSTED`, or hard-quota failure. `adapter_eof`,
client cancellation, post-output failures, HTTP 502, and generic upstream errors do not
cool or switch an account. A request uses at most the shared three-attempt upstream budget.

Each logged-in Cursor account can show its own included-usage bars (unofficial `api2.cursor.sh`
period usage). A failed probe keeps last-known bars and marks them unavailable.

:::caution[Terms and account policy]
Automated multi-account use may violate Cursor's terms or trigger account enforcement.
OpenCodex does not hide or reduce that risk. Leave this disabled unless the account owner
has confirmed that the intended use is allowed.
:::

### claudeCode (OcxClaudeCodeConfig)

Claude Code inbound settings consumed by the `/v1/messages` surface, the `ocx claude`
launcher, and the GUI Claude page. Native-passthrough body bounds (added with the
body-occupancy guard):

| Key                              | Type                                              | Default         | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------- | ------------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claudeCode.bodyStallSec?`       | `number`                                          | `90`            | Native passthrough body inactivity budget in seconds — raw upstream-byte silence while a read is pending, never total duration. Min 1. Exactly `0` disables.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `claudeCode.bodyMaxBytes?`       | `number`                                          | `67108864`      | Native passthrough cumulative body byte cap (streamed SSE and buffered non-stream). Exactly `0` disables.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `claudeCode.authMode?`           | `"proxy" \| "subscription"`                       | unset (auto)    | How `ANTHROPIC_AUTH_TOKEN` is handled at launch. Unset means auto: opencodex detects Claude auth on every launch and picks subscription when it finds any, proxy when it finds none, and subscription with a warning when it cannot tell. An explicit value is never overridden by detection. See [Claude Code](/guides/claude-code/#auth-mode).                                                                                                                                                                                                                                                                                                                                               |
| `claudeCode.authModeMigratedAt?` | `string`                                          | unset           | Internal one-time marker. Written once when an upgrade pins a pre-`auto` config to `subscription`, so a deliberate subscriber is not silently moved onto the proxy. Do not set by hand.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `claudeCode.agentRouting?`       | `"pinned" \| "dynamic"`                           | `"pinned"`      | Routing policy for generated Claude Code subagents. `pinned` keeps one definition per featured route plus `ocx-self`. `dynamic` emits one `ocx-auto` definition and lets OpenCodex choose per dispatch from at most the first five usable `subagentModels`, using round-robin selection, one-request stickiness, and bounded combo failover. The generated frontmatter uses `model: "haiku"` only as a Claude Code placeholder; its `ocx-route-mode: dynamic` directive selects the real backend inside the proxy. The roster is an explicit allowlist: unknown, disabled, duplicate, stale, and nested-combo entries are excluded, and OpenCodex never discovers an unapproved paid fallback. |
| `claudeCode.subagentEffort?`     | `"low" \| "medium" \| "high" \| "xhigh" \| "max"` | unset (inherit) | Effort written to every generated `~/.claude/agents/ocx-*.md` definition. Unset lets each subagent inherit the parent Claude Code session effort. This controls Claude Code custom-agent frontmatter; it is separate from Codex `injectionEffort` guidance and proxy-side effort caps. Regenerate the definitions by starting through `ocx claude` after changing it.                                                                                                                                                                                                                                                                                                                          |

### Managed record shapes

`apiKeys[]` entries contain `id: string`, `name: string`, the generated `key: string`, and an ISO
`createdAt: string`. `codexAccounts[]` entries contain required `id`, `email`, and `isMain` fields,
plus optional `plan`, `chatgptAccountId`, and privacy-safe `logLabel` strings. These records are
normally dashboard-managed.

### `tokenGuardian` (`OcxTokenGuardianConfig`)

| Field                        | Type      | Default        | Meaning                                           |
| ---------------------------- | --------- | -------------- | ------------------------------------------------- |
| `enabled?`                   | `boolean` | `false`        | Global proactive-refresh switch.                  |
| `tickSeconds?`               | `number`  | `21600`        | Sweep interval (6 hours, minimum 60 seconds).     |
| `jitterSeconds?`             | `number`  | `300`          | Random delay added before a sweep.                |
| `concurrency?`               | `number`  | `3`            | Maximum simultaneous refreshes per sweep.         |
| `leadSeconds?`               | `number`  | `900`          | Extra refresh lead time beyond one tick.          |
| `failureBackoffBaseSeconds?` | `number`  | `300`          | Initial transient-failure backoff.                |
| `failureBackoffMaxSeconds?`  | `number`  | `3600`         | Backoff ceiling and permanent-failure delay.      |
| `codexWarmupEnabled?`        | `boolean` | `false`        | Opt into synthetic Codex pool-account validation. |
| `codexWarmupMaxAgeSeconds?`  | `number`  | `691200`       | Revalidate an account after 8 days.               |
| `codexWarmupModel?`          | `string`  | `gpt-5.4-mini` | Native model used for optional warmup.            |

## Remote access

By default opencodex binds to `127.0.0.1` (loopback only). When `hostname` is set to a non-loopback
address such as `0.0.0.0`, opencodex enforces token authentication on **both** the management API
(`/api/*`) and the data-plane (`/v1/responses`).

Set the `OPENCODEX_API_AUTH_TOKEN` environment variable before starting:

```bash
export OPENCODEX_API_AUTH_TOKEN="your-secret-token"
ocx start
```

The proxy refuses to start without this variable when binding beyond loopback. If you install a
background service for LAN access, export the same variable before `ocx service install` so launchd,
systemd, or Task Scheduler receives it. Clients must include the token in every request via the
`x-opencodex-api-key` header:

```
x-opencodex-api-key: your-secret-token
```

An `Authorization: Bearer …` header is also accepted. Dashboard-generated `apiKeys` may be used in
place of the environment token after startup; all candidates are compared in constant time
(`timingSafeEqual`) to prevent timing side-channels.

:::caution[LAN exposure]
Binding to `0.0.0.0` exposes your proxy — and all configured provider credentials — to the local
network. Only do this on trusted networks, and always set a strong `OPENCODEX_API_AUTH_TOKEN`.
:::

### Container image

The container image binds `0.0.0.0` by default via the `OPENCODEX_BIND_HOST` environment variable,
so the published port is reachable without a persisted `config.json`. Because that is a non-loopback
bind, the same token requirement applies: the proxy refuses to start unless a token is supplied. The
`deploy/container/compose.example.yml` example wires this through a file-backed Docker secret and
`OPENCODEX_API_AUTH_TOKEN_FILE`, which `scripts/container-entrypoint.sh` reads into
`OPENCODEX_API_AUTH_TOKEN` at startup. A bare `docker run` of the image **fails closed** unless you
provide the token yourself — either mount a token file and set `OPENCODEX_API_AUTH_TOKEN_FILE`, or
pass `OPENCODEX_API_AUTH_TOKEN` directly.

Local/dev uses the same image contract via repo-root `compose.yml` (loopback `:10100` only; no
Tailscale bind). Copy `.env.example` and run `bash scripts/healthz-smoke.sh` against
`http://127.0.0.1:10100/healthz`. Optional `OIDC_*` variables and
`deploy/oidc/authentik-ocx-client.placeholder.json` wire the ChefGroep Auth
product consumer (`client_id` `chefgroep-ocx-oidc`). The public issuer at
`https://auth.chefgroep.online/application/o/ocx/` is APPLY DONE 2026-09-18
(discovery/JWKS 200, authorize 302) and is not DNS HOLD. The runtime verifies
ChefGroep Auth ID tokens (JWKS) and runs `GET /oauth/login` → `/oauth/callback`
when `OIDC_REDIRECT_URI` is configured (`OIDC_CLIENT_SECRET_FILE` only for
confidential clients). Product OIDC is the only browser identity
that authorizes public dashboard management. Cloudflare Access may remain an
outer edge gateway during migration or defense in depth, but an Access login or
JWT does not authorize the dashboard by itself. Never commit a client secret;
use `OIDC_CLIENT_SECRET_FILE`. See [Access vs OIDC](/guides/access-vs-authentik/)
and `deploy/container/README.md`.

| Variable                    | Required for              | Meaning                                                                                                                                                                                                    |
| --------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OIDC_ISSUER`               | Token verify              | ChefGroep Auth issuer, including trailing slash. Default live value: `https://auth.chefgroep.online/application/o/ocx/`                                                                                    |
| `OIDC_CLIENT_ID`            | Token verify              | OIDC client id: the confidential `chefgroep-ocx-oidc` client or the public CIMD client metadata URL                                                                                                        |
| `OIDC_CLIENT_SECRET_FILE`   | Confidential browser flow | Path to the client secret. Never a raw `OIDC_CLIENT_SECRET` env var; omit it for a public PKCE/CIMD client                                                                                                 |
| `OIDC_REDIRECT_URI`         | `GET /oauth/login`        | Must match the registered client. Local default: `http://127.0.0.1:10100/oauth/callback`                                                                                                                   |
| `OIDC_ALLOWED_HOSTS`        | Public GUI                | Extra comma-separated hostnames (for example `ocx.chefgroep.online`) trusted for OIDC admission                                                                                                            |
| `OIDC_RESOURCE`             | Optional OIDC flow        | HTTPS RFC 8707 resource indicator sent on authorize and token exchange                                                                                                                                     |
| `OIDC_OWNER_GROUPS`         | Required for OIDC (1+)    | Comma-separated ChefGroep Auth `groups` granted the `owner` management role (full dashboard and destructive actions); OIDC fails closed if no group policy is set                                          |
| `OIDC_OPERATOR_GROUPS`      | Required for OIDC (1+)    | Comma-separated ChefGroep Auth `groups` granted the `operator` management role (operational mutations without destructive stop/provider ownership)                                                         |
| `OIDC_VIEWER_GROUPS`        | Required for OIDC (1+)    | Comma-separated ChefGroep Auth `groups` granted the read-only `viewer` management role                                                                                                                     |
| `OIDC_REQUIRED_GROUPS`      | Legacy fallback           | Legacy comma-separated ChefGroep Auth `groups` mapped to `OIDC_REQUIRED_GROUPS_ROLE`; at least one group variable (`OIDC_*_GROUPS`) must be set when OIDC is enabled and session revalidation fails closed |
| `OIDC_REQUIRED_GROUPS_ROLE` | Legacy fallback role      | Management role assigned to `OIDC_REQUIRED_GROUPS` matches (`owner`, `operator`, or `viewer`; default: `owner`)                                                                                            |
| `CF_ACCESS_ALLOWED_HOSTS`   | Optional edge injection   | Comma-separated proxy hostnames for which Codex client injection adds Cloudflare service-header environment mappings; this never authorizes the dashboard                                                  |

Under `read_only: true` the only writable paths are the `/var/lib/opencodex` volume (`OPENCODEX_HOME`)
and the `/tmp` tmpfs. A clean image ships no Codex install, so Codex-config injection is skipped and
the proxy writes nothing outside those paths. If you mount a real Codex home into the container,
point `CODEX_HOME` at a **writable** location — the proxy rewrites `config.toml` and the model catalog
there on startup, and a read-only mount will fail closed.

### SSH port forwarding

You do not need a non-loopback bind to use a proxy on another machine. Forward the port
over SSH and leave `hostname` at its `127.0.0.1` default:

```bash
ssh -L 20100:localhost:10100 you@remote
```

The local port does not have to match the remote one. opencodex treats any request whose
`Host` resolves to `localhost`, `127.0.0.1`, or `::1` as loopback regardless of port, so
`http://localhost:20100/v1` works for Codex CLI, Claude Code, the dashboard, and `curl`.

Point the client at the forwarded port yourself — `ocx` only ever writes `127.0.0.1` with the
local default port into client config, so a forwarded setup needs the base URL set by hand.

Provider OAuth login is the one flow a single forward does not cover: the login callback
listens on a fixed port on the _remote_ machine. Either run `ocx login <provider>` there, or
forward that port too:

```bash
ssh -L 20100:localhost:10100 -L 1455:localhost:1455 you@remote
```

:::caution[Forwarded loopback is unauthenticated]
A loopback bind has no token authentication — that is what makes the default setup usable
without configuration. A plain `ssh -L` keeps the listener on your own loopback interface, so
nothing else can reach it. But `ssh -g -L`, container port publishing, and some devcontainer
or Codespaces forwarding modes bind the _client_ side to `0.0.0.0`, which exposes both the
management API and the data plane to that network with no credential. Use `-L` without `-g`,
or bind the forward explicitly to loopback (`ssh -L 127.0.0.1:20100:localhost:10100`).
:::

## Metrics endpoints

opencodex exposes a process-local metrics registry on two management endpoints:

- `GET /metrics` — Prometheus text exposition format, served with
  `Content-Type: text/plain; version=0.0.4; charset=utf-8` and `Cache-Control: no-store`.
- `GET /api/metrics/json` — the same registry as a JSON snapshot.

Both endpoints sit behind the **independent management-auth boundary**, not data-plane
authentication. Unauthenticated requests and requests carrying only data-plane credentials
receive `401`. For remote scrapes, authenticate with the admin credential — the
`OPENCODEX_ADMIN_AUTH_TOKEN` environment variable, or the generated `admin-api-token` file in
the opencodex config directory — via the `x-opencodex-api-key` or `Authorization: Bearer …`
header. The browser dashboard reaches `/api/metrics/json` through its authenticated session.

The registry covers process gauges (uptime, memory, active turns, drain state), request
counts, request-duration and time-to-first-output histograms, and token counts. Counters are
**process-lifetime only**: existing `usage.jsonl` history is not replayed at startup, a
restart resets all counters, and each usage row is recorded immediately after a successful
process-local usage append. Scrapes perform no usage-log reads.

Request durations are elapsed milliseconds, not Unix timestamps. Streams longer than one
hour retain their full duration. Negative, non-finite, or implausibly long measurements
are recorded as zero, so a zero does not necessarily mean an instantaneous request.
Live measurements allow process uptime plus one second of clock slack; persistence
allows at least one hour for previously measured rows. Rejections emit
`usage_duration_rejected` with `reason`, `durationMs`, `capMs`, and `uptimeMs`.

Exported labels are fixed, bounded categories only: surface, HTTP status class, terminal
status, and token type. Provider, model, account, request, conversation, error, and prompt
values are never emitted as labels or output.

When [rate limiting](#rate-limiting) is enabled, the registry additionally exposes bounded,
aggregate-only admission series:

- `opencodex_rate_limit_requests_total`: admission decisions by fixed `surface`, `source`
  (`principal` or `overflow`), and `result` (`allowed` or `denied`) labels.
- `opencodex_rate_limit_websocket_reservations_total`: WebSocket concurrency reservation
  outcomes by fixed `reason` label.
- `opencodex_rate_limit_websocket_connections` and
  `opencodex_rate_limit_websocket_tracked_principals`: current admitted WebSocket
  concurrency gauges.
- `opencodex_rate_limit_principal_buckets` and `opencodex_rate_limit_overflow_surfaces`:
  current limiter bucket-allocation gauges.

The JSON snapshot carries the same data in an optional `rateLimit` subtree. Rate-limit
metrics appear only while rate limiting is enabled: default-off servers emit no rate-limit
series or subtree at all. Like the rest of the registry they are process-local (reset on
restart), and collection is read-only: scraping never consumes tokens, creates buckets, or
otherwise mutates limiter state, and no principal, fingerprint, credential, Origin, or
address values are ever emitted.

A minimal Prometheus scrape config, with the admin token supplied from a secret file rather
than inlined:

```yaml
scrape_configs:
  - job_name: opencodex
    metrics_path: /metrics
    scheme: http
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/secrets/opencodex-admin-token
    static_configs:
      - targets: ["proxy-host:10100"]
```

The credentials file must contain the admin credential; data-plane `ocx_` keys and
`OPENCODEX_API_AUTH_TOKEN` do not authorize management endpoints.

## Rate limiting

`rateLimit` adds optional, opt-in admission rate limiting in front of the proxy's API surfaces.
It is disabled by default: configs without the key (and configs with `enabled: false`) behave
exactly as before, with no limiter running and no extra headers.

```json
{
  "rateLimit": {
    "enabled": true,
    "loopbackBypass": false,
    "maxBuckets": 10000,
    "staleAfterMs": 600000,
    "surfaces": {
      "responses-http": { "requestsPerMinute": 300, "burst": 60 },
      "management": { "requestsPerMinute": 240, "burst": 60 }
    },
    "websocket": { "perPrincipal": 16, "global": 128 }
  }
}
```

| Field             | Type                                     | Default           | Meaning                                                                                                                                                                                                          |
| ----------------- | ---------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`         | `boolean`                                | — (required)      | Master switch. `false` keeps the feature fully off.                                                                                                                                                              |
| `loopbackBypass?` | `boolean`                                | `false`           | Explicitly exempt loopback callers. Judged only by the trusted socket address or a loopback bind — never by `Origin` or forwarded headers, which any client can spoof. Only valid with `enabled: true`.          |
| `maxBuckets?`     | `number`                                 | `10000`           | Hard cap on tracked per-principal buckets. At the cap, new identities share a bounded per-surface overflow bucket (fail-closed) instead of allocating more state.                                                |
| `staleAfterMs?`   | `number`                                 | `600000`          | Idle time before a bucket may be evicted to make room at the cap.                                                                                                                                                |
| `surfaces?`       | per-surface `{requestsPerMinute, burst}` | built-in defaults | Fixed policy overrides per surface. Unknown surface names, non-positive rates, and non-integer bursts are rejected by config validation.                                                                         |
| `websocket?`      | `{perPrincipal?, global?}`               | `16` / `128`      | Concurrent open WebSocket connections (Responses transport and live sideband relays) per principal and in total. `perPrincipal` must not exceed `global`; an omitted value counts as its default for this check. |

### Surfaces and defaults

Each API surface has its own token bucket per caller. The surface names accepted under
`surfaces` and their built-in defaults:

| Surface               | Endpoints                                                            | Default rpm / burst |
| --------------------- | -------------------------------------------------------------------- | ------------------- |
| `management`          | `/api/*`                                                             | 240 / 60            |
| `responses-http`      | `POST /v1/responses`, `POST /v1/responses/compact`                   | 300 / 60            |
| `responses-websocket` | `/v1/responses` WebSocket handshakes                                 | 60 / 20             |
| `chat-completions`    | `POST /v1/chat/completions`                                          | 300 / 60            |
| `claude-messages`     | `POST /v1/messages`, `POST /v1/messages/count_tokens`                | 300 / 60            |
| `images`              | `POST /v1/images/generations`, `POST /v1/images/edits`               | 60 / 10             |
| `search`              | `POST /v1/alpha/search`                                              | 120 / 30            |
| `live`                | `POST /v1/live`, `POST /v1/realtime/calls`, live sideband WebSockets | 60 / 10             |
| `model-discovery`     | `GET /v1/models`                                                     | 120 / 30            |
| `failed-auth`         | rejected credentials on any endpoint (shared per-socket bucket)      | 10 / 10             |

### How callers are identified

Buckets are keyed by an opaque, HMAC-derived principal computed inside the auth layer — never
by the raw credential. The identity used, in order of preference:

1. a **validated** data-plane admission credential (`OPENCODEX_API_AUTH_TOKEN` or a configured
   `apiKeys` entry), so each admitted key gets its own budget;
2. a **validated** management admin token or GUI session (management surface);
3. the remote socket address, when Bun exposes a trustworthy one;
4. a shared anonymous bucket.

An invalid or made-up key never earns its own bucket: it is rejected with `401` by the existing
auth layer and consumes one token from a separate `failed-auth` bucket keyed on the trusted
socket address. That bucket is shared across every endpoint (including `GET
/v1/opencodex/artifacts/*`, which has no request-rate surface of its own), is deliberately
tight — 10 rejections per minute by default — and replaces the `401` with a `429` once
exhausted, bounding pre-auth credential guessing on an exposed bind without ever touching an
admitted caller's budget. Successful and credential-free requests are never charged against
it. The remote-address and anonymous identities apply only to callers the server actually
admits without a credential. `Origin`,
forwarded-IP headers, emails, model ids, and request bodies are never used as identity, and the
HMAC secret is process-local — it is not part of `config.json` and is never logged or exported.

### 429 responses

Denied requests return `429` with integer `Retry-After`, `RateLimit-Limit`,
`RateLimit-Remaining`, and `RateLimit-Reset` headers, using the error envelope native to the
surface: the OpenAI error shape on OpenAI-compatible routes, the Anthropic error shape on
`/v1/messages*`, and the management JSON shape on `/api/*`.

Authentication and origin checks always keep their existing precedence: an invalid key still
gets `401` and a rejected cross-origin request still gets `403`, and neither allocates or
consumes any limiter budget. A request is charged only after it passes those checks.

WebSocket handshakes are charged against their surface's request rate at upgrade time
(`responses-websocket` for the Responses transport, `live` for voice sideband joins), and
long-lived connections additionally hold a concurrency slot that is reserved before the
handshake completes, rolled back if the upgrade fails, and released when the socket closes for
any reason.

## Providers (`OcxProviderConfig`)

| Field                              | Type                                                                                        | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `adapter`                          | `string`                                                                                    | One of `openai-chat`, `openai-responses`, `anthropic`, `google`, `kiro`, `cursor`, `azure-openai` (or alias `azure`).                                                                                                                                                                                                                                                                                                    |
| `baseUrl`                          | `string`                                                                                    | Upstream API base URL. Most built-in fixed endpoints ignore a mismatch; newly promoted collision-safe key presets preserve an older same-named custom destination. See [Fixed provider endpoints](#fixed-provider-endpoints).                                                                                                                                                                                            |
| `responsesPath?`                   | `string`                                                                                    | Optional relative resource path for key-auth `openai-responses` requests. It must start with `/` and contain no URL scheme, query, or fragment. When omitted, the adapter keeps its legacy `/v1/responses` URL construction.                                                                                                                                                                                             |
| `allowPrivateNetwork?`             | `boolean`                                                                                   | Opt-in for localhost / RFC1918 / unique-local upstreams. Required for OmniRoute self-host on `127.0.0.1:20128`. Metadata endpoints stay blocked.                                                                                                                                                                                                                                                                         |
| `compat?`                          | `{ thinkingFormat?, sessionAffinity?, supportsStrictMode?, maxTokensField? }`               | Additive openai-chat wire-compat matrix. Does not replace `thinkingToggleModels` / `thinkingBudgetModels` / `promptCacheKey` lists when those are set. `thinkingFormat`: `openai` \| `openrouter` \| `thinking-type` \| `qwen` \| `thinking-budget`. `sessionAffinity`: `none` \| `prompt-cache-key` \| `x-session-id`. `maxTokensField`: `max_tokens` \| `max_completion_tokens`.                                       |
| `disabled?`                        | `boolean`                                                                                   | Keep the provider on disk but exclude it from routing and model/catalog listings.                                                                                                                                                                                                                                                                                                                                        |
| `apiKey?`                          | `string`                                                                                    | API key, or an `${ENV_VAR}` / `$ENV_VAR` reference resolved at request time.                                                                                                                                                                                                                                                                                                                                             |
| `apiKeyTransport?`                 | `"x-api-key" \| "bearer"`                                                                   | Anthropic API-key header style. Defaults to native `x-api-key`; set `"bearer"` for compatible gateways that require `Authorization: Bearer <key>`. Valid only for key-auth `anthropic` providers.                                                                                                                                                                                                                        |
| `apiKeyPool?`                      | `ApiKeyPoolEntry[]`                                                                         | Multi-key pool. `apiKey` mirrors the active entry; each item has `id`, `key`, optional `label`, and optional numeric `addedAt`.                                                                                                                                                                                                                                                                                          |
| `defaultModel?`                    | `string`                                                                                    | Model used when this provider is selected without an explicit model.                                                                                                                                                                                                                                                                                                                                                     |
| `models?`                          | `string[]`                                                                                  | Seed/fallback model list. When `liveModels` is `false`, these are the only discovered models.                                                                                                                                                                                                                                                                                                                            |
| `liveModels?`                      | `boolean`                                                                                   | Fetch the provider's live model catalog on start/sync (default `true`). Built-in presets may use a trusted registry URL/query/filter; custom providers default to `${baseUrl}/models`. Set `false` to use only configured `models`.                                                                                                                                                                                      |
| `selectedModels?`                  | `string[]`                                                                                  | Catalog allowlist applied after discovery. A non-empty list exposes only those ids to Codex; empty/omitted exposes all discovered models.                                                                                                                                                                                                                                                                                |
| `contextWindow?`                   | `number`                                                                                    | Provider-wide Codex-visible context-window cap for routed catalog entries. Live metadata below this value is kept.                                                                                                                                                                                                                                                                                                       |
| `modelContextWindows?`             | `Record<string,number>`                                                                     | Model-specific context-window caps. These override `contextWindow` for matching model ids and never raise smaller live metadata.                                                                                                                                                                                                                                                                                         |
| `modelInputModalities?`            | `Record<string,string[]>`                                                                   | Model-specific catalog input hints such as `["text"]` or `["text", "image"]`.                                                                                                                                                                                                                                                                                                                                            |
| `modelMaxInputTokens?`             | `Record<string,number>`                                                                     | Model-specific max input token limits used for catalog auto-compaction hints. Values must be positive integers.                                                                                                                                                                                                                                                                                                          |
| `defaultMaxOutputTokens?`          | `number`                                                                                    | Provider-wide `openai-chat` fallback for `max_tokens` when the client omits `max_output_tokens`. Explicit requests still win.                                                                                                                                                                                                                                                                                            |
| `modelMaxOutputTokens?`            | `Record<string,number>`                                                                     | Model-specific `openai-chat` fallback output budgets. Exact/model-pattern matches beat `defaultMaxOutputTokens`; all values must be positive integers.                                                                                                                                                                                                                                                                   |
| `headers?`                         | `Record<string,string>`                                                                     | Extra upstream headers. Authorization, cookies, API-key headers, embedded newlines, and invalid header names are rejected.                                                                                                                                                                                                                                                                                               |
| `openRouterRouting?`               | `OpenRouterProviderRouting`                                                                 | Default OpenRouter provider preferences. Supports `order`, `only`, and `allowFallbacks`; valid only with the canonical OpenRouter base URL and `openai-chat` adapter.                                                                                                                                                                                                                                                    |
| `modelOpenRouterRouting?`          | `Record<string,OpenRouterProviderRouting>`                                                  | Exact model-id overrides for `openRouterRouting`. A matching entry replaces the provider-wide default.                                                                                                                                                                                                                                                                                                                   |
| `authMode?`                        | `"key" \| "forward" \| "oauth"`                                                             | How to authenticate (default `key`). See [Providers](/guides/providers/#auth-modes).                                                                                                                                                                                                                                                                                                                                     |
| `codexAccountMode?`                | `"pool" \| "direct"`                                                                        | Only for canonical `openai`; defaults to Pool when omitted. Direct short-circuits pool state.                                                                                                                                                                                                                                                                                                                            |
| `refreshPolicy?`                   | `"proactive" \| "lazy-only" \| "disabled"`                                                  | Override this OAuth provider's Token Guardian policy.                                                                                                                                                                                                                                                                                                                                                                    |
| `reasoningEfforts?`                | `string[]`                                                                                  | Provider-wide Codex reasoning labels to advertise and send (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`).                                                                                                                                                                                                                                                                                                           |
| `modelReasoningEfforts?`           | `Record<string,string[]>`                                                                   | Model-specific reasoning labels. An empty list hides the effort control and removes a stale caller `reasoning.effort` in Responses passthrough. Configured ladders and wire aliases also normalize explicitly supplied efforts; absent efforts are not injected.                                                                                                                                                         |
| `modelSupportsReasoningSummaries?` | `Record<string,boolean>`                                                                    | Model-specific reasoning-summary capability. Set a model to `false` to stop advertising summaries and strip summary-delivery fields before an `openai-responses` request.                                                                                                                                                                                                                                                |
| `modelReasoningSummaryDelivery?`   | `Record<string,"sequential" \| "sequential_cutoff" \| "concurrent" \| "concurrent_cutoff">` | Model-specific Responses delivery enum. A configured model stays summary-capable and only an existing `stream_options.reasoning_summary_delivery` is rewritten; do not combine it with a `false` summary capability for the same model.                                                                                                                                                                                  |
| `modelAdapters?`                   | `Record<string,string>`                                                                     | Per-model wire override for a gateway that fronts models speaking different wires. Keys are upstream native model ids; values must be `openai-chat` or `openai-responses`. Useful when one model needs the Responses API for hosted tools such as `web_search` while its siblings are fine on chat completions. Models the upstream pins to a single wire, and the canonical ChatGPT forward provider, reject overrides. |
| `reasoningEffortMap?`              | `Record<string,string>`                                                                     | Provider-wide wire aliases for reasoning labels. Use only when the upstream expects a different value.                                                                                                                                                                                                                                                                                                                   |
| `modelReasoningEffortMap?`         | `Record<string,Record<string,string>>`                                                      | Model-specific wire aliases for reasoning labels.                                                                                                                                                                                                                                                                                                                                                                        |
| `noReasoningModels?`               | `string[]`                                                                                  | Models that reject effort control: Chat Completions omits `reasoning_effort`; Responses passthrough removes only `reasoning.effort`, preserving other reasoning fields and omitting the object if empty.                                                                                                                                                                                                                 |
| `noTemperatureModels?`             | `string[]`                                                                                  | Models that reject caller-specified `temperature`.                                                                                                                                                                                                                                                                                                                                                                       |
| `noTopPModels?`                    | `string[]`                                                                                  | Models that reject caller-specified `top_p`.                                                                                                                                                                                                                                                                                                                                                                             |
| `noPenaltyModels?`                 | `string[]`                                                                                  | Models that reject presence/frequency penalties.                                                                                                                                                                                                                                                                                                                                                                         |
| `parallelToolCalls?`               | `boolean`                                                                                   | Enable/disable parallel tool calls. OpenAI Chat defaults on; non-chat adapters advertise support only on explicit `true`.                                                                                                                                                                                                                                                                                                |
| `responsesItemIdRepair?`           | `{ message?: string[]; reasoning?: string[]; repairMissingTerminalIds?: boolean }`          | Provider-local, disabled-by-default passthrough SSE repair for exact `message` / `reasoning` placeholder ids and missing terminal ids. Downstream only; function-call ids and `call_id` are never rewritten.                                                                                                                                                                                                             |
| `autoToolChoiceOnlyModels?`        | `string[]`                                                                                  | Models whose `tool_choice` accepts only `auto` or `none`; forced/named choices are downgraded.                                                                                                                                                                                                                                                                                                                           |
| `preserveReasoningContentModels?`  | `string[]`                                                                                  | Models that require prior assistant `reasoning_content` to remain in chat history.                                                                                                                                                                                                                                                                                                                                       |
| `thinkingToggleModels?`            | `string[]`                                                                                  | Chat models using a vendor `thinking.enabled` toggle instead of an effort ladder.                                                                                                                                                                                                                                                                                                                                        |
| `thinkingBudgetModels?`            | `string[]`                                                                                  | Chat models using an integer `thinking_budget`; effort is mapped to a budget fraction.                                                                                                                                                                                                                                                                                                                                   |
| `noVisionModels?`                  | `string[]`                                                                                  | Text-only models — the [vision sidecar](/guides/sidecars/) describes images for them. Matching tolerates an Ollama `:size` tag.                                                                                                                                                                                                                                                                                          |
| `escapeBuiltinToolNames?`          | `boolean`                                                                                   | Anthropic-compatible gateways such as Umans can require tool-name escaping on the wire; opencodex strips the prefix before returning tool calls to Codex.                                                                                                                                                                                                                                                                |
| `googleMode?`                      | `"ai-studio" \| "vertex" \| "cloud-code-assist"`                                            | Google transport/auth mode. Default `ai-studio`.                                                                                                                                                                                                                                                                                                                                                                         |
| `project?`                         | `string`                                                                                    | Vertex project id or Antigravity Cloud Code Assist project id.                                                                                                                                                                                                                                                                                                                                                           |
| `location?`                        | `string`                                                                                    | Vertex location; environment fallback is `GOOGLE_CLOUD_LOCATION`.                                                                                                                                                                                                                                                                                                                                                        |
| `mcpServers?`                      | `Record<string,CursorMcpServerConfig>`                                                      | **Cursor only.** MCP servers started over stdio or reached over Streamable HTTP; fields are listed below.                                                                                                                                                                                                                                                                                                                |
| `desktopExecutor?`                 | `DesktopExecutorConfig`                                                                     | **Cursor only.** External computer-use/record-screen commands; fields are listed below.                                                                                                                                                                                                                                                                                                                                  |
| `unsafeAllowNativeLocalExec?`      | `boolean`                                                                                   | **Cursor adapter only.** Legacy compatibility boolean for the Cursor server-driven local `read` / `write` / `delete` / `ls` / `grep` / `shell` / `fetch` executor. Equivalent to `nativeLocalExec: "on"` when `nativeLocalExec` is unset; an explicit `nativeLocalExec` value always wins. Defaults to `false`. Prefer `nativeLocalExec` for new configs. See [Cursor provider](#cursor-provider-adapter-cursor) below.  |
| `nativeLocalExec?`                 | `"off" \| "codex-sandbox" \| "on"`                                                          | **Cursor adapter only.** Native local exec policy for the Cursor server-driven executor. `"off"` (default) rejects it; `"on"` is the trusted-local opt-in; `"codex-sandbox"` is accepted for backwards compatibility but is fail-closed like `"off"`. See [Cursor provider](#cursor-provider-adapter-cursor) below.                                                                                                      |

### Fixed provider endpoints

Routing resolves a provider's endpoint before any adapter sees it, and for most built-in
providers the registry's own endpoint wins over a `baseUrl` in your config. Four kinds of entry
keep the configured URL at this stage:

- providers that opt into an override — `ollama`, `vllm`, `lm-studio`, `litellm`, `qwen-cloud`
  and `alibaba-token-plan-intl`;
- providers whose registry endpoint is a template you fill in, such as `azure-openai` and
  `cloudflare-ai-gateway`;
- newly promoted fixed API-key presets that protect name collisions: if an older same-named
  custom provider points somewhere else, it remains custom instead of sending that key to the new
  registry host;
- providers you define yourself, which are not in the registry at all.

Adapters may adjust the resolved URL afterward. The `kiro` adapter, for example, follows the API
region of the imported credential for a canonical `runtime.{region}.kiro.dev` host. See
[Adapters](/reference/adapters/) for per-adapter rules.

When routing discards a configured `baseUrl`, opencodex logs a warning. It names the registry
endpoint in full and your configured one by origin only, shown as `https://host/…` when it had a
path — a configured path can itself be a credential, so none of it is logged. Either drop the
`baseUrl` — the registry endpoint is what routing will use regardless — or switch to the provider
whose endpoint matches the URL you wanted.
Picking the right entry matters when a vendor runs one product in several regions:
`alibaba-token-plan` is pinned to Beijing while `alibaba-token-plan-intl` covers the
international endpoints, and a key issued for one is rejected by the other.

For broken `openai-responses` compatibility gateways, `responsesItemIdRepair` belongs on the
provider object itself, for example:

```json
{
  "providers": {
    "custom-gateway": {
      "adapter": "openai-responses",
      "baseUrl": "https://gateway.example/v1",
      "apiKey": "${GATEWAY_KEY}",
      "responsesItemIdRepair": {
        "reasoning": ["rs_0"],
        "message": ["msg_0"],
        "repairMissingTerminalIds": true
      }
    }
  }
}
```

The placeholder lists are exact string matches only. Leave the field unset for normal/stateful
Responses providers so passthrough stays byte-for-byte identical to upstream.

## Cursor provider (`adapter: "cursor"`)

The Cursor bridge is experimental. After `ocx login cursor`, add or edit the `cursor` entry under
`providers` in `~/.opencodex/config.json` (Windows: `%USERPROFILE%\.opencodex\config.json`).

Cursor Router's complete optimization ladder is exposed as separate Codex model ids because Codex's
model picker cannot render Cursor-specific model parameters:

| Codex model                | Cursor Router mode                          |
| -------------------------- | ------------------------------------------- |
| `cursor/auto`              | Team/account default (backwards compatible) |
| `cursor/auto-cost`         | Cost                                        |
| `cursor/auto-balance`      | Balance                                     |
| `cursor/auto-intelligence` | Intelligence                                |

The explicit variants all send Cursor's `default` model with its `optimization` model parameter, so
the selection is preserved on every request. They remain available when live model discovery omits
`default`, just like the original `cursor/auto` entry.

By default, Cursor's server-driven native local tools stay **disabled**. Codex keeps using its own
tools (`apply_patch`, `exec_command`, and so on) with approval and sandbox policy. Use the
`nativeLocalExec` field to choose a policy:

- **`"off"` (default, safest)** — rejects all Cursor server-driven local `read`, `write`, `delete`,
  `ls`, `grep`, `shell`, and `fetch` execution. Use this unless you have deliberately opted in.
- **`"on"` (trusted-local opt-in)** — always allows Cursor-native local execution for this provider.
  Use it only for a trusted local experiment on a host where every data-plane caller is trusted.
- **`"codex-sandbox"` (accepted, fail-closed)** — recognized for backwards compatibility, but
  currently behaves like `"off"`. Responses `instructions` / `system` / `developer` text is
  caller-controlled prose, and opencodex has no trustworthy per-request attestation that it reflects
  a real Codex sandbox state, so it never authorizes native local exec.

```json
{
  "providers": {
    "cursor": {
      "adapter": "cursor",
      "baseUrl": "https://api2.cursor.sh",
      "authMode": "oauth",
      "defaultModel": "auto",
      "nativeLocalExec": "off"
    }
  }
}
```

The field belongs on the **provider object** (`providers.cursor`), not at the top level of
`config.json`.

You can also set it from the [web dashboard](/guides/web-dashboard/): **Providers →
Cursor → Edit JSON**, set `"nativeLocalExec"` to `"off"`, `"on"`, or `"codex-sandbox"`, save, then
restart the proxy (`ocx restart` or `ocx stop` + `ocx start`).

The legacy `unsafeAllowNativeLocalExec: true` boolean is still accepted and is equivalent to
`nativeLocalExec: "on"` when `nativeLocalExec` is unset; an explicit `nativeLocalExec` value always
wins. Prefer `nativeLocalExec` for new configs.

MCP, screen recording, and computer-use use separate `mcpServers` / `desktopExecutor` config and are
not controlled by this field.

### Cursor integration records

Each `mcpServers.<name>` value accepts either `command` (stdio) or `url` (Streamable HTTP). Stdio
entries also accept `args?: string[]`, `env?: Record<string,string>`, and `cwd?: string`; HTTP entries
accept `headers?: Record<string,string>`. Both forms support `enabled?: boolean` (default true) and
`toolPrefix?: string`.

`desktopExecutor` accepts `computerUseCommand?`, `recordScreenCommand?`, `cwd?`,
`env?: Record<string,string>`, and `timeoutMs?` (default `30000`). Commands run through `sh -c`, read
one JSON request from stdin, and must write one JSON result to stdout.

:::caution[Security]
`"off"` is the safest default. The default loopback bind admits **any** local process without auth
(including other local users on multi-user machines), and request text such as Codex sandbox
markers never authorizes native local exec. Leave `nativeLocalExec` unset or set it to `"off"`
unless you explicitly want Cursor-native local execution that bypasses Codex approval and sandbox
semantics.
:::

## OpenRouter provider routing

OpenRouter can serve one model through multiple inference providers. Use `openRouterRouting` to
keep requests on preferred providers, or `modelOpenRouterRouting` when different models need
different endpoints. This is especially useful for prompt-cache affinity: cache support, hit rates,
retention, and pricing can differ substantially between providers, and automatic provider changes
may turn expected cache hits into full-price uncached requests.

The configuration mirrors OpenRouter's provider-selection fields. Provider names are OpenRouter
provider slugs. `allowFallbacks: false` makes the preference fail closed; `true` lets OpenRouter use
other eligible providers after the ordered list. An `only` list is always an allowlist.

```json
{
  "providers": {
    "openrouter": {
      "adapter": "openai-chat",
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKey": "${OPENROUTER_API_KEY}",
      "openRouterRouting": {
        "order": ["deepseek"],
        "allowFallbacks": false
      },
      "modelOpenRouterRouting": {
        "anthropic/claude-sonnet-5": {
          "only": ["anthropic"],
          "allowFallbacks": false
        }
      }
    }
  }
}
```

Model keys are exact OpenRouter model ids, without the outer OpenCodex provider prefix. With the
example above, select `openrouter/anthropic-claude-sonnet-5` in Codex; OpenCodex restores the native
`anthropic/claude-sonnet-5` id before applying the model-specific rule.

## Auto-router (`router`)

The auto-router reorders automatic provider fallback chains by a weighted score instead of
keeping your configured order. It is **off by default** and activates only when
`router.mode` is exactly `"auto"`:

```json
{
  "router": {
    "mode": "auto",
    "weights": { "cost": 1, "latency": 1, "quality": 1 },
    "latencyWindowMs": 604800000
  }
}
```

| Field              | Type                            | Default | Description                                                                      |
| ------------------ | ------------------------------- | ------- | -------------------------------------------------------------------------------- |
| `mode?`            | `"off" \| "auto"`               | `"off"` | `"auto"` enables score-based reordering of fallback chains.                      |
| `weights?`         | `{ cost?, latency?, quality? }` | all `1` | Score weights. Clamped to 0..10; non-numbers fall back to defaults.              |
| `latencyWindowMs?` | `number`                        | 7 days  | How far back p50 request durations are sampled from the usage log (minimum 60s). |

Each target scores `weights.cost * cost + weights.latency * latency + weights.quality * quality`
(lower wins). Cost is a blended EUR-per-1k estimate relative to the most expensive candidate in
the chain; latency is the measured p50 duration relative to the slowest candidate (neutral 0.5
without history); quality comes from a coarse static family tier (0 = frontier .. 3 = small/fast,
unknown models sit conservatively at 2). Ties keep your configured order.

User-defined combos always keep their explicit order — only synthetic fallback chains reorder.
Fallback behavior itself (`allowedFails`, cooldowns) is unchanged. Inspect what the router
would pick via [`GET /api/router`](/reference/management-api/#auto-router).

## Static model allowlists

Some providers expose very large or slow live model catalogs. Set `liveModels` to `false` when you
want Codex to see only the models pinned in `models`:

When `liveModels` is `false` and `models` is empty or omitted, opencodex exposes no routed models
for that provider.

Live discovery rejects a response before caching when it exceeds 4 MiB or 2,000 raw model rows.
Built-in presets may lower either limit and filter mixed catalogs to chat-eligible rows. An
oversized or malformed response follows the normal stale/configured fallback path, while
ineligible rows are excluded. A valid result with zero eligible rows remains an authoritative
empty catalog; OpenCodex never silently truncates an over-limit response.

Use `selectedModels` for a different purpose: discovery still runs, but only the selected ids are
published to Codex's catalog and `/v1/models`. The dashboard's full model list remains available so
the allowlist can be changed later.

Preview GPT-5.6 fallback entries use the same mechanism. The OpenAI API-key preset seeds base and
Pro ids with context `1050000` and max input `922000`; the OpenRouter preset seeds
`openai/gpt-5.6-sol`, `openai/gpt-5.6-terra`, and `openai/gpt-5.6-luna` with context `1050000`.
The Pool/Direct Codex catalog contract is `372000`, and the synced Codex catalog advertises
`max` reasoning while keeping `xhigh` distinct. Leave `liveModels` on to merge live provider results
with those explicit additions, or set it to `false` to expose only `models`.

```json
{
  "providers": {
    "openrouter": {
      "adapter": "openai-chat",
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKey": "${OPENROUTER_API_KEY}",
      "liveModels": false,
      "models": ["deepseek/deepseek-v4-flash", "qwen/qwen3-coder-plus"]
    }
  }
}
```

## Sidecars

### `images` (`OcxImagesConfig`)

| Field        | Type     | Default                    | Meaning                                                                                                                                                                                                  |
| ------------ | -------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider?`  | `string` | automatic OpenAI selection | Explicit custom API-key `openai-responses` provider for `/v1/images/generations` and `/v1/images/edits`. Registry-managed ids are rejected; omit this field to use the built-in ChatGPT/OpenAI fallback. |
| `timeoutMs?` | `number` | `300000`                   | Whole-request upstream timeout for one standalone Images request.                                                                                                                                        |

Explicit provider selection fails closed when the provider is missing, disabled, incompatible, or
has no usable key. It never falls back to another paid upstream. The custom endpoint must implement
the OpenAI Images API paths and response shape expected by Codex.

### `webSearchSidecar` (`OcxWebSearchSidecarConfig`)

| Field                        | Type                      | Default                                | Meaning                                                                                                                                                                                                          |
| ---------------------------- | ------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled?`                   | `boolean`                 | on when the selected backend is usable | Master switch. Set `false` to disable web-search sidecars.                                                                                                                                                       |
| `backend?`                   | `"openai" \| "anthropic"` | auto                                   | Executor backend. Explicit config wins; when omitted, a usable stored Anthropic OAuth account selects `anthropic`, otherwise `openai`.                                                                           |
| `model?`                     | `string`                  | backend-dependent                      | Search model: `gpt-5.6-luna` for `openai`, `claude-sonnet-5` for `anthropic`. Explicit legacy `gpt-5.4-mini` values are migrated on start.                                                                       |
| `reasoning?`                 | `string`                  | `low`                                  | Reasoning effort for the sidecar (`minimal` is rejected with web search).                                                                                                                                        |
| `maxSearchesPerTurn?`        | `number`                  | `3`                                    | Total real searches per main-model turn (loop guard).                                                                                                                                                            |
| `routedModelStallTimeoutMs?` | `number`                  | `200000`                               | Config-file-only continuous raw response-byte inactivity deadline for each routed-model iteration. Must be an integer from `1` through `2147483647`; every non-empty response-body chunk resets it.              |
| `timeoutMs?`                 | `number`                  | `60000`                                | Separate deadline for one hosted web-search request. Lowered from 200000 so an unavailable/limit-exhausted search backend degrades to a no-result answer within ~1 min instead of hanging the whole turn (#398). |

The `openai` backend runs hosted search through an enabled ChatGPT `forward` provider, so it needs
both a ChatGPT login and that provider. On Claude-inbound routed replays, opencodex injects the main
ChatGPT auth into the internal sidecar request so this path remains reachable. The `anthropic`
backend uses the active stored credential from an enabled Anthropic OAuth provider and runs
Claude's `web_search_20250305` tool. If `backend: "anthropic"` is explicit but no active account is
usable (including `needsReauth`), the sidecar fails closed instead of falling back to OpenAI.

The web-search path has four clocks: the base bridge event-stall budget (`stallTimeoutSec`), the
DNS/TCP/TLS/final-header budget (`connectTimeoutMs`), routed-model raw-byte inactivity
(`routedModelStallTimeoutMs`), and one hosted search (`timeoutMs`). Its effective bridge watchdog is
`max(base stall, connect timeout, routed-model stall, sidecar timeout) + 30 seconds`. The routed
stall is an inactivity guard, not a total generation timeout.

### `visionSidecar` (`OcxVisionSidecarConfig`)

| Field                     | Type                      | Default                                | Meaning                                                                                                                               |
| ------------------------- | ------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled?`                | `boolean`                 | on when the selected backend is usable | Master switch. Set `false` to disable image descriptions.                                                                             |
| `backend?`                | `"openai" \| "anthropic"` | auto                                   | Executor backend. Uses the same explicit-first, Anthropic-credential-aware resolution as web search.                                  |
| `model?`                  | `string`                  | backend-dependent                      | Image-description model: `gpt-5.4-mini` for `openai`, `claude-sonnet-5` for `anthropic`.                                              |
| `maxDescriptionsPerTurn?` | `number`                  | `8`                                    | Maximum new description cache misses admitted in one main-model turn. `0` disables description calls; invalid values use the default. |
| `timeoutMs?`              | `number`                  | `45000`                                | Sidecar fetch timeout.                                                                                                                |

Vision activates only for images sent to a model matched by its provider's `noVisionModels` list.
The OpenAI backend has the same login + forward-provider requirements as web search; the Anthropic
backend uses stored OAuth and fails closed when explicitly selected without a usable credential.
Successful `data:` image descriptions are cached in a bounded process-level cache keyed by backend,
model, detail, image bytes, and normalized message context. Cache hits and same-turn duplicates do
not consume `maxDescriptionsPerTurn`. Remote `https:` images and failed/empty descriptions are not
cached.

Anthropic-OAuth search and image-description requests reuse opencodex's existing Claude Code OAuth
fingerprint. This is within the repository's existing OAuth precedent, but should be soak-tested
with the intended account and workload.

<!-- TODO(WP5 GUI): Add the sidecar settings-screen walkthrough after the GUI controls ship. -->

## Complete example

```json
{
  "port": 10100,
  "defaultProvider": "openai",
  "providers": {
    "openai": {
      "adapter": "openai-responses",
      "baseUrl": "https://chatgpt.com/backend-api/codex",
      "authMode": "forward"
    },
    "anthropic": {
      "adapter": "anthropic",
      "baseUrl": "https://api.anthropic.com",
      "authMode": "oauth",
      "defaultModel": "claude-sonnet-4-6"
    },
    "ollama-cloud": {
      "adapter": "openai-chat",
      "baseUrl": "https://ollama.com/v1",
      "apiKey": "${OLLAMA_API_KEY}",
      "defaultModel": "glm-5.2",
      "noVisionModels": ["glm-5.2", "gpt-oss", "qwen3-coder", "deepseek-v4-pro"]
    }
  },
  "subagentModels": ["anthropic/claude-opus-5", "ollama-cloud/glm-5.2"],
  "disabledModels": [],
  "websockets": false,
  "webSearchSidecar": {
    "maxSearchesPerTurn": 3,
    "routedModelStallTimeoutMs": 200000,
    "timeoutMs": 60000
  },
  "visionSidecar": { "enabled": true }
}
```

:::tip[Secrets]
Prefer `${ENV_VAR}` references for keys so `config.json` stays free of secrets. OAuth and forward
providers store no key at all.
:::

:::note[Atomic writes]
All config and catalog files (`config.toml`, `opencodex-catalog.json`) are written atomically via
`atomicWriteFile` (temp file + rename). This prevents half-written files when concurrent writers —
e.g. `ocx stop` and the proxy's own shutdown handler — both restore Codex at the same time.
:::
