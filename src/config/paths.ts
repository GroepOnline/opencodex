import { chmodSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { hardenSecretDir, hardenSecretPath } from "../lib/windows-secret-acl";
import {
  CONFIG_SCHEMA_VERSION,
  OPENAI_PROVIDER_TIER_VERSION,
  type OcxConfig,
} from "../types";

/**
 * Expand a leading `~` to the home directory in user-supplied paths
 * (OPENCODEX_HOME/CODEX_HOME set from GUIs/service files where no shell expanded it).
 * `~user` and `%VAR%`/`$VAR` forms pass through untouched — those belong to the shell.
 */
export function expandUserPath(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\"))
    return join(homedir(), raw.slice(2));
  return raw;
}

let resolvedConfigDirCache: { raw: string | undefined; path: string } | null =
  null;

export function getConfigDir(): string {
  const raw = process.env["OPENCODEX_HOME"]?.trim() || undefined;
  if (resolvedConfigDirCache && resolvedConfigDirCache.raw === raw)
    return resolvedConfigDirCache.path;
  const path = raw
    ? resolve(expandUserPath(raw))
    : join(homedir(), ".opencodex");
  resolvedConfigDirCache = { raw, path };
  return path;
}

export function getConfigPath(): string {
  return join(getConfigDir(), "config.json");
}

export function getPidPath(): string {
  return join(getConfigDir(), "ocx.pid");
}

export function getRuntimePortPath(): string {
  return join(getConfigDir(), "runtime-port.json");
}

export function hardenConfigDir(): void {
  const dir = getConfigDir();
  if (existsSync(dir)) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best-effort */
    }
    if (process.platform === "win32") {
      hardenSecretDir(dir, { required: false });
    }
  }
}

export function hardenExistingSecret(path: string): void {
  if (existsSync(path)) {
    try {
      chmodSync(path, 0o600);
    } catch {
      /* best-effort */
    }
    if (process.platform === "win32") {
      hardenSecretPath(path, { required: false });
    }
  }
}

/**
 * Default featured subagent models (native GPT) seeded on a fresh install and when `subagentModels`
 * is unset. Codex's spawn_agent advertises the first 5 featured catalog entries, so this seed is a
 * deliberate 5-list: frontier gpt-5.5 first, the gpt-5.6 preview trio, and gpt-5.4-mini as the cheap
 * tier. gpt-5.4 / gpt-5.3-codex-spark stay selectable in the GUI's available list. The user can
 * remove any in the GUI — once they set the list (even to []), it is respected, so removals persist
 * (start-up only seeds the UNSET case). Kept to ids ChatGPT accepts; the start-up seed prefers the
 * live catalog's native slugs.
 */
export const DEFAULT_SUBAGENT_MODELS = [
  "gpt-5.5",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.4-mini",
];

/**
 * Live files have no `schemaVersion`. Absence (or a non-numeric typo the schema
 * already caught) means generation 1. Mutates the in-memory object only — callers
 * must not treat this as a license to rewrite the file on read.
 */
export function applySchemaVersionDefault(config: OcxConfig): OcxConfig {
  if (typeof config.schemaVersion !== "number") {
    config.schemaVersion = CONFIG_SCHEMA_VERSION;
  }
  return config;
}

export function subagentDefaultSyncEffective(
  config: Pick<OcxConfig, "syncCodexSubagentDefaults" | "injectionModel">,
): boolean {
  return (
    config.syncCodexSubagentDefaults === true &&
    Boolean(config.injectionModel?.trim())
  );
}

export function websocketsEnabled(
  config: Pick<OcxConfig, "websockets">,
): boolean {
  return config.websockets === true;
}

export function codexAutoStartEnabled(
  config: Pick<OcxConfig, "codexAutoStart">,
): boolean {
  return config.codexAutoStart !== false;
}

export const CODEX_SHIM_AUTO_RESTORE_ENV = "OPENCODEX_CODEX_SHIM_AUTO_RESTORE";

