---
title: Codex Integration
description: How opencodex injects itself into Codex, syncs the model catalog, drives the subagent picker, and restores cleanly.
---

opencodex makes Codex route through the proxy by editing two things Codex reads: its config
(`$CODEX_HOME/config.toml`, default `~/.codex/config.toml`) and its model catalog. Every edit is
idempotent and reversible.

The proxy exposes one bare `openai` Codex-login route with Pool(default) and Direct account modes,
plus `openai-apikey/<model>` for the configured API key. Pool includes main plus added accounts;
Direct uses only the caller/main bearer. The routes do not fall back to one another. Shipped v1
configs migrate to marker 2 and preserve `config.json.pre-openai-tiers-v2.bak` for manual restore.

## Config injection

`ocx init`, `ocx start`, and `ocx sync` call the injector. On the default loopback bind, it keeps
Codex's built-in `openai` provider id and points that provider at opencodex:

```toml
# root keys, before the first table
model_catalog_json = "/absolute/path/to/opencodex-catalog.json"
# Auto-injected by opencodex
openai_base_url = "http://127.0.0.1:10100/v1"

[features]
fast_mode = true
```

The proxy listens on port `10100` by default and serves `POST /v1/responses`,
`POST /v1/responses/compact`, `POST /v1/images/generations`, `POST /v1/images/edits`,
`GET /v1/models`, `GET /healthz`, and the `/api/*` management surface.

### Native Codex and OpenCodex together

The loopback setup is intentionally **native-first**. You stay signed in to Codex with your normal
ChatGPT/Codex account, threads keep the native `openai` provider id, and native OpenAI models remain
bare ids such as `gpt-6.1-sol`. OpenCodex adds routing and extra providers around that native path;
it does not require a second Codex identity.

While OpenCodex owns that routing, `$CODEX_HOME/opencodex-catalog.json` is the active merged catalog.
`ocx start`, `ocx ensure`, and `ocx sync` enforce that pointer. If `config.toml` previously
pointed at another custom merge file, that value is journaled for restore but is not kept as the
active catalog while OCX is running. This prevents a stale custom catalog from downgrading a newly
rolled-out native model to Codex's generic fallback metadata.

Native rows are discovered from ChatGPT's Codex model endpoint with the installed Codex client
version and the effective Codex account. Their upstream capability fields are authoritative,
including context window, reasoning levels, search/deferred-tool support, Responses-lite behavior,
modalities, and visibility. If the OCX merged catalog cannot be built, OpenCodex prefers Codex's
native catalog rather than leaving an unrelated custom root `model_catalog_json` active.

Do not manually create a second `native-plus-ocx.json` style catalog to combine the two. The
canonical OCX catalog is already the native-plus-routed merge.

### Built-in image generation (`image_gen`)

Codex's built-in `image_gen` tool does not go through `/v1/responses` — the codex-rs extension
POSTs `{base_url}/images/generations` (or `/images/edits` when reference images are attached)
directly, with the same ChatGPT bearer auth it uses for chat. Because the injected `base_url`
points at opencodex, the proxy relays those calls to the OpenAI upstream.

This is separate from the [Image Bridge](/guides/image-bridge/), which only activates when a
**Responses** turn lists the hosted `image_generation` tool while a non-OpenAI model is selected.
Standalone `/images/generations` calls never enter that bridge.

- **One mode-aware forward candidate:** Pool selects an eligible main/added account; Direct uses the
  caller OAuth bearer. The configured mode applies consistently to the image request.
- **OpenAI API-key provider:** it is used only when no forward candidate owns an authentication
  failure. A broken/expired Pool credential is never hidden behind separately billed API usage.
- **Explicit custom provider:** set `images.provider` to the id of a custom API-key
  `openai-responses` provider whose endpoint implements the OpenAI Images API. Explicit selection
  fails closed and never falls back to a different paid upstream. Registry-managed provider ids
  are not accepted here; omit `images.provider` to use the built-in OpenAI tiers.
