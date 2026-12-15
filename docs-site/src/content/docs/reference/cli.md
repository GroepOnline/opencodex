---
title: CLI Reference
description: Every ocx command and flag.
---

The opencodex CLI is `ocx`. Run `ocx help` (or `--help` / `-h`) for top-level usage.
Run `ocx help <command>` for commands registered in the help table. Help and version commands are
read-only and do not start, stop, install, uninstall, or rewrite Codex/opencodex state.

## Setup & lifecycle

### `ocx setup` · `ocx init`

Interactive setup wizard (`init` is the compatibility alias). Prompts for a provider (preset or custom), API key (literal or `${ENV}`),
default model, and proxy port; saves `~/.opencodex/config.json`; optionally injects the proxy into
`$CODEX_HOME/config.toml` (default `~/.codex/config.toml`); and optionally installs the Codex
autostart shim.

### `ocx start [--port <port>] [--proxy-only]`

Start the proxy server (preferred port `10100`). Without `--port`, if that port is occupied,
opencodex selects and records another available port. An explicit `--port` stays pinned and
fails if it remains busy; it never silently switches ports. Temporary availability probes close
incoming discovery connections immediately so a scanner cannot keep startup waiting.
`OPENCODEX_BIND_HOST` overrides the saved hostname for both availability probes and the
listener. Containers can use `0.0.0.0` without rewriting a host-specific saved configuration.
It writes PID/runtime-port state and refuses to start a second live
instance. Codex is optional: ordinary startup skips its integration when no Codex config exists.
`--proxy-only` starts the API and dashboard without client config, shell-hook, launcher or Codex
journal/history changes. The default keeps existing client integrations; its shutdown restores
native Codex when applicable, unless launched as a managed service (`OCX_SERVICE=1`). Neither
startup mode requires stopping a running Codex or Claude client.

With [`gatewayMode`](./configuration.md#host-role-gatewaymode) set to `"external"` (or
`OCX_GATEWAY_MODE=external`), `ocx start` never binds: it probes the gateway published on
`<host>:<port>/healthz`, exits 0 when an opencodex gateway answers, and exits 1 naming both repairs
when none does. Under `OCX_SERVICE=1` it stays resident as a supervisor and logs state transitions
only, so `Restart=always` cannot turn a healthy upstream into a restart loop. `ocx ensure` and the
tray's start action verify that upstream instead of starting a proxy.

```bash
ocx start
ocx start --port 8080
```

### `ocx stop`