export function codexShimAutoRestoreEnabled(
  config: Pick<OcxConfig, "codexShimAutoRestore">,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    config.codexShimAutoRestore !== false &&
    env[CODEX_SHIM_AUTO_RESTORE_ENV] !== "0"
  );
}

export function multiAgentGuidanceEnabled(
  config: Pick<OcxConfig, "multiAgentGuidanceEnabled">,
): boolean {
  return config.multiAgentGuidanceEnabled !== false;
}

export function getDefaultConfig(): OcxConfig {
  // Fresh-install default: a STANDALONE provider proxy. No Codex-account dependency —
  // Claude Code, Claude Desktop, and any OpenAI-compatible client are first-class.
  // The OpenAI provider is still registered (in case the operator wants ChatGPT), but
  // its account pool stays OFF until explicitly enabled via the dashboard or `ocx init`.
  return {
    port: 10100,
    // Fresh/re-initialized configs are already written in the current three-tier
    // OpenAI shape. Mark them as such so startup does not mistake them for a
    // legacy config and collide with an immutable backup from an earlier setup.
    openaiProviderTierVersion: OPENAI_PROVIDER_TIER_VERSION,
    schemaVersion: CONFIG_SCHEMA_VERSION,
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      },
    },
    defaultProvider: "openai",
    subagentModels: [...DEFAULT_SUBAGENT_MODELS],
    multiAgentGuidanceEnabled: true,
    websockets: false,
    codexAutoStart: true,
    codexShimAutoRestore: true,
    // Standalone vibe proxy by default: no ChatGPT account pool, no quota windows,
    // no history remapping. Flip to true (or run `ocx init` with the Codex path) to opt in.
    codexAccountPools: false,
  };
}

/** Master switch for the Codex account-pool subsystem. True unless explicitly disabled. */
export function codexAccountPoolsEnabled(
  config: Pick<OcxConfig, "codexAccountPools">,
): boolean {
  return config.codexAccountPools !== false;
}

/**
 * Expand a config string that is an environment reference.
 *
 * The service manager's `EnvironmentFile=` setting injects keys into `process.env` —
 * this function does not read that file. Prefer `$VAR` / `${VAR}` in config.json over
 * inline plaintext secrets.
 */
export function resolveEnvValue(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const match = value.match(/^\$\{(\w+)\}$/);
  if (match) return process.env[match[1]];
  if (value.startsWith("$")) return process.env[value.slice(1)];
  return value;
}

/** True when `resolveEnvValue` would treat the string as an env lookup, not a literal secret. */
export function isEnvValueRef(value: unknown): boolean {
  if (typeof value !== "string" || !value) return false;
  return /^\$\{\w+\}$/.test(value) || value.startsWith("$");
}

/**
 * Mirror `config.proxy` into HTTP(S)_PROXY env vars so Bun's native fetch routes every outbound
 * provider call through the proxy — no per-callsite changes (verified: Bun honors these plus
 * NO_PROXY). User-set env vars always win; localhost/127.0.0.1 are appended to NO_PROXY so the
 * CLI's own health checks and running-proxy API calls stay direct. Call once per process entry
 * that makes outbound provider requests (server start, catalog sync).
 */
export function applyProxyEnv(config: OcxConfig): void {
  const proxy = resolveEnvValue(config.proxy);
  if (!proxy) return;
  if (!process.env.HTTP_PROXY?.trim() && !process.env.http_proxy?.trim())
    process.env.HTTP_PROXY = proxy;
  if (!process.env.HTTPS_PROXY?.trim() && !process.env.https_proxy?.trim())
    process.env.HTTPS_PROXY = proxy;
  const existing = process.env.NO_PROXY ?? process.env.no_proxy ?? "";
  const entries = existing
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(entries.map((e) => e.toLowerCase()));
  for (const host of ["localhost", "127.0.0.1", "::1", "[::1]"]) {
    if (!seen.has(host)) {
      entries.push(host);
      seen.add(host);
    }
  }
  process.env.NO_PROXY = entries.join(",");
}
