---
title: Web Dashboard
description: The opencodex GUI for proxy health, providers, models, delegation guidance, auth pools, usage, and logs.
---

opencodex ships a local web dashboard (a Vite/React app under `gui/`) served from the proxy. It is the
shortest path to managing providers, Codex/ChatGPT accounts, catalog models, sidecars, sub-agent
settings, and request traffic.

## Opening it

```bash
ocx gui
```

This opens `http://localhost:<port>` in your browser, auto-starting the proxy first if needed. In
development you can run the GUI dev server separately against a running proxy:

```bash
ocx start
bun run dev:gui
```

## Stale dashboard tabs

If a tab was left open across a deployment and a page chunk is no longer available, the dashboard
checks the running proxy's public build identity. It automatically reloads once for each distinct
40-character checkout SHA that differs from the tab's build. The attempted SHA is kept for the tab's
session, so a reload that still serves the stale GUI does not loop; a later deployment with a new SHA
can trigger another recovery reload. If the proxy is unreachable or the chunk is missing from the
current build, the error screen stays available and its **Reload** button reloads the page.

## Sign-in

On the default loopback bind (`localhost` / `127.0.0.1`) the dashboard never asks for a token:
the proxy mints short-lived GUI sessions into the served page and renews them silently when
they expire or the proxy restarts. On a public host trusted for product OIDC, a valid ChefGroep
Auth login also authorizes the dashboard without an admin-token prompt. Other dashboards
bound to a non-loopback hostname require the admin token (`OPENCODEX_ADMIN_AUTH_TOKEN`, or the
auto-generated `~/.opencodex/admin-api-token` file). If you dismiss that token prompt, the
inline **Unlock** recovery remains available next to an expired-session sign-in prompt because a
valid admin token is an independent management credential.

ChefGroep Auth OIDC is the product consumer for the same dashboard
(`deploy/oidc/authentik-ocx-client.placeholder.json`, live `client_id`
`chefgroep-ocx-oidc`, local + `https://ocx.chefgroep.online` redirects). The
public issuer `https://auth.chefgroep.online/application/o/ocx/` is APPLY DONE
2026-09-18 (discovery/JWKS 200, authorize 302) and is not DNS HOLD. The proxy
verifies ChefGroep Auth ID tokens and starts `GET /oauth/login?return_to=` when
the authorization-code flow is configured. On a public OIDC host the dashboard
redirects unauthenticated HTML navigations to that login and never puts
tokens in the URL. Cloudflare Access may remain an outer edge gateway, but an
Access login does not authorize the dashboard by itself. See
[Cloudflare Access vs OIDC](/guides/access-vs-authentik/).

During a verified same-subject session refresh, the proxy keeps the already
verified session email when the rotated ID token omits `email` or supplies only
`preferred_username`. This fallback does not apply to initial login or direct
bearer-token verification; those paths still require an identity claim from the
token itself.

When your email appears in the header, select it to open the account menu.
With the button focused, press **Enter**, **Space**, **Arrow Down** or **Arrow Up**
to move focus to **Sign out**. **Escape** closes the menu and returns focus to
the button. Moving focus outside the menu and its button also closes it.

## Appearance and contrast

The settings sheet offers **System**, **Standard**, and **High** contrast. **System**
follows the operating system's increased-contrast preference; **Standard** keeps the
normal contrast tokens even when that preference is enabled; **High** explicitly uses
the high-contrast tokens. Neither automatic nor explicit high contrast overrides
Windows forced colors, because those colors are controlled by the operating system.

A valid `?contrast=system`, `?contrast=standard`, or `?contrast=high` URL parameter
previews that mode only for the current page load and does not overwrite the saved
preference. An invalid value is ignored and the saved preference is used. Choosing a
contrast in the settings sheet saves it for future visits when browser storage is
available; if storage rejects the write, the dashboard keeps the current setting
and reports that the preference could not be saved.

## What you can do