- **Google Antigravity (CCA) fallback:** when neither an OpenAI forward candidate nor a keyed
  provider is configured, `/v1/images/generations` (not `/images/edits`) falls back to the
  Antigravity **Cloud Code Assist** endpoint using the `gemini-3.1-flash-image` model. The fallback
  also fires after OpenAI auth resolution fails (e.g. an expired or missing ChatGPT credential),
  not only when no OpenAI candidate is configured. This
  requires `ocx login google-antigravity`; the OAuth token is sent only to the pinned CCA registry
  host, never to a config-level `baseUrl` override. The response is returned in the same
  `{created, data:[{b64_json}]}` shape Codex expects.
- **Neither:** the proxy returns a clear error instead of a generic 404. Routed providers
  (Cursor, Gemini, Kiro, …) cannot serve the `image_generation` tool relay; if you don't want the
  tool offered at all, disable it in Codex with `codex features disable image_generation`
  (`[features] image_generation = false` in `config.toml`).

The tool declaration still travels with the model's Responses request. For API-key Responses
providers, opencodex lowers Codex's private `image_gen` namespace to an upstream-safe
`image_gen__<inner-name>` alias (for example `image_gen__imagegen`). When that usable alias replaces
the client declaration, opencodex removes a duplicate hosted `image_generation` declaration. It maps
the function call to the explicit `image_gen` namespace before Codex sees it, and encodes the native
call again when later history is replayed upstream. This keeps client-side image generation callable
on public-compatible upstreams that reserve the namespace or reject dotted function names. ChatGPT
forward mode remains untouched and keeps its native Responses Lite shape.

For an OpenAI-compatible custom gateway, configure a dedicated provider and select it only for
standalone Images requests:

```json
{
  "providers": {
    "custom-images": {
      "adapter": "openai-responses",
      "baseUrl": "https://gateway.example.com/v1",
      "authMode": "key",
      "apiKey": "${IMAGE_GATEWAY_API_KEY}"
    }
  },
  "images": {
    "provider": "custom-images",
    "timeoutMs": 300000
  }
}
```

The custom endpoint must accept `POST /v1/images/generations` and `/v1/images/edits` and return the
OpenAI Images response shape expected by Codex. The provider's configured key replaces any caller
bearer before the upstream request.

