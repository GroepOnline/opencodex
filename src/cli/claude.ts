/**
 * `ocx claude [claude args...]` — launch Claude Code wired to the local proxy.
 *
 * Mirrors `ccr code` UX (devlog/260711_claude_inbound/020, 003 E1/E2/E5/G1):
 * ensures the proxy is running, injects the Anthropic env slots, then execs the
 * `claude` CLI with stdio inherited. User-exported env wins except when a stale
 * loopback opencodex base URL points at a different proxy port.
 */
import { spawn } from "node:child_process";
import { getConfigDir, loadConfig } from "../config";
import { injectClaudeAgentDefs } from "../claude/agents-inject";
import {
  effectiveModelEnv,
  resolveAutoContext,
} from "../claude/context-windows";
import { refreshGatewayModelCacheFromProxy } from "../claude/gateway-cache";
import { syncClaudePersistentSessionEnv } from "../claude/persistent-session-env";
import { prepareRecursiveClaudeLaunch } from "../claude/recursive-launch";
import { commandInvocation } from "../lib/win-exec";
import { findLiveProxy } from "../server/proxy-liveness";
import type { OcxConfig } from "../types";
import { configuredAdminToken } from "../lib/admin-secrets";
import {
  OWNED_TOKEN_MARKERS,
  PROXY_MARKER,
  ownAdmissionTokens,
  realAdmissionToken,
  defaultAuthDetectDeps,
  detectClaudeAuth,
  type AuthDetectDeps,
} from "../claude/auth-detect";
import { resolveClaudeAuthMode } from "../claude/auth-mode";
import { resolveDataPlaneAdmissionToken } from "../lib/service-secrets";

export interface ClaudeLaunchEnv {
  [key: string]: string | undefined;
}

/**
 * Present the central/tunnelled proxy admission credential as an independent
 * request header. Claude keeps its own subscription OAuth in subscription mode;
 * the OCX service token is only for admitting the request at the proxy boundary.
 */
export function attachClaudeAdmissionHeader(
  env: ClaudeLaunchEnv,
  token: string | null,
): ClaudeLaunchEnv {
  if (!token) return env;
  const existing = env.ANTHROPIC_CUSTOM_HEADERS?.trim();
  const lines = existing ? existing.split(/\r?\n/) : [];
  if (lines.some((line) => /^\s*x-opencodex-api-key\s*:/i.test(line)))
    return env;
  env.ANTHROPIC_CUSTOM_HEADERS = [
    ...lines,
    `x-opencodex-api-key: ${token}`,
  ].join("\n");
  return env;
}

/**
 * Admission credentials are only safe on the loopback origin owned by this OCX
 * launch. Remote/tunnelled deployments must terminate through a local forward;
 * an arbitrary ANTHROPIC_BASE_URL must never receive the service credential.
 */
export function isManagedClaudeAdmissionRoute(
  baseUrl: string | undefined,
  port: number,
): boolean {
  if (!baseUrl) return false;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return false;
    const hostname = parsed.hostname.trim().toLowerCase().replace(/\.$/, "");
    const loopback =
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "::1" ||
      hostname === "[::1]";
    if (!loopback) return false;
    const effectivePort = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === "https:"
        ? 443
        : 80;
    return effectivePort === port;
  } catch {
    return false;
  }
}

/** Remove the OCX admission header while preserving unrelated custom headers. */
export function stripClaudeAdmissionHeader(
  env: ClaudeLaunchEnv,
): ClaudeLaunchEnv {
  const existing = env.ANTHROPIC_CUSTOM_HEADERS?.trim();
  if (!existing) return env;
  const lines = existing
    .split(/\r?\n/)
    .filter((line) => !/^\s*x-opencodex-api-key\s*:/i.test(line));
  if (lines.length > 0) env.ANTHROPIC_CUSTOM_HEADERS = lines.join("\n");
  else delete env.ANTHROPIC_CUSTOM_HEADERS;
  return env;
}

/**
 * Attach the service admission credential only when Claude is pointed at the
 * exact loopback origin owned by the running OCX instance. Returns true when
 * that managed route has an admission header after the operation.
 */