Stop the running proxy (by PID) and remove its runtime state. Client-integrated mode restores
managed native Codex/Grok configuration; proxy-only mode leaves client files unchanged. If a managed
background service is installed, `ocx stop` also stops it first (so it won't respawn the proxy).
The same action is available from the web dashboard's **Stop** button (`POST /api/stop`).

If a live endpoint answers but no locally verified PID proves that this installation owns it,
`ocx stop` fails closed with a non-zero exit code. It leaves the endpoint, runtime records, and
injected client configuration intact and skips shared teardown (native Codex restore, Grok
configuration, and system-environment cleanup), because that endpoint may still be serving those
clients. Recover by identifying the owning opencodex installation, host, container, or forwarded
gateway and stopping it there; then rerun `ocx stop` or `ocx restart`. Do not strip client
configuration while the unverified endpoint is still live.

### `ocx restore` &nbsp;·&nbsp; `ocx eject`

Restore native Codex **without** stopping the proxy — strips the injected config lines and routed
catalog entries so plain `codex` works natively again. `eject` is an alias of `restore`.

Pass `back` to either spelling to re-point plain `codex` at an already-running proxy without changing
the proxy lifecycle:

```bash
ocx restore back
ocx eject back
```

### `ocx recover-history --legacy-openai`

Explicit recovery for older development builds that remapped Codex App history before reversible
backup support existed. Close Codex first if its history database is locked.

### `ocx restart`

Stop the proxy/service and restart it in the background. In external gateway mode, only verify
the upstream without stopping local services or changing client routing. A live proxy-only instance keeps
`--proxy-only` and its recorded port, without restoring or synchronizing client files.
Client-integrated mode follows `stop` with `ensure` and its existing Codex integration.

If the initial stop fails closed because endpoint ownership cannot be locally verified, restart
aborts with a non-zero exit code and does not mistake that surviving endpoint for a replacement.
When a local replacement is expected, restart also requires the healthy replacement to have a
different locally verified PID than the pre-stop proxy; a pidless, config-only, or forwarded endpoint
cannot satisfy that check. Configurations that intentionally have no local replacement (for example,
external gateway mode or disabled autostart) keep their explicit no-local-restart semantics.

### `ocx ensure`

Idempotently ensure a background proxy is running, then sync its live model catalog. If
`codexAutoStart` is `false`, it prints that autostart is disabled and does nothing.

### `ocx status [--json]`

Print a read-only diagnostic summary: proxy PID, `/healthz` reachability, dashboard URL,
config path, default provider, Codex autostart setting, service state, shim state, and the redacted
effective Codex home. Only the explicit, high-confidence Windows Orca runtime-home signature adds an
actionable App-home mismatch warning; it never changes `CODEX_HOME` automatically.

Human output also includes an **OAuth health** block after the OAuth logins summary: `OAuth health:
ok` when every known account is healthy, or `OAuth health: warning` with one redacted line per
non-healthy account (provider, masked account id, status such as reauthentication required / rate or
quota limited / refresh conflict) plus an optional `Action:` hint. Account ids are redacted; tokens
and emails are never printed. The `--json` contract does not currently include this health block.

Use `--json` for a machine-readable, read-only diagnostics contract:

```bash
ocx status
ocx status --json
```

If Codex uses a user-owned local gateway (such as a localhost SSH tunnel to a
remote OCX container), startup health conservatively reports **AT RISK** until
that external lifecycle is independently verified. It cannot credit an OCX
service or shim for a gateway it does not own. Check the tunnel's socket or
service activation, the upstream container's restart policy, and actual
reachability after reboot. OCX intentionally does not suggest `ocx restore` or
`ocx service install` as automatic repairs for an externally managed gateway;
those commands cannot restart the outside service. The startup dashboard shows
this external-lifecycle guidance instead of local OCX recovery commands.

Abbreviated example shape:

```json
{
  "schemaVersion": 1,
  "proxy": {
    "running": false,
    "pid": null,
    "health": {
      "ok": false,
      "url": "http://127.0.0.1:10100/healthz",
      "message": "unreachable"
    }
  },
  "dashboard": {
    "url": "http://localhost:10100/"
  },
  "paths": {
    "config": "/Users/example/.opencodex/config.json",
    "pid": "/Users/example/.opencodex/ocx.pid",
    "runtime": "/path/to/bun"
  },
  "runtime": {
    "source": "bundled"
  },
  "codexHome": {
    "effectiveCodexHome": "C:\\Users\\[USER]\\.codex",
    "appCodexHome": "C:\\Users\\[USER]\\.codex",
    "mismatch": false,
    "warning": null,
    "action": null
  },
  "codexAutostart": true,
  "defaultProvider": "openai",
  "service": {
    "summary": "not installed (logs: /Users/example/.opencodex/service.log)"
  },
  "codexShim": {
    "summary": "Codex autostart shim: not installed"
  }
}
```

The real object also includes `listen` (port, hostname, runtime/config source), config load
diagnostics, and bundled Codex plugin diagnostics. The JSON schema is additive-only: future versions
may add fields, but existing fields should stay stable. It intentionally excludes API keys, OAuth
tokens, authorization headers, request content, emails, and account identities.

### `ocx health [--json]`

Identity-check the live proxy. Human output reports PID/port; `--json` emits `{ok, pid, port}`. The
command exits 0 only when healthy and 1 otherwise, making it suitable for service probes.

### `ocx uninstall` &nbsp;·&nbsp; `ocx remove`

Stop the service and proxy, remove the service and Codex shim, restore native Codex, then remove
opencodex local config only if all restore steps succeeded. `remove` is an alias of `uninstall`.

## Models & Codex

### `ocx sync [--desktop-only | --codex-only] [--restart-codex]`

Synchronize configured clients independently. The default copies an existing OCX Desktop library
through the configured local gateway, then updates Codex if its config exists. A Codex error does
not prevent Desktop sync; errors still produce a nonzero exit status. An absent Codex config is
skipped by default, but an explicitly invalid `CODEX_HOME` remains an error and never redirects
writes to `~/.codex`. Help, version, Desktop-only sync and proxy-only startup do not require a
valid Codex home.
`--desktop-only` explicitly syncs Desktop without touching Codex; `--codex-only` explicitly targets
Codex. These flags are mutually exclusive. No client is restarted automatically.

When an existing external Codex provider points at a verified loopback OCX Responses endpoint,
`ocx sync` preserves its provider identity and session history. It mirrors the central models
without replacing user-owned routing. Unchanged catalog/cache models are not rewritten, and a
drifted cache is repaired. Sync reports that the external provider is verified, rather than
misleadingly reporting that routing injection failed.

If long-lived Codex `app-server` processes are still running, `ocx sync` warns that they may keep
serving the previous in-memory model list **only after** `opencodex-catalog.json` or
`models_cache.json` was actually updated. Pass `--restart-codex` to send `SIGTERM` only to matching `codex … app-server` and
`codex-code-mode-host` processes owned by the current user (active turns may be interrupted). Broad
`pkill -f codex` matching is intentionally avoided.

### `ocx sync-cache [--restart-codex]`

Invalidate Codex's local model picker cache so it is rebuilt from the active opencodex catalog. The
same stale-`app-server` warning and optional `--restart-codex` behavior as `ocx sync` apply.

### `ocx v2 [subcommand]`

Manage the Codex `multi_agent_v2` feature flag and the 3-state multi-agent surface mode.

| Subcommand         | Action                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| `status` (default) | Report the current v2 flag, multi-agent mode, and thread concurrency.                                  |
| `on`               | Enable the `multi_agent_v2` feature in `$CODEX_HOME/config.toml` and resync the catalog.               |
| `off`              | Disable the `multi_agent_v2` feature and resync.                                                       |
| `mode v1`          | Force ALL models to v1, disable native v2, and preserve the thread limit under `[agents] max_threads`. |
| `mode default`     | Respect upstream model pins (sol/terra=v2, luna=v1, rest=codex flag). Install default.                 |
| `mode v2`          | Force ALL models to v2, enable native v2, and migrate the same thread limit to the v2 key.             |
| `threads <n>`      | Set the active v1/v2 thread limit (integer >= 1).                                                      |

```bash
ocx v2 status
ocx v2 mode v1
ocx v2 mode default
ocx v2 on
ocx v2 threads 16
```

The `mode` subcommand writes `multiAgentMode` to the opencodex config and resyncs the Codex catalog.
`mode v1`/`mode v2` and `on`/`off` move the current numeric thread limit between the valid v1/v2
Codex keys while flipping the native feature through `codex features enable|disable`. A failed
transition restores the original `config.toml`.
Changes apply to new Codex sessions; running sessions keep their pinned surface.

## Headless dashboard parity

Operational dashboard features are also available without a browser. These commands locate the
identity-checked running proxy (including a fallback runtime port) and reuse the same management
routes, validation, live configuration, and catalog refresh side effects as the GUI.

| Resource        | Commands                                                                                                                                                       |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Routing         | `ocx combo ...` or `ocx route combo ...`                                                                                                                       |
| Agent policy    | `ocx agent injection ...`, `ocx agent effort ...`, `ocx agent subagents ...`, `ocx agent fallback ...`, `ocx agent sidecar ...`                                |
| Observability   | `ocx observe logs ...`, `ocx observe usage ...`, `ocx observe storage ...`, `ocx observe memory ...`, `ocx observe cache ...`, `ocx observe debug ...`         |
| API admission   | `ocx access key ...`, `ocx access endpoints ...`, `ocx access models ...`, `ocx access test ...`                                                               |
| Claude Code     | `ocx claude config status`, `ocx claude config set ...`                                                                                                        |
| Grok Build      | `ocx grok status`, `ocx grok exclude ...`, `ocx grok include ...`, `ocx grok set ...`, `ocx grok clear ...`, `ocx grok apply ...`                              |
| Runtime control | `ocx system status`, `ocx system settings ...`, `ocx system startup ...`, `ocx system diagnostics ...`, `ocx system sync ...`, `ocx system update ...`         |
| Offline config  | `ocx config show`, `ocx config get ...`, `ocx config set ...`, `ocx config unset ...`, `ocx config validate`, `ocx config export ...`, `ocx config import ...` |

List/status is the default where unambiguous. Use `--json` for structured snapshots and
`ocx observe logs --follow --jsonl` for a streaming request-log feed. Destructive removal/import,
cache flush (`ocx observe cache clear --yes`), and update actions require `--yes`. Live operations
require a running proxy; validated config inspection and import/export work offline.

```bash
ocx provider test ark
ocx models live --provider ark --json
ocx route combo set reliable --targets ark/model-a:2,openai/gpt-5.5
ocx agent subagents set ark/model-a,openai/gpt-5.5
ocx observe usage --range 30d --json
ocx access key create deployment
ocx system settings --stream-mode eager-relay
```

Theme, language, navigation, and other purely visual browser state intentionally have no CLI
equivalent. Cloudflare Tunnel setup is not part of this command set.

### `ocx models [subcommand]`

List the models statically seeded in configured providers. `--provider` filters one configured
provider and `--json` returns model metadata. `live` reads the running catalog; `add`, `edit`,
`remove`, and `list-custom` manage manual catalog entries; `enable`, `disable`, and `provider`
control visibility; `selected` controls a provider allowlist; `context` controls provider context
caps; and `shadow` manages background shadow-call interception.

### `ocx provider <subcommand>`

Non-interactive provider management. Registry entries are seeded by name; a custom name requires
both `--adapter` and `--base-url`.

| Subcommand           | Supported flags                                                                                                                         | Action                                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `list`               | `--json`                                                                                                                                | List configured providers and the remaining registry entries.                                                  |
| `add <name>`         | `--adapter <adapter>`, `--base-url <url>`, `--api-key <key>`, `--default-model <model>`, `--set-default`, `--force`, `--json`, `--sync` | Add a registry/custom provider. `--force` overwrites; `--sync` refreshes a running proxy in human-output mode. |
| `edit <name>`        | provider field flags, `--json`                                                                                                          | Edit validated live provider fields without replacing key pools.                                               |
| `test <name>`        | `--json`                                                                                                                                | Probe the real upstream model endpoint.                                                                        |
| `show <name>`        | `--json`                                                                                                                                | Show config with API keys masked.                                                                              |
| `remove <name>`      | `--json`                                                                                                                                | Remove a non-default provider; the last provider cannot be removed.                                            |
| `set-default <name>` | `--json`                                                                                                                                | Select an existing provider as the default.                                                                    |
| `selected <name>`    | `--set <ids>`, `--clear`, `--json`                                                                                                      | Read or update the provider model allowlist.                                                                   |
| `quota`              | `--refresh`, `--json`                                                                                                                   | Read provider quota reports.                                                                                   |
| `presets`            | `--json`                                                                                                                                | List dashboard provider presets.                                                                               |
| `account-mode`       | `pool`, `direct`, `--json`                                                                                                              | Select pooled or direct Codex account routing.                                                                 |

```bash
ocx provider list --json
ocx provider add anthropic --api-key sk-ant-... --set-default --sync
ocx provider add local-dev --adapter openai-chat --base-url http://localhost:11434/v1
ocx provider show anthropic --json
ocx models --provider anthropic --json
```

### `ocx account <subcommand>`

List and switch provider accounts and API-key pools through the running proxy. The shipped help
surface is:

```text
Usage: ocx account <list|current|use|refresh|auto-switch|remove|add-key> ...

List and switch provider accounts and API-key pools (GUI parity).

list [provider]     Codex account pool, OAuth accounts and API keys (identifiers shown masked as the API returns them).
current <provider>  Show the active account or key.
use <provider> <id> Switch the active credential; 'main' selects the Codex App login.
refresh <provider>  Force-refresh Codex or provider quota reports.
auto-switch <provider> <on|off|status|threshold N>  Control the Codex pool threshold.
remove <provider> <id> --yes  Remove a stored account or key after an existence check.
add-key <provider> [--label <label>]  Add a key read only from piped stdin.
Codex pool switches apply to new sessions; running threads keep their account.
```

All subcommands require the proxy to be running; the CLI auto-resolves its recorded runtime port.
Successful operations exit 0. Invalid usage, an unknown provider or account/key id, an unreachable
proxy, or an API failure exits 1. Credential fields are displayed exactly as the management API
returns them (including its masking); raw API keys and OAuth tokens are never returned. Display
conveniences are synthesized client-side, same as the dashboard: `main` is the CLI alias for the
Codex App login in the `openai` account pool, OAuth accounts without an email appear as
`Account N`, and the plan/label column falls back across plan, masked email, label, and masked key.

`--json` account rows use this common shape (optional fields are omitted when unavailable):

```json
{
  "provider": "openai",
  "type": "codex | oauth | api-key",
  "id": "__main__",
  "label": "plus",
  "email": "m***@example.com",
  "plan": "plus",
  "masked": "sk-ab****wxyz",
  "active": true,
  "needsReauth": false,
  "quota": null
}
```

#### `ocx account list [provider] [--json] [--all]`

Without a provider, lists the Codex pool, OAuth accounts, and configured API-key pools. Empty
providers are skipped unless `--all` is present. With a provider, lists only that credential family.
Human output uses `PROVIDER TYPE ID PLAN/LABEL STATUS`; a manually chosen Codex row is marked `selected`.
When a stored Kiro account exists, the output notes that Kiro has one login slot and that signing in
again replaces the current account. An empty result is still success. `--json` returns:

```text
{ accounts: AccountRow[], notes: string[] }
```

#### `ocx account current <provider> [--json]`

Shows the active account or key. A Codex pool with no manual pin reports automatic lowest-usage
selection; another family with no active credential reports that state and still exits 0. `--json`
returns:

```text
{ provider, type, activeId: string | null, autoSwitchThreshold?: number, account: AccountRow | null }
```

#### `ocx account use <provider> <account-or-key-id|main> [--json]`

Selects an existing Codex account, OAuth account, or API key. For `openai`, `main` selects the Codex
App login. Codex selections apply only to **new sessions**; existing threads keep their account, and
an enabled auto-switch threshold may later override the manual pin. Unknown providers or ids exit 1.
`--json` returns:

```text
{ ok: true, provider, type, activeId }
```

#### `ocx account refresh <provider> [--json]`

For the Codex pool, use `ocx account refresh openai [--json]`. It force-refreshes account quotas and
prints available weekly/monthly percentages and reset times; missing quota data is reported as
unknown, not 0%. Its JSON envelope is `{ accounts: AccountRow[] }`, with `quota` on each Codex row.

For OAuth and API-key providers, this force-refreshes the provider quota-report endpoint; it is not a
token re-login or a plain account-list re-read. `--json` returns
`{ provider, report: ProviderQuotaReport | null }`. A provider with no supported quota report prints
`no quota report available for <provider>` and exits 0. Unknown providers and management-API
failures exit 1; an upstream quota probe that fails or times out degrades to a null or stale
report instead (exit 0), matching the dashboard's quota bars.

#### `ocx account auto-switch <provider> <on|off|status|threshold <0-100>> [--json]`

Controls only the `openai` Codex account pool. `on` sets 80%, `off` sets 0%, `status` reads the current
value, and `threshold <n>` accepts an integer from 0 through 100. Other providers and invalid values
exit 1. `--json` returns:

```text
{ provider, autoSwitchThreshold: number, enabled: boolean }
```

#### `ocx account remove <provider> <id|main> --yes [--json]`

This guarded, non-interactive deletion requires `--yes`. Before deleting, it verifies that the id
exists; a missing id exits 1 without sending DELETE. The main Codex App login cannot be removed, so
`remove openai main --yes` is refused. After deletion, the family is read again: removing the pinned
Codex account clears the pin and returns to automatic selection; OAuth promotes the first remaining
account or reports none; API-key pools promote the first remaining key or report none. `--json`
success and failure shapes are:

```text
{ ok: true, provider, id, removedActive: boolean, promotedActiveId: string | null }
{ error: string } // stderr, exit 1
```

#### `ocx account add-key <provider> [--label <label>] [--json]`

Adds and activates a key for an API-key provider. The key is read only from non-TTY piped/redirected
stdin; interactive TTY input, empty input, OAuth/Codex providers, and API failures exit 1. The key is
never echoed, including when it appears inside a label. Prefer a secret manager or a here-string:

```bash
ocx account add-key openrouter --label personal <<< "$OPENROUTER_API_KEY"
security find-generic-password -w openrouter | ocx account add-key openrouter --json
```

`--json` returns `{ ok: true, id: string | null, label?: string }` and never includes the key.

## Authentication

### `ocx login <provider>`

Start the provider's registered login flow. OAuth providers open a browser and store auto-refreshed
credentials under `~/.opencodex/`; API-key login providers open their key dashboard, prompt for the
key, validate it when possible, and save the resulting provider config. The command prints the
currently accepted OAuth and API-key provider ids when the name is missing or unknown.

Use the same command to **reauthenticate** after `ocx status` / `ocx doctor` reports
reauthentication required or a terminal refresh failure (or use Reauthenticate in the dashboard).
Codex pool accounts are not a public `ocx login` provider — reauthenticate via the dashboard Codex
account pool (Reauthenticate) instead.

```bash
ocx login xai
ocx login anthropic
```

### `ocx logout <provider>`

Remove the stored OAuth credential for a provider.

## Dashboard

### `ocx gui`

Open the [web dashboard](/guides/web-dashboard/) at `http://localhost:<port>`, auto-starting
the proxy if it isn't running.

## Background service

### `ocx service [subcommand]`

Run opencodex as a login-managed background service (macOS **launchd**, Linux **systemd user unit**,
Windows **Task Scheduler**) that auto-starts on login and auto-restarts on crash. Service runs set
`OCX_SERVICE=1` so a restart doesn't churn the Codex config.

| Subcommand  | Action                                                                           |
| ----------- | -------------------------------------------------------------------------------- |
| none        | Create/update and start the service.                                             |
| `install`   | Create and start the service.                                                    |
| `start`     | Start an installed service.                                                      |
| `stop`      | Stop the service and restore native Codex.                                       |
| `status`    | Report whether the service is running.                                           |
| `repair`    | Refresh installed service assets without re-registering (no Task Scheduler UAC). |
| `uninstall` | Remove the service and restore native Codex.                                     |
| `remove`    | Alias of `uninstall`.                                                            |

```bash
ocx service
ocx service install
ocx service status
ocx service repair
ocx service uninstall
```

`install` refuses to create a gateway on a host that already consumes one: when `gatewayMode` is
`"external"`, and when the port already answers as an opencodex gateway this host's PID file does
not own (a tunnel, socket unit, or another box). `OCX_SERVICE_INSTALL_FORCE=1` allows that
deliberate takeover, but never the `external` refusal. A valid `OCX_GATEWAY_MODE` in the installing
shell is written into the generated unit, so the role survives the service's own environment.

On Windows, creating the Task Scheduler entry requires elevation. Recognized localized
access-denied text keeps the existing guidance path. If that text is unreadable, the fallback
requires the owned command shape `/create /tn opencodex-proxy /xml <non-empty-path> /f`, status 1,
and a confirmed non-elevated token; the dashboard's Startup Safety action can then request UAC
automatically. If that fallback cannot determine the token state, it retains the original scheduler
error. Foreign tasks and operations can never emit the automatic-elevation marker. Approve the
dashboard UAC prompt or rerun `ocx service install` in an elevated PowerShell window.

### `ocx codex-shim <subcommand>`

Wrap a script-based `codex` launcher on PATH with a lightweight autostart script. Real `codex.exe`
targets are left untouched to avoid breaking exact executable invocations.

If a completed external Codex update overwrites an installed shim, the next ordinary `ocx` command
backs up the stable new launcher and restores the shim before dispatch. A launcher that is still
changing is left untouched and retried later. Repair failures warn without failing the requested
command; manual fallback: `ocx codex-shim install`. Set `codexShimAutoRestore` to `false`, or set
`OPENCODEX_CODEX_SHIM_AUTO_RESTORE=0` for a process-level opt-out.

| Subcommand  | Action                                                 |
| ----------- | ------------------------------------------------------ |
| `install`   | Install the shim (or repair if stale).                 |
| `uninstall` | Remove the shim and restore the original Codex binary. |
| `remove`    | Alias of `uninstall`.                                  |
| `status`    | Report shim state (installed / stale / missing).       |

```bash
ocx codex-shim install
ocx codex-shim status
ocx codex-shim uninstall
```

:::tip[Service vs Shim]
Use `ocx service` for an always-on background proxy (recommended). Use `ocx codex-shim` for
lightweight, on-demand startup without a daemon — the proxy starts only when `codex` is launched.
:::

## Diagnostics

### `ocx claude desktop doctor [--json]`

Read-only checks for an applied Claude Desktop library, profile state, local sync prerequisites and owned protocol registration. JSON status may be a warning when an OS-level XDG default cannot be independently verified; it must not be interpreted as a healthy registered handler. Added to `main` in #349 after the v1.5.5 release; see the [Desktop sync guide](/guides/claude-desktop-sync/).

### `ocx doctor`

Run read-only environment and connectivity diagnostics: state paths and filesystem type, WSL dual
installs, proxy environment/config, ChatGPT reachability, Codex plugin and project-config warnings,
and pending history migration. The Codex app-home targeting section also detects the narrow Windows
Orca runtime-home mismatch and explains service migration when applicable. Paths shown by this new
diagnostic redact the OS username. Doctor prints repair hints but does not apply them.

The **OAuth reliability** section reports whether credential storage is writable, whether refresh
single-flight / lock files can be created under `OPENCODEX_HOME`, non-healthy OAuth or Codex pool
accounts (redacted ids) with a recovery `Action:`, and a static OK that the Codex forward path does
not fabricate official-client metadata. Doctor never mutates credentials or applies repairs.
Provider credentials configured as inline `apiKey` values produce a warning with provider names
and remediation guidance; the warning does not include key values or prevent local startup.

### `ocx debug [provider|usage …]`

Read or change runtime debug overrides through the running proxy's management API.

```bash
ocx debug provider on|off|status|reset
ocx debug provider logs [-f|--follow]
ocx debug usage on|off|status|reset
ocx debug usage logs [-f|--follow]
```

With no scope, `ocx debug` prints usage and, when the proxy is stopped, the next-start environment
defaults. Provider debug defaults from `OCX_DEBUG=1` (legacy `OCX_DEBUG_FRAMES=1` also works); usage
debug defaults from `OPENCODEX_USAGE_DEBUG=1`.

## Request traces

`usage.jsonl` stays a compact telemetry log. Full prompts and responses go to a separate local store,
`trace.sqlite` in the opencodex config directory, linked to usage rows by `traceId` (the request id).
Tracing is **off by default** and is configured by environment variable at proxy start:

| Variable                   | Default  | Meaning                                                                 |
| -------------------------- | -------- | ----------------------------------------------------------------------- |
| `OCX_TRACE`                | `off`    | `off`, `metadata`, `redacted`, or `full`.                               |
| `OCX_TRACE_TTL_HOURS`      | `24`     | Retention for stored traces (1–720).                                    |
| `OCX_TRACE_MAX_BODY_BYTES` | `524288` | Cap per stored body. Hashes and byte counts always cover the full body. |
| `OCX_TRACE_MAX_DB_MB`      | `256`    | Total store cap; oldest traces are evicted first.                       |
| `OCX_TRACE_SAMPLE`         | `1`      | Fraction of requests whose bodies are stored in `redacted`/`full` mode. |

- `metadata` stores nothing but adds a payload-free `trace` object to each usage row: byte sizes,
  message/tool-call/attachment counts, request/outbound/response hashes, and `systemHash`, `toolsHash`
  and `prefixHash` of the final provider wire body. Comparing these between two turns of one conversation
  shows which section broke a provider prompt-cache prefix.
- `redacted` also stores the inbound request, the final provider body, and the response, with credentials
  and token-shaped values removed. Free-text secrets in prompts that do not match a known pattern are not
  detectable, so treat the store as sensitive.
- `full` stores bodies verbatim. Use it deliberately and briefly.

Outbound capture covers adapters that send through the shared upstream fetch helper; inbound request and
response capture covers `/v1/responses`, `/v1/responses/compact`, `/v1/messages`, `/v1/chat/completions`, and live call-create HTTP
(`/v1/live` and `/v1/realtime/calls`). Live call-create also records the rewritten provider wire body before
its bounded upstream POST. Responses WebSocket `response.create` turns are traced as separate logical
requests: the inbound hash covers the client WS frame, while the outbound hash covers the final provider
wire body. Voice/realtime live-sideband WebSockets remain outside this trace lane because they are
long-lived bidirectional sessions rather than request/response turns.
Proxy response-cache hits are traced without duplicating the cached response body: the usage trace records
`cacheHit`, a response hash/byte count, and the request id that originally populated the cache when known.

Stored traces can be inspected directly from the local SQLite store; the proxy does not need to be running:

```bash
ocx trace list
ocx trace list --conversation <conversation-id> --limit 20
ocx trace show <trace-id>
ocx trace show <trace-id> --json
ocx trace show <trace-id> --body
```

`trace list` and `trace show` are payload-free by default. `--json` changes only the output format and
does **not** reveal request or response bodies. Bodies are included only when `--body` is explicitly
provided. Human `--body` output JSON-escapes stored strings so terminal control sequences from traced
content are not executed. Metadata-only trace summaries remain in `usage.jsonl`; `ocx trace list`
enumerates rows whose bodies were actually persisted in `trace.sqlite`.

## Updating

### `ocx update`

Self-update opencodex from npm. Stable installs use `@latest`; preview installs stay on `@preview`
unless you pass `--tag latest|preview`. Source checkouts are not self-updated: a checkout on
a branch displays `git pull && bun install`, while a detached Git checkout or linked worktree
explicitly reports that its immutable pin must be updated through the owning deployment or
replaced by a published npm/Bun installation. Source-only `ocx update` exits nonzero so automation
cannot mistake guidance for a successful update. An installed package already at the latest tag
is a no-op. A running local proxy is stopped before files are replaced; an installed service is
rebuilt and started automatically, while a foreground installation prints `ocx start` as the next
step.

The restart hint applies only when this machine owns the foreground proxy. When
`ocx update` stopped a local proxy (its pid or runtime-port record was present), it
prints a plain `ocx start` command to bring it back. Without that local runtime state
it prints the command only as a conditional. Clients using a systemd socket, SSH
forward, or other externally managed gateway must keep their existing listener and
must not start a second local proxy on its port.

```bash
ocx update
ocx update --tag preview
```

New versions become available the moment the [Release workflow](https://github.com/GroepOnline/opencodex/actions/workflows/release.yml)
publishes them to npm.

## Help

`ocx help`, `ocx --help`, `ocx -h` — print top-level usage and examples.

`ocx help <command>`, `ocx <command> --help`, `ocx <command> -h` — print command-specific usage for
commands registered in `src/cli/help.ts`. The full `provider`, `debug`, and `v2` subcommand contracts
are documented above.

Unknown commands remain errors even when a help flag is present, so scripts can rely on the exit
code instead of scraping text.

## Version

`ocx --version`, `ocx -v`, `ocx version` — print a single script-friendly version line and exit.

## Internal commands

Two dispatch targets are intentionally omitted from normal help: `__refresh-version [preview]`
refreshes the update-notification cache in a detached process, and
`__gui-update-worker <job-id> [latest|preview] [restart]` runs a dashboard update job. They are
implementation details, not stable user-facing commands.

The dashboard persists the detached update worker PID and automatically recovers an active job if
that worker is no longer alive. Active records written by older releases without a PID are treated
as stale after ten minutes. A live worker remains protected from concurrent updates even if the
update takes longer than that window.