> **Note:** This refers only to the Codex `image_generation` tool (`/images/generations` relay).
> Gemini models that are image-capable produce inline images natively through the `google` adapter
> (via `responseModalities: ["TEXT", "IMAGE"]`), independent of this relay — see
> [Adapters](/reference/adapters/#google).

For a non-loopback `hostname`, Codex must send the generated API auth header. The injector therefore
uses a dedicated provider instead:

```toml
# root keys
model_provider = "opencodex"
model_catalog_json = "/absolute/path/to/opencodex-catalog.json"

# appended at the end of the file
# Auto-injected by opencodex
[model_providers.opencodex]
name = "OpenCodex Proxy"
base_url = "http://your-host:10100/v1"
wire_api = "responses"
requires_openai_auth = true
env_http_headers = { "x-opencodex-api-key" = "OPENCODEX_API_AUTH_TOKEN" }
# supports_websockets = true   # only when config.websockets is true
```

When the proxy hostname is trusted for an outer Cloudflare Access edge, the injector also adds
`CF-Access-Client-Id = "CF_ACCESS_CLIENT_ID"` and
`CF-Access-Client-Secret = "CF_ACCESS_CLIENT_SECRET"` to `env_http_headers`.
The hostname must be present in the comma-separated `CF_ACCESS_ALLOWED_HOSTS` environment
variable (or `CF_ACCESS_HOST`; no default is assumed — the set is empty when unset). Set these variables
before running injection, and provide the corresponding service-token credentials to Codex.
These service headers only let Codex traverse the edge; they do not authorize the browser dashboard
or management API. Untrusted hosts receive only the OpenCodex API-key header.

When OpenCodex owns routing, both modes write `$CODEX_HOME/opencodex.config.toml` as a
reference/fallback config. On loopback it contains the root keys you can merge manually if automatic
injection was removed; on non-loopback it contains the dedicated provider form. External-provider
mode leaves this profile untouched.

:::caution
Root keys such as `openai_base_url`, `model_provider`, and `model_catalog_json` **must** sit before the
first `[table]` header. The injector guarantees that placement and removes its own stale/duplicate
copies. A user-owned root `openai_base_url` is an ownership boundary: OpenCodex leaves both routing
and the root catalog pointer untouched rather than managing only half of the configuration.
:::

## Shared model catalog

Codex CLI, TUI, App, and SDK all read the same Codex home. opencodex resolves that directory from
`CODEX_HOME`, falling back to `~/.codex`, and manages:

```text
$CODEX_HOME/config.toml
$CODEX_HOME/opencodex.config.toml
$CODEX_HOME/opencodex-catalog.json
$CODEX_HOME/models_cache.json
```

On WSL, if `CODEX_HOME` is unset and the Linux `~/.codex/config.toml` is absent, opencodex also
checks for a single Windows Codex Desktop home at `/mnt/c/Users/*/.codex/config.toml`. When exactly
one candidate exists, it uses that directory so WSL app-server mode and Windows Codex Desktop share
the same config and auth files. Set `CODEX_HOME` explicitly to override this detection.

On Windows, an Orca shell can set both `CODEX_HOME` and `ORCA_CODEX_HOME` to Orca's bundled runtime
home while the ChatGPT/Codex app still reads `%USERPROFILE%\\.codex`. `ocx status` and `ocx doctor`
warn about this exact mismatch and print redacted target paths. If a background service was installed
from that Orca shell, uninstall it from the original shell first, then set `CODEX_HOME` to the app
home, unset `ORCA_CODEX_HOME`, rerun sync/restore, and install the service again.

In dedicated-provider mode, `requires_openai_auth = true` keeps Codex App/TUI account-gated surfaces
aligned with native Codex. opencodex also serves `/v1/responses` over WebSocket. The dedicated
provider advertises `supports_websockets = true` only when `"websockets": true`; on loopback Codex's
built-in provider may try WebSocket first, and a disabled proxy returns `426` so Codex falls back to
HTTP/SSE.

## Thread identity and history

The default loopback form keeps new threads tagged with Codex's native `openai` provider, so normal
resume history needs no remapping. On first sync it also migrates threads tagged by older opencodex
builds back to `openai`. Non-loopback dedicated-provider mode still mirrors history under the
`opencodex` provider while active and restores the backed-up metadata on exit. Set
`syncResumeHistory: false` to leave history untouched.

## Model catalog sync

Codex shows models from an on-disk catalog (`$CODEX_HOME/opencodex-catalog.json` by default). On
start and on `ocx sync`, opencodex:

1. **Backs up** the pristine catalog once to `~/.opencodex/catalog-backup.json` (so featuring is
   reversible).
2. **Discovers native OpenAI rows live** from the Codex model endpoint using the installed client
   version and the effective ChatGPT/Codex account. New native slugs are accepted without waiting
   for an OpenCodex release, and their upstream metadata is preserved.
3. **Fetches** eligible routed providers' live model catalogs (cached ~5 min; falls back to the last
   good list, then configured `models[]`). Forward auth has no generic provider model endpoint, and
   Cursor uses its `GetUsableModels` RPC rather than `/models`.
4. **Merges** routed models in as namespaced entries (`provider/model`), cloned from a native Codex
   catalog template so Codex's strict parser accepts them without mutating authoritative native rows.
5. **Filters** `config.disabledModels` and each provider's non-empty `selectedModels` allowlist.
6. **Re-ranks** so featured models sort first (see below), then writes the merged catalog back.