export function attachClaudeAdmissionHeaderForManagedRoute(
  env: ClaudeLaunchEnv,
  token: string | null,
  port: number,
): boolean {
  if (!isManagedClaudeAdmissionRoute(env.ANTHROPIC_BASE_URL, port)) {
    // A stale header inherited from an earlier `ocx claude` launch is just as
    // dangerous as injecting a new one, so fail closed on non-managed origins.
    stripClaudeAdmissionHeader(env);
    return false;
  }
  attachClaudeAdmissionHeader(env, token);
  return (env.ANTHROPIC_CUSTOM_HEADERS ?? "")
    .split(/\r?\n/)
    .some((line) => /^\s*x-opencodex-api-key\s*:/i.test(line));
}

/**
 * Claude Code must treat the environment as host-managed whenever OCX supplies
 * either its normal Anthropic credential or the separate tunnel admission
 * credential. Otherwise Agent View can retain settings-sourced provider vars
 * that override the proxy route after the admission header has been injected.
 */
export function isClaudeProviderManagedByHost(
  env: ClaudeLaunchEnv,
  admissionToken: string | null,
): boolean {
  return Boolean(env.ANTHROPIC_AUTH_TOKEN || admissionToken);
}

/**
 * Injectable IO for tests. `env` is deliberately NOT injectable: it is bound to the
 * launch base so detection and the spawned process can never disagree (audit R3-3).
 */
export type ClaudeEnvDeps = {
  authDetect?: Omit<Partial<AuthDetectDeps>, "env" | "ownTokens">;
};

/**
 * Pure env assembly (unit-tested): never sets ANTHROPIC_API_KEY (setting both
 * token vars triggers Claude Code's auth-conflict warning, 003 E1), and never
 * overrides variables the user already exported, apart from stale loopback
 * ANTHROPIC_BASE_URL values owned by a previous opencodex launch.
 */
