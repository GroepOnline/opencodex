# OCX CONTROL

The single authority for where OCX runs, what it runs, and how it changes. If any other document
disagrees with this file, this file wins and the other document is wrong.

Keep this short. Architecture belongs in [`../structure/`](../structure); user workflows belong in
[`../docs-site/`](../docs-site); investigations belong in [`./`](.).

Last verified: 2026-08-23.

## Authority

| Item | Value |
| --- | --- |
| Production domain | `ocx.chefgroep.online` (Cloudflare Access in front) |
| Docs domain | `opencodex.chefgroep.online` |
| Production host | `chef-control-az-01` (Azure), tailscale `100.109.39.86` |
| Service | `opencodex-proxy.service` — "OpenCodex Proxy Server (Azure authority)" |
| Runtime path | `/opt/chef/services/opencodex` |
| Listener | `100.109.39.86:10100` — tailscale address only, **not** loopback |
| Health endpoint | `http://100.109.39.86:10100/healthz` |
| Datastore | no database; JSON files under `/home/chef/.opencodex/` |
| Secrets | `/etc/chef/opencodex/service.env` (11 provider keys); API auth token via systemd `LoadCredential`; **6 further provider keys still inline in `config.json`** |
| Release branch | `main` — the only releasable and deployable branch |
| Release workflow | [`publish-on-tag.yml`](../.github/workflows/publish-on-tag.yml) — npm publish + GitHub Release |
| Deploy workflow | [`deploy.yml`](../.github/workflows/deploy.yml) — self-hosted `deploy` runner |
| Deploy runner | `ocx-deploy-az-01` (`ocx-deploy-runner.service` on the production host) |
| Current live version | `v1.2.1` = `71c3cad1d04a017aada96e0c0f58d00a277a8a2e` |
| Ownership | [`../MAINTAINERS.md`](../MAINTAINERS.md) |

## Release procedure

A single tag push both publishes and deploys:

```bash
git tag vX.Y.Z <sha-on-main>
git push origin vX.Y.Z
```

Preconditions enforced in CI — do not bypass them:

- the tagged commit must be on `origin/main`;
- Cross-platform CI must already be green for that exact commit;
- `package.json` version must equal the tag without its `v`;
- the deploy resolves the tag to a commit SHA once and deploys that SHA, never the mutable tag;
- the deploy refuses a dirty live checkout and refuses to drop live-only commits.

Tags with a `-preview.N` suffix publish to the npm `preview` dist-tag; plain `vX.Y.Z` publishes to
`latest`.

## Rollback procedure

`deploy.yml` captures the pre-deploy SHA and, on any later failure, restores it, reinstalls,
rebuilds the GUI, restarts the service and re-verifies health before reporting success.

Manual equivalent on the production host:

```bash
cd /opt/chef/services/opencodex
git checkout --force <previous-sha>
bun install --frozen-lockfile
bun run build:gui
sudo systemctl restart opencodex-proxy.service
curl -fsS http://100.109.39.86:10100/healthz
```

## Backups

There is currently **no backup of OCX production state**. `/var/lib/chef/backups` contains
backups for unrelated services (vault, authentik) only. Establishing one is a prerequisite for
any state migration.

## Known-broken — do not treat this section as steady state

These are verified defects in the delivery path as of the date above. They are being addressed by
the convergence programme; until each is fixed and proven, the corresponding capability does not
work no matter what a workflow reports.

| ID | Defect |
| --- | --- |
| V1 | `deploy.yml` deploys `/home/chef/opencodex-psp`, but the service runs `/opt/chef/services/opencodex`. A "successful" deploy changes nothing that runs. |
| V2 | The deploy health gate probes `127.0.0.1:10100`, which the service never binds. The gate cannot pass, so every deploy falls into the rollback path. |
| V3 | `main` carries `release: v1.2.2` and `package.json` 1.2.2, but no `v1.2.2` tag exists. npm and production sit on v1.2.1 while `main` is 16 commits ahead. `deploy.yml` has never run. |
| V5 | `deploy.yml` and several docs still name `chef-control-01`, which is decommissioned and offline. |
| V6 | Host Node is v18.19.1; the Vite GUI build requires >=20.19 or >=22.12, so `build:gui` fails on the deploy host. The live GUI was last fixed by a manual in-place rebuild. |
| V11 | `auth.json` and `codex-accounts.json` are absent from the production host while `config.json` still references accounts by id. The two enabled OAuth providers — `google-antigravity` (pool enabled, round-robin, zero accounts) and `github-copilot` — therefore have no credentials. The default provider is key-based `deepseek`, which is why `/healthz` stays green while multi-account pooling is inert. |
| V12 | `usage.jsonl` is 83% synthetic test fixtures, all 174 rows lack an `account` field, and `durationMs` contains absolute timestamps. Recording is wired and working, but no latency, success-rate or per-account figure derived from it is trustworthy. |
| V13 | Account runtime state (cooldown, rate-limit, round-robin cursor, re-auth flags) lives only in module-level maps, so `Restart=always` makes a rate-limited account look healthy again. |

Until V1 and V2 are fixed, **the only proven way to change production is a deliberate,
human-verified procedure on the host** — not the deploy workflow.

| V14 | Secrets are split across three mechanisms (systemd `LoadCredential`, `service.env`, and six keys inline in `config.json`), and `/etc/chef/opencodex/config.json` is a second on-disk copy of the secret-bearing store. |