Routed catalog entries also get their GPT-5 identity rewritten to the real upstream model name.
Reasoning controls come from provider/model metadata across Codex's `low | medium | high | xhigh |
max | ultra` ladder; unsupported values are mapped or clamped before the upstream request.

### Custom model display names

A custom model can carry a human-readable **display name** that overrides the label Codex shows in
its model picker, without changing anything about how the model is routed. The display name maps to
the catalog entry's `display_name` field only — the routing slug (`<provider>/<model>`), alias
collision order, provider, and native OpenAI marketing names are all left untouched.

Add a display name from the CLI (the proxy syncs the catalog right away when live):

```bash
ocx models add deepseek deepseek-v4 --display-name "DeepSeek V4" --context-window 128000
```

You can also set or edit it through the management API (`POST /api/custom-models`,
`PUT /api/custom-models/<id>` with a `displayName` string) and the web dashboard. A `/` is rejected
because it would collide with the routed-slug separator.

The display name is **display-only and stable across regeneration**. Every `ocx sync` and catalog
refresh re-derives routed entries from `config.json` (including `customModels`), so the configured
name is reapplied instead of drifting back to the routed slug. A managed service restart also attempts
this sync shortly after the proxy binds. If that best-effort boot sync fails, for example during an
offline login, the previously persisted catalog is retained and the next successful `ocx sync`
reapplies the configured name. Genuine upstream native names (e.g. `gpt-5.6-sol` →
"GPT-5.6-Sol") come from the pinned upstream snapshot and are never overridden by a custom display
name.

### External provider managers

If `config.toml` already selects a provider other than `openai` or `opencodex`, OpenCodex preserves
its provider identity, skips native routing/profile injection and does not migrate Codex history.
A foreign, non-OCX provider is left alone. For a health-verified loopback OCX provider, client-only
sync can update the managed `model_catalog_json` pointer, catalog and cache without taking ownership
of user-defined provider transport or changing session identities. Tools that manage a custom
provider often tag existing sessions with that provider id; replacing the active id can make those
intact sessions disappear from Codex's history view. The same protection applies to legacy profiles.

Keep one tool as the owner of Codex provider configuration. To use OpenCodex behind an existing
provider manager, point that provider at `http://127.0.0.1:10100/v1` with Responses passthrough
(`wire_api = "responses"` in Codex TOML), not Chat Completions translation. When proxy API auth is
enabled, also pass `x-opencodex-api-key` from `OPENCODEX_API_AUTH_TOKEN`, matching the non-loopback
provider form above. To let OpenCodex inject routing directly, first switch Codex back to its
built-in `openai` provider and remove any user-owned root `openai_base_url`, then rerun `ocx start`.

When the external provider is a loopback OCX endpoint, client-only sync mirrors the central catalog
into that isolated Codex home. Native OpenAI models keep their bare model ids and native display
names and are pinned ahead of the routed OCX block in the picker. Featured/subagent ordering is
preserved within the routed OCX block, so adding or featuring provider models cannot move native GPT
rows below them.

### Catalog troubleshooting

If a model is missing from Codex, or the catalog order/visibility looks wrong, check in order:

1. **Active catalog ownership** — while OCX owns routing, the root `model_catalog_json` should point
   to `$CODEX_HOME/opencodex-catalog.json`. A parallel `native-plus-ocx.json` or other merged file
   is drift. Run `ocx sync` (or `ocx ensure`) to repair the managed pointer; `ocx stop` restores
   the pre-OCX user value from the journal.
2. **`selectedModels`** on the provider — a non-empty allowlist exposes only those ids to Codex;
   empty or omitted exposes all discovered models. An id not in the allowlist never reaches the
   catalog.
3. **`disabledModels`** (top level) — hides models from both the catalog and `/v1/models`, and flips
   bare native GPT slugs to `visibility: "hide"`.
4. **`liveModels: false` with empty `models`** — when live discovery is off and `models` is empty or
   omitted, opencodex exposes no routed models for that provider.
5. **Cursor `GetUsableModels`** — the Cursor adapter discovers models through its protobuf
   `GetUsableModels` RPC, not `/models`, so a Cursor-side change can alter which ids are visible
   independently of other providers.
6. **Cache and `ocx sync`** — live catalogs are cached for about five minutes (`modelCacheTtlMs`,
   default `300000`). Run `ocx sync` to fetch current model state. A verified external OCX
   provider updates catalog/cache only if the model data changed or the cache drifted.
7. **Running Codex `app-server`** — rewriting the on-disk catalog is not enough while a long-lived
   Codex `app-server` (Desktop / CLI background host) keeps the previous list in memory. `ocx sync`
   warns only if a catalog/cache write occurred; `ocx sync-cache` warns when it rewrites the cache. Restart them with
   `ocx sync --restart-codex` (or stop the matching `app-server` processes yourself), then let Codex
   recreate them so the new list appears.