export function buildClaudeEnv(
  config: OcxConfig,
  port: number,
  base: ClaudeLaunchEnv,
  contextWindows: Record<string, number> = {},
  deps: ClaudeEnvDeps = {},
): ClaudeLaunchEnv {
  const env: ClaudeLaunchEnv = { ...base };
  // Step 1 — strip OUR OWN dummy from the inherited environment before anything reads
  // or writes the token slot. setDefault below preserves any non-empty value, so a
  // stale marker left in place would suppress the admission key and then be removed,
  // leaving the child with no token at all (audit R2-1). It is opencodex state, never
  // user auth, so dropping it unconditionally is safe.
  if (
    env.ANTHROPIC_AUTH_TOKEN &&
    OWNED_TOKEN_MARKERS.has(env.ANTHROPIC_AUTH_TOKEN)
  ) {
    delete env.ANTHROPIC_AUTH_TOKEN;
  }
  // Step 1b — drop Anthropic credentials that the bundled Bun runtime synthesized from a
  // project `.env`/`.env.local` (issue #701). Claude Code disables claude.ai connectors the
  // moment either token slot is populated, so an ambient project file silently moved a
  // subscriber onto API billing while their OAuth login stayed healthy. The npm launcher
  // runs under Node, which does NOT auto-load dotenv, so it records the slots that existed
  // before Bun started; anything populated now but absent then came from the working
  // directory, not from the user. A genuine shell export is still honored, which keeps
  // auto-mode API-key auth working. An ABSENT marker means provenance is unknowable
  // (a direct `bun src/cli/index.ts` run, a test, or an older launcher), and then we
  // change nothing rather than guess — an EMPTY marker is different: the launcher ran
  // and saw no pre-existing slots.
  const preBunSlots = base.OCX_PRE_BUN_ANTHROPIC_ENV;
  if (preBunSlots !== undefined) {
    const exported = new Set(
      preBunSlots.split(",").filter((name) => name.length > 0),
    );
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const) {
      const value = env[name];
      if (value !== undefined && value !== "" && !exported.has(name))
        delete env[name];
    }
  }
  // Never forward the seam itself to Claude Code.
  delete env.OCX_PRE_BUN_ANTHROPIC_ENV;
  const setDefault = (name: string, value: string | undefined) => {
    if (value === undefined || value.length === 0) return;
    if (env[name] !== undefined && env[name] !== "") return; // user wins
    env[name] = value;
  };
  setDefault("ANTHROPIC_BASE_URL", `http://127.0.0.1:${port}`);
  const existingBaseUrl = env.ANTHROPIC_BASE_URL;
  if (existingBaseUrl) {
    try {
      const parsed = new URL(existingBaseUrl);
      const isLoopback =
        parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
      if (isLoopback && parsed.port !== "" && Number(parsed.port) !== port) {
        const replacement = `http://127.0.0.1:${port}`;
        console.error(
          `⚠ Replacing stale opencodex ANTHROPIC_BASE_URL ${existingBaseUrl} with ${replacement}.`,
        );
        env.ANTHROPIC_BASE_URL = replacement;
      }
    } catch {
      // Preserve user-provided values that are not parseable URLs.
    }
  }
  // Subscription-preserving default (teamclaude --no-mitm / Vercel gateway pattern):
  // setting ANTHROPIC_AUTH_TOKEN/API_KEY disables claude.ai connectors and overrides
  // the user's Claude login. Only inject a token when the proxy actually requires an
  // admission key; otherwise Claude Code keeps its own OAuth and sends it to us —
  // native claude models then pass through verbatim (see server/claude-messages.ts).
  if (
    (config.apiKeys?.length ?? 0) > 0 &&
    isManagedClaudeAdmissionRoute(env.ANTHROPIC_BASE_URL, port)
  ) {
    setDefault("ANTHROPIC_AUTH_TOKEN", config.apiKeys![0].key);
  }
  // Detection reads the SANITIZED launch env — the exact object spawned below — so the
  // resolver and the spawned process cannot disagree. It deliberately does NOT read the
  // raw base: the provenance strip above already removed dotenv-only credentials, and
  // letting a value the child never receives decide the marker left an auto-mode user
  // with neither the credential NOR the proxy marker (#701 audit round 2). Injected deps
  // are spread FIRST and `env` bound LAST, and the injection type excludes `env`, so a
  // test fake cannot break that. `ownTokens` is bound last for the same reason: it is
  // config-derived, and a fake that replaced it could make our own admission key look
  // like user auth.
  const resolved = resolveClaudeAuthMode(
    config,
    detectClaudeAuth({
      ...defaultAuthDetectDeps(env as NodeJS.ProcessEnv),
      ...(deps.authDetect ?? {}),
      env: () => env as NodeJS.ProcessEnv,
      ownTokens: ownAdmissionTokens(config),
    }),
  );
  if (!env.ANTHROPIC_AUTH_TOKEN && resolved.markerMode === "proxy") {
    env.ANTHROPIC_AUTH_TOKEN = PROXY_MARKER;
  }
  if (resolved.origin === "auto-unknown") {
    console.error(
      "⚠ Claude 인증을 확인하지 못했습니다 — 구독 방식으로 진행합니다. GUI에서 인증 모드를 직접 지정하면 이 판단을 덮어쓸 수 있습니다.",
    );
  }
  // NOTE: do NOT set _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL here. While it enables
  // Design/Remote Control, it DISABLES gateway model discovery (Claude Code's eligibility
  // check returns false when isFirstPartyBaseUrl() is true). Model routing through the
  // proxy is essential; Design/Remote Control are secondary features.
  // Connectors still work because they check OAuth state ($o()), not base URL (Gd()).
  // Native /model picker discovery ("From gateway", Claude Code >= 2.1.129).
  setDefault("CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY", "1");
  // Host-managed routing guard (devlog 260720_claude_authmode_persist/020): with
  // this flag in the spawn env, Claude Code strips provider-managed vars
  // (ANTHROPIC_BASE_URL/AUTH_TOKEN/API_KEY, model slots) from settings-sourced
  // env (managedEnv.ts), so a leftover cc-switch/CCR ~/.claude/settings.json
  // env block cannot silently hijack proxy routing away from opencodex.
  // setDefault: an explicit user export (e.g. =0, isEnvTruthy-false) still wins.
  // Intentional contract change: settings.env model slots are also stripped in
  // ocx claude runs — use the top-level settings "model" field or opt out.
  // Claude Code 2.1.206+ also treats this as a host-auth assertion. Injecting it
  // without a host token makes a valid claude.ai subscription look logged out,
  // so the guard is only safe when opencodex actually owns authentication.
  if (env.ANTHROPIC_AUTH_TOKEN) {
    setDefault("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "1");
  }
  // Opt-in effort forcing (devlog 136 B6): opus-shaped aliases already carry
  // output_config.effort, so this is OFF unless the user enables it in config.
  if (config.claudeCode?.alwaysEnableEffort === true) {
    setDefault("CLAUDE_CODE_ALWAYS_ENABLE_EFFORT", "1");
  }
  // Context-window override: the official pair — MAX_CONTEXT_TOKENS alone is ignored
  // for recognized claude-shaped ids unless DISABLE_COMPACT=1 rides along (devlog 135).
  const maxCtx = config.claudeCode?.maxContextTokens;
  if (typeof maxCtx === "number" && Number.isFinite(maxCtx) && maxCtx > 0) {
    setDefault("CLAUDE_CODE_MAX_CONTEXT_TOKENS", String(Math.floor(maxCtx)));
    setDefault("DISABLE_COMPACT", "1");
  }
  // Auto-context (devlog 260712 020): min(believed window, env) inside the CLI means
  // one global env acts as a per-model floor — [1m]-marked models compact here while
  // unmarked (200k-accounted) models keep their default behavior. Inert when the
  // legacy maxContextTokens pair above is set (resolveAutoContext handles that).
  // A user-exported value drives the marking predicate too (audit 021 #2) so the
  // [1m] marker and the compaction threshold can never separate.
  const userAutoCompact =
    typeof base.CLAUDE_CODE_AUTO_COMPACT_WINDOW === "string" &&
    base.CLAUDE_CODE_AUTO_COMPACT_WINDOW !== ""
      ? base.CLAUDE_CODE_AUTO_COMPACT_WINDOW
      : undefined;
  const auto = resolveAutoContext(config.claudeCode, userAutoCompact);
  if (auto.enabled) {
    setDefault("CLAUDE_CODE_AUTO_COMPACT_WINDOW", String(auto.compactWindow));
  }
  // Model slots (devlog 260712 B2): default + four tier defaults + legacy small-fast,
  // with automatic [1m] context-variant marking when the slot's target model has an
  // authoritative >=1M window (Claude Code then accounts 1M, compaction preserved).
  for (const [name, value] of Object.entries(
    effectiveModelEnv(config.claudeCode, contextWindows, auto),
  )) {
    setDefault(name, value);
  }
  return env;
}