| Area                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Dashboard summary**    | Multi-agent mode, online state, version, uptime, provider count, 30-day token total, estimated cost, usage coverage, 429/502 ratios, active providers, and available native/routed models.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Sub-agent delegation** | Choose a native or routed model and optional reasoning effort shared by OpenCodex delegation guidance and the separate native-default opt-in. This is not a proxy-side per-spawn router; see below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Sidecars**             | Choose the web-search model and effort plus the vision-description model. Changes apply on the next request.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Maintenance**          | Resync the Codex model catalog, inspect project-local config bypass warnings, check the latest or preview release, and run an update with optional proxy restart.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Startup safety**       | Show whether injected Codex routing survives a restart, with separate service and launcher-shim health plus exact repair commands.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Windows tray**         | Install a per-user login tray for one-click proxy start, stop, restart, dashboard access, and status. The tray is a controller, not a proxy restart service.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Codex autostart**      | Allow an already-installed Codex launcher shim to run `ocx ensure`. This toggle does not install a shim or background service.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Providers**            | Add, edit, enable/disable, and remove providers; manage OAuth account pools and API-key pools where supported. Provider Settings can disable live model discovery for endpoints with missing, slow, or oversized `/models` catalogs. Claude, Cursor, and Google Antigravity OAuth surfaces each have an experimental account-pool card. Claude and Cursor show per-account usage bars (usage is per credential); a failed probe keeps the last-known bars and marks them unavailable until the next successful refresh. Cursor accepts a second account via browser login or a pasted user API key (JWT) on the same login surface. The pool turns on automatically when a second account is added; you can still turn it off. Cooldown rows have a clear-cooldown control. |
| **Add provider**         | Search registry-backed presets for account login, API-key services, local servers, or a custom endpoint.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Codex Auth**           | Add ChatGPT/Codex pool accounts, select the next-session account, refresh 5h / weekly / 30d quotas, enable or disable quota auto-switch, set its 1–100% threshold, and configure transient-failure failover.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Subagents**            | Feature up to five bare native or namespaced routed models in the `spawn_agent` override list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Models**               | Toggle native GPT and routed models, set provider allowlists and context caps, choose v1/base/v2, and configure the v2 thread limit. Configured providers stay visible as zero-model groups when discovery is off or returns no rows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Logs**                 | Auto-refresh recent requests with tokens, requested effort and (when available) effective outbound effort, resolved model, provider, status, request id, duration, and error details. The detail view includes the exact reasoning wire field when the adapter emits one. Filter by opaque conversation/session id (when the client sends one) to total tokens and estimated list-price cost for the currently loaded Logs ring.                                                                                                                                                                                                                                                                                                                                            |
| **Usage / Debug**        | Inspect token-usage coverage and trends, or enable opt-in provider transport and usage-extraction diagnostics.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Storage**              | Read-only CODEX_HOME disk breakdown (sessions, archives, DBs, attachments). Optional archived cleanup: preview the oldest N%, then quarantine to `CODEX_HOME/.trash` (default) or permanently delete behind an explicit checkbox. **Auto-cleanup policy** is opt-in and **default OFF** (`storageCleanupPolicy.enabled`); configure threshold/target/schedule/mode on the Storage page, or trigger **Run now**. Quarantined entries can be restored from the Storage page (JSONL + threads). Active sessions stay read-only. Cleanup and restore are refused while Codex holds the newest/active `state_*.sqlite` locked.                                                                                                                                                   |
| **Stop**                 | Gracefully stop the proxy and installed background service, restore native Codex, and exit (`POST /api/stop`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Storage diagnostics run in a background worker, so scanning a large session
archive does not block the proxy request thread. Concurrent refreshes share the
active scan. Scanning remains read-only and does not enable cleanup.

### Linking to a section

There is a single layout, so there is no layout switch to configure. The top-level **Verbruik**
(usage) view provides detailed usage analytics, while the Dashboard also shows estimated cost,
coverage, and 429/502 error-ratio insight cards. Dashboard sections are addressable instead:
`#dashboard` opens Overview, and `#dashboard/providers` and `#dashboard/models` open the other two.
Reload, bookmark, and Back all keep the section you were on. **Verkeer** (traffic logs) and
**Verbruik** use canonical hashes `#verkeer`, `#verkeer/debug`, and `#verbruik`. Legacy bookmarks
map explicitly: `#logs` → `#verkeer`, `#logs/debug` → `#verkeer/debug`, and the historical
`#usage` bookmark → `#verbruik`. An older `#providers/workspace` bookmark now lands on
`#leveranciers`.

Cost values in **Logs** and **Usage** are API list-price equivalents calculated from reported tokens.
They are not billing receipts or evidence of an actual charge; subscription usage or provider credits
may apply instead.

### Keyboard navigation

Use the first focusable link, **Skip to content**, to bypass the main navigation.
Focus moves to the current page's content without changing the active route or
adding a browser-history entry.

In the provider catalog and combo editor, press **Tab** to focus the selected tab,
then **Left/Right Arrow** to select an adjacent tab (wrapping at either end).
**Home/End** select the first/last tab. Selection moves focus and opens that panel;
**Tab** continues to the next control. Provider settings retain their existing
unsaved-change confirmation when switching tabs.

Provider confirmation dialogs keep keyboard focus inside, use **Escape** to cancel,
and return focus to the opening control (or a nearby surviving action if that
control was removed). Add provider follows the same focus rules; an open OAuth
warning or nested control handles its own keyboard interaction first.

### Loading and recovery

Usage, traffic, and Debug distinguish pending requests and failures from a
successful empty result. Unknown totals are not presented as zero. A failed
refresh keeps the last successful readings for the same API and query visible
alongside an error; **Retry** reloads the affected resource. Changing the API,
usage range, or usage surface does not reuse another query's readings.

Dashboard usage and recent traffic load independently, so one failing source does
not hide the other. Traffic summary, response-cache statistics, and logs also have
separate loading and error states. Debug keeps settings, inbound requests, and log
streams independent, and waits for a slow log request before polling again.

Catalog load failures offer **Retry** without clearing an already loaded catalog
or its selected model. Combo model-ID copying reports clipboard failure as well
as success; changing the combo does not inherit an earlier copy result.

### Sub-navigation and motion

Each workspace shows its sections as a segmented rail under the main navigation;
the active segment is marked with a sliding pill and `aria-current="page"`. Pointer
selection animates the pill briefly, keyboard selection moves it instantly, and
page content fades in once per route change. When your system has
**Reduce motion** enabled, the dashboard renders every state immediately with no
movement or delay.

## Model visibility

### Catalog workspace

Since 1.4.0, Models uses a searchable catalog and persistent model inspector in
place of the provider side rail and model hover cards. Older installed versions
may still have the earlier layout.

- Search matches model IDs, display names and provider names. The provider filter
  narrows the same catalog. Search also finds models in collapsed groups.
- Select a model row to inspect its metadata without changing configuration. The
  separate visibility switch and **In model picker** control use the same final
  visibility rules below. Catalog metadata does not prove live account access or
  which model was actually served; missing metadata is shown as **Not reported**.
- On narrow screens, details replace the list. **Back to models** restores the
  list and focus. Custom-model edit and delete actions are in the inspector.
- **Copy ID** copies the routed provider-qualified ID, or the bare ID for a native
  model. Clipboard failures are reported rather than shown as successful copies.
  Wide catalogs include a modalities column; details retain this data on mobile.
- Open **Provider settings** in a group for refresh, custom-model creation, bulk
  visibility and its context-cap toggle. Bulk actions affect that entire provider,
  not just search results. Empty providers cannot send an empty bulk operation.
- Global caps, shadow-call settings, v1/base/v2 controls and combo summaries remain
  under **Model settings & advanced controls**. Existing route bookmarks still work.
- New users see expanded provider groups. Saved collapse preferences are retained.
- The catalog uses shared library controls, including a provider dropdown,
  a search field with a clear action, and collapsible provider/global settings.
  Refresh and save controls show a spinner only while their real request is pending;
  reduced-motion mode keeps the loading text without rotation.

The **Models** switches show final Codex visibility: a routed model is on only when its provider allowlist includes it (or no allowlist is set) and it is not disabled. Turning a model on reconciles both filters atomically; **All on** clears the provider allowlist so newly discovered models are also on.

## Delegation picker vs spawn routing

The Dashboard's **Sub-agent delegation** picker stores `injectionModel` and, optionally,
`injectionEffort`. **OpenCodex multi-agent guidance** independently controls the delegation
instructions that use those values. On eligible v2 turns, that guidance tells the parent
agent which exact model and reasoning effort to pass to `spawn_agent`; clearing the model also clears
the stored effort.

The default-off **Use as native Codex subagent defaults** switch applies the same selection to Codex's
native `[agents]` defaults on the next sync/restart when OpenCodex manages the active Codex routing.
External user-managed provider configs remain untouched. Those defaults affect newly created Codex tasks
and do not themselves cause delegation. Existing user-owned `[agents]` defaults are preserved rather
than overwritten, so they may continue to override the requested defaults.

:::caution
Neither control is a proxy-side cross-model spawn router. OpenCodex guidance asks Codex to pass
overrides to `spawn_agent`; native `[agents]` defaults apply only when Codex creates a new task after
they have been synchronized. See
[Sub-agent Surface](/guides/sub-agent-surface/) for the canonical v1/base/v2 behavior.
:::

The spawn override guarantee applies to the **built-in** v2 guidance text. A custom
`injectionPrompt` replaces that text entirely and must include `{{model}}` and `{{effort}}`
placeholders (and optionally `{{roster}}`) or those values will not appear in the injected
guidance.

The picker offers enabled native and routed models plus the global Codex effort ladder. The API
validates the selected effort globally; Codex still validates a spawn effort against the target
catalog entry.

## Codex Auth and account pools

The **Codex Auth** page manages the native ChatGPT/Codex route:

- Manually choosing an account changes the next new Codex session; an already-bound thread keeps its
  current account for that manual switch.
- Thread affinity prevents per-request flapping. With quota auto-switch enabled, a long-running
  thread is periodically re-evaluated and may rebind after its relevant usage reaches the threshold
  and a strictly lower-usage eligible account exists.
- New sessions can choose the lowest-usage eligible account. Paid plans score the hottest known 5h,
  weekly, or 30d window; Go/Free plans use the 30d window only.
- When WHAM supplies `limit_window_seconds`, Codex Auth classifies a primary window of at least 28
  days as 30d instead of assuming every primary window is weekly. Responses without a duration keep
  the legacy weekly interpretation.
- **Refresh quotas** re-reads account usage immediately so routing and the account cards use the same
  values.
- Pool request logs use opaque labels such as `p3fa91c`, never account emails.

## How the dashboard talks to the proxy

The GUI is a thin client over the proxy's JSON management API. Useful endpoints include:

| Endpoint                                                                                                          | Purpose                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET` / `PUT /api/settings`                                                                                       | Read settings or toggle Codex autostart.                                                                                                                                                                                                                                                                                              |
| `GET /api/startup-health`                                                                                         | Read secret-free routing, service, shim, and restart-safety diagnostics.                                                                                                                                                                                                                                                              |
| `POST /api/startup-action`                                                                                        | Install the background service or Codex launcher shim through fixed, allowlisted actions.                                                                                                                                                                                                                                             |
| `GET` / `POST /api/windows-tray`                                                                                  | Read or change the Windows tray installation and visible-process state. POST accepts `install`, `start`, `stop`, or `uninstall`.                                                                                                                                                                                                      |
| `POST /api/sync`                                                                                                  | Rebuild the shared model catalog and stale the Codex model cache.                                                                                                                                                                                                                                                                     |
| `POST /api/providers/models/refresh?name=...`                                                                     | Force-fetch one provider's live `/models` list (ignores cache and failure cooldown) and resync the Codex catalog. Dashboard **Fetch models** uses this.                                                                                                                                                                               |
| `GET /api/update/check` · `POST /api/update/run` · `GET /api/update/status`                                       | Check, run, and monitor self-update jobs. Worker PIDs are persisted so a crashed job recovers automatically; legacy no-PID jobs recover after ten minutes.                                                                                                                                                                            |
| `GET` / `PUT /api/sidecar-settings`                                                                               | Read or set search/vision sidecar model settings.                                                                                                                                                                                                                                                                                     |
| `GET` / `PUT /api/injection-model`                                                                                | Read or set the shared sub-agent model/effort selection and the independent guidance/native-default switches.                                                                                                                                                                                                                         |
| `GET` / `PUT /api/v2`                                                                                             | Read or set the surface mode, Codex feature flag, and v2 thread limit.                                                                                                                                                                                                                                                                |
| `GET /api/providers` · `POST /api/providers` · `PATCH /api/providers?name=...` · `DELETE /api/providers?name=...` | List, add/replace, partially edit, or remove providers. PATCH accepts `noReasoningModels` as an array of non-empty model strings; `[]` clears the opt-out, while omitted fields and stored credentials are preserved. API keys must use the dedicated key endpoints. Never POST a masked GET response back as provider configuration. |
| `GET /api/models` · `PUT /api/disabled-models`                                                                    | List native/routed model rows and update the shared disabled-model set.                                                                                                                                                                                                                                                               |
| `GET /api/selected-models` · `PUT /api/model-visibility`                                                          | Read provider allowlists and atomically change the final visibility of one model or provider group.                                                                                                                                                                                                                                   |
| `GET /api/key-providers` · `GET /api/oauth/providers`                                                             | Read the API-key and OAuth provider catalogs.                                                                                                                                                                                                                                                                                         |
| `POST /api/oauth/login` · `GET /api/oauth/status`                                                                 | Start a provider OAuth flow and poll for completion. Starts can carry a client-generated `flowId`; manual-code and cancel requests use the same id so a stale request cannot affect a replacement login.                                                                                                                              |
| `GET /api/codex-auth/accounts?refresh=1`                                                                          | List main and pool accounts, force quota refresh, and report main-account `hasCredential` / terminal `needsReauth` state.                                                                                                                                                                                                             |
| `PUT /api/codex-auth/active` · `PUT /api/codex-auth/auto-switch` · `PUT /api/codex-auth/failover`                 | Select the account for the next request and configure pool routing.                                                                                                                                                                                                                                                                   |
| `POST /api/codex-auth/login` · `GET /api/codex-auth/login-status`                                                 | Add a pool account through browser login.                                                                                                                                                                                                                                                                                             |
| `GET /api/logs?tail=50&provider=...&status=5xx`                                                                   | Read recent request metadata with optional tail, provider, and exact/class status filters.                                                                                                                                                                                                                                            |
| `GET` / `PUT /api/subagent-models`                                                                                | Read or set the five featured `spawn_agent` override models.                                                                                                                                                                                                                                                                          |
| `POST /api/stop`                                                                                                  | Stop the proxy/service, restore native Codex, and exit.                                                                                                                                                                                                                                                                               |

:::tip
Adding **Ollama Cloud** or another catalog provider from the dashboard copies its text-versus-vision
classification into the saved provider config, so the [vision sidecar](/guides/sidecars/)
is gated correctly without manual classification.
:::

## Provider readiness and component health

The Dashboard keeps persisted usage totals and recent traffic while adding provider capacity
and attention panels. OAuth mode alone is not proof of readiness: a successfully fetched empty
account list needs setup; unavailable account discovery is unknown. Cooldowns and rate limits
remain distinct from reauthentication. An inactive account warning does not override a healthy
active account, and expired accounts remain unavailable for selection.

The Health page adds a component table alongside the existing startup diagnosis and recovery
actions. It reports the proxy, management API, routing, restart protection, shim and Windows tray
with a cause or check description. Persistence stays unknown when the API does not report it;
publication does not imply a production deployment.