8. **`hideUnavailableModels`** — when enabled, a provider that is dead (all accounts need reauth, or
   discovery fails N times) drops from `/v1/models` and the new-session picker while the admin Models
   tab still shows last-good rows with a reason. Codex and Cursor cache their pickers; start a **new
   session** (or restart the client / run `ocx sync --restart-codex`) before expecting the filtered
   list. Existing sessions keep routing to last-good models.

:::caution[Other local writers]
Catalog writes (`opencodex-catalog.json`, `config.toml`) are atomic **inside** opencodex. Another
local process can still rewrite them afterwards. While OCX owns routing, changing the root
`model_catalog_json` to a competing merged catalog is configuration drift; the next `ocx start`,
`ocx ensure`, or `ocx sync` repairs the managed pointer. Codex also keeps
`models_cache.json` and can retain a stale in-memory catalog in a long-lived app-server, so restart
that client after a catalog repair when needed.
:::

## Proxy connection errors

If Codex retries and then fails with an error like
`stream disconnected before completion: error sending request for url (http://127.0.0.1:10100/v1/responses)`
— or Claude Code reports a similar connection failure — the opencodex proxy is not
running: nothing is listening on the configured port, so the client renders that raw
connection error itself. Restart the proxy:

```bash
ocx start              # foreground
ocx service install    # persistent: auto-starts on login and respawns on crash
```

`ocx status` shows whether the proxy is running and prints the same restart hint when
it is not; `ocx doctor` reports restart safety (service/shim coverage).

## The subagent picker

Codex's `spawn_agent` advertises the first **5 picker-visible catalog models** after sorting by
priority. `subagentModels` accepts up to five ids, either bare native GPT slugs or namespaced
`provider/model` routes, and gives them priorities 0–4 so they sort first:

```json
{
  "subagentModels": [
    "gpt-5.5",
    "gpt-5.6-sol",
    "anthropic/claude-opus-5",
    "xai/grok-4.5",
    "cursor/gpt-5.6-terra"
  ]
}
```

Priority ranking: featured (0–4) < other routed (5) < native (9). You can also manage this from the
[web dashboard](/guides/web-dashboard/).

## Codex account warmup

When a ChatGPT account is added to the Codex account pool, opencodex verifies it before persistence
with a small streaming request to the Codex Responses backend. The request uses a real Responses
item array (`input: [{ type: "message", ... }]`), waits for `response.completed`, and defaults to
`gpt-5.4-mini`. If that model returns HTTP 400, it retries with `gpt-5.5`; structured upstream error
details are surfaced without exposing raw response bodies. Background revalidation is separate and
off by default; it runs only when Token Guardian is enabled, the `chatgpt` refresh policy is
`proactive`, and `tokenGuardian.codexWarmupEnabled` is true.

## Pool runtime restrictions across restarts

Hard quota cooldowns and reauthentication quarantines survive proxy restarts through the
secret-free `account-runtime-health.json` ledger. Reset-derived cooldowns keep their confirmed
native quota scope, so an independent Spark cooldown does not become a shared-account restriction
after restart. For the stable Desktop `__main__` alias, entries are bound to a SHA-256 fingerprint
of the physical ChatGPT account id; the raw account id is not written to the ledger. Replacing the
Desktop login therefore does not inherit the previous account's restrictions, while returning to
the same account restores only that account's entries. Legacy unbound `__main__` entries are
ignored. Expired cooldown entries are ignored; manual cooldown clearing and successful
reauthentication remove the active identity's persisted entries. Thread affinity, probe leases,
and transient failure counters remain process-local.

## Restoring native Codex

opencodex never traps you. **`ocx stop` is the single command that fully reverts to native Codex** — it
stops the proxy, stops the background service if one is installed, and strips every injected line and
routed catalog entry so plain `codex` works exactly as if opencodex was never there:

```bash
ocx stop       # stop the proxy + service, restore native Codex
ocx restore    # restore without stopping  (alias: ocx eject)
ocx restore back # point plain Codex at the running proxy again
```

When opencodex runs as a managed [background service](/reference/cli/#ocx-service), it sets
`OCX_SERVICE=1` so a service-driven restart does **not** thrash the Codex config — only an explicit
`ocx stop` / `ocx service stop` restores native Codex.