/**
 * The token to present on the proxy's /v1/models refresh, in precedence order:
 * injected launch token, configured admission key, data-plane service token.
 *
 * Owned markers are skipped at every step. In marker mode the injected token is our own
 * dummy, and preferring it would mask the configured key or service-file token that a
 * tunnelled proxy actually admits — the marker is only ever set when no real key was
 * injected, so there is nothing to lose by looking past it.
 */
export function claudeAdmissionToken(
  env: ClaudeLaunchEnv,
  config: OcxConfig,
  processEnv: Record<string, string | undefined> = process.env,
): string | null {
  return (
    realAdmissionToken(env.ANTHROPIC_AUTH_TOKEN) ||
    realAdmissionToken(config.apiKeys?.[0]?.key) ||
    resolveDataPlaneAdmissionToken(processEnv) ||
    null
  );
}

/**
 * Context-window map from the RUNNING proxy's management API (warm TTL cache; the
 * daemon registers every selector form — audit R3#1). 3s bound + management auth header.
 * (no [1m] marking, conservative).
 */
export async function fetchClaudeContextWindows(
  config: OcxConfig,
  port: number,
  timeoutMs = 3_000,
): Promise<Record<string, number>> {
  try {
    const headers = new Headers();
    const token = configuredAdminToken();
    if (token) headers.set("x-opencodex-api-key", token);
    const res = await fetch(`http://127.0.0.1:${port}/api/claude-code`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return {};
    const body = (await res.json()) as {
      contextWindows?: Record<string, number>;
    };
    return body.contextWindows && typeof body.contextWindows === "object"
      ? body.contextWindows
      : {};
  } catch {
    console.error(
      "⚠ 모델 컨텍스트 정보를 불러오지 못했습니다 — 1M 자동 표시는 이번 실행에서 생략됩니다.",
    );
    return {};
  }
}

async function ensureProxyForClaude(): Promise<number | null> {
  const live = await findLiveProxy();
  if (live) return live.port;
  const cfgPort = loadConfig().port;
  const pinPort = typeof cfgPort === "number" && cfgPort > 0 ? cfgPort : 10100;
  const child = spawn(
    process.execPath,
    [process.argv[1], "start", "--port", String(pinPort)],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, OCX_SERVICE: "1" },
    },
  );
  child.unref();
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const started = await findLiveProxy();
    if (started) return started.port;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

const CLAUDE_INSTALL_HINT =
  "❌ `claude` CLI not found. Install it first: npm install -g @anthropic-ai/claude-code";

/**
 * cmd.exe reports command-not-found as exit 9009 (the win32 launcher routes `.cmd`
 * shims through cmd.exe, so ENOENT never fires there). Signal exits are not hints.
 * Devlog 260715_cross_platform_audit/020.
 */
export function claudeNotFoundHint(
  code: number | null,
  signal: NodeJS.Signals | null,
  platform: NodeJS.Platform = process.platform,
): string | null {
  return platform === "win32" && code === 9009 && !signal
    ? CLAUDE_INSTALL_HINT
    : null;
}

export async function cmdClaude(args: string[]): Promise<number> {
  const config = loadConfig();
  if (config.claudeCode?.enabled === false) {
    console.error(
      "Claude inbound is disabled (config.claudeCode.enabled=false — flip the Claude ON toggle in the GUI or edit config).",
    );
    return 1;
  }
  const port = await ensureProxyForClaude();
  if (!port) {
    console.error("❌ Proxy did not become healthy after starting.");
    return 1;
  }
  const contextWindows = await fetchClaudeContextWindows(config, port);
  const env = buildClaudeEnv(config, port, process.env, contextWindows);
  // A client-only/tunnelled install has a separate OCX admission credential. Do not
  // overload ANTHROPIC_AUTH_TOKEN with it: that would replace the user's Claude OAuth.
  // Claude Code supports newline-delimited ANTHROPIC_CUSTOM_HEADERS, so carry the
  // service token on x-opencodex-api-key instead.
  const dataPlaneAdmissionToken = resolveDataPlaneAdmissionToken(process.env);
  const managedAdmissionHeader = attachClaudeAdmissionHeaderForManagedRoute(
    env,
    dataPlaneAdmissionToken,
    port,
  );

  // Agent View sessions load settings.json `env`. Host-managed mode strips those
  // keys only when OCX actually owns authentication on the selected route. Preserve
  // an explicit user export (including =0) instead of silently overriding it here.
  if (env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST === undefined) {
    env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = isClaudeProviderManagedByHost(
      env,
      managedAdmissionHeader ? dataPlaneAdmissionToken : null,
    )
      ? "1"
      : "0";
  }
  const persistentEnv = syncClaudePersistentSessionEnv(env, getConfigDir());
  if (!persistentEnv.synced && persistentEnv.warning) {
    console.error(
      `⚠ ${persistentEnv.warning}; Agent View workers may require respawn after fixing Claude settings.`,
    );
  }

  const recursiveLaunch = prepareRecursiveClaudeLaunch(env, {
    configDir: getConfigDir(),
    runtimePath: process.execPath,
    entryPath: process.argv[1],
  });
  if (recursiveLaunch.warning) {
    console.error(
      `⚠ ${recursiveLaunch.warning}; descendant Claude CLIs may require manual 'ocx claude'.`,
    );
  }
  // Pre-write the CLI's gateway-model cache (devlog 030): without a token the CLI
  // never refreshes it, so the picker would keep showing yesterday's aliases.
  // Remote / tunnelled proxies require the data-plane admission key on /v1/models.
  const admissionToken = claudeAdmissionToken(env, config);
  try {
    const cachePath = await refreshGatewayModelCacheFromProxy(
      port,
      3_000,
      undefined,
      admissionToken,
    );
    if (cachePath === null) {
      console.error(
        "⚠ Gateway model cache could not be refreshed; the model picker may be stale.",
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`⚠ Gateway model cache could not be refreshed: ${message}`);
  }
  // Sync roster agents (devlog 070): subagentModels + self -> ~/.claude/agents/ocx-*.md.
  try {
    const written = injectClaudeAgentDefs(config, contextWindows);
    if (written === null) {
      console.error(
        "⚠ Claude agent definitions could not be synced; check ~/.claude/agents permissions.",
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`⚠ Claude agent definitions could not be synced: ${message}`);
  }
  return await new Promise<number>((resolve) => {
    const inv = commandInvocation(
      recursiveLaunch.command,
      args,
      process.platform,
      { env: recursiveLaunch.env },
    );
    const child = spawn(inv.file, inv.args, {
      stdio: "inherit",
      env: recursiveLaunch.env as NodeJS.ProcessEnv,
      ...inv.options,
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        console.error(CLAUDE_INSTALL_HINT);
      } else {
        console.error(`❌ Failed to launch claude: ${err.message}`);
      }
      resolve(1);
    });
    child.on("exit", (code, signal) => {
      const hint = claudeNotFoundHint(code, signal);
      if (hint) console.error(hint);
      resolve(signal ? 1 : (code ?? 0));
    });
  });
}
