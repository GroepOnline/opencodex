import { existsSync, readFileSync } from "node:fs";
import { codexProviderNamespaceKey } from "../codex/account-namespace-match";
import type { OcxConfig } from "../types";
import {
  backupInvalidConfig,
  normalizePersistedClaudeCode,
  readConfigDiagnostics,
} from "./diagnostics";
import { getConfigPath } from "./paths";
import { refineConfigSchema } from "./schema-refinements";
import { providerConfigSchema } from "./schemas";
import { hasOwnProvider, isValidProviderName } from "./validators";

// ---------------------------------------------------------------------------
// Hand-edit protection for the `claudeCode` subtree (devlog 260726_claude_auth_auto/040 H1).
//
// `saveConfig` serializes the WHOLE config object, so ANY service-time save — a model
// visibility toggle, a 429 key rotation on the request path — rewrites `claudeCode`
// from whatever the long-lived server config happens to hold. A user who hand-edits
// `config.json` while the proxy runs then watches their edit vanish for no visible
// reason (issue #488). Enumerating `claudeCode` mutators cannot fix that; the guard has
// to live in ONE save wrapper that every live-config writer goes through.
// ---------------------------------------------------------------------------

/**
 * Baseline keyed on the CONFIG INSTANCE, never a module global: a second `loadConfig()`
 * elsewhere must not refresh the baseline the long-lived server config is judged
 * against, or a later stale save would masquerade as "our own change".
 */
const claudeCodeBaseline = new WeakMap<OcxConfig, unknown>();
const providersBaseline = new WeakMap<OcxConfig, Record<string, unknown>>();
const defaultProviderBaseline = new WeakMap<OcxConfig, string>();

/**
 * The live config retains the address of the socket Bun actually opened, while
 * this map retains the operator's desired address for the next process start.
 * Keeping them separate prevents an unrelated live save from restoring a stale
 * externally exposed bind after OAuth adopted a newer loopback disk config.
 */
type PersistedServerBinding = Pick<OcxConfig, "port" | "hostname">;

const persistedLiveServerBinding = new WeakMap<
  OcxConfig,
  PersistedServerBinding
>();

/**
 * Arm the baseline for a long-lived config. MANDATORY at `startServer`, not lazy on
 * first save — arming lazily would lose exactly the hand edit made before that first
 * save, which is the case the guard exists for.
 */
export function armClaudeCodeBaseline(config: OcxConfig): void {
  claudeCodeBaseline.set(config, structuredClone(config.claudeCode));
  providersBaseline.set(
    config,
    structuredClone(config.providers ?? {}) as Record<string, unknown>,
  );
  defaultProviderBaseline.set(config, config.defaultProvider);
}

/** Test seam only: is this instance armed? */
export function claudeCodeBaselineArmed(config: OcxConfig): boolean {
  return claudeCodeBaseline.has(config);
}

/**
 * Structural compare of parsed subtrees. NOT `JSON.stringify`: key order must not
 * decide whether a user's hand edit survives.
 */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  )
    return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length &&
      a.every((item, index) => deepEqual(item, b[index]))
    );
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  // `undefined` values and absent keys are the same thing after a JSON round-trip.
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (left[key] === undefined && right[key] === undefined) continue;
    if (!deepEqual(left[key], right[key])) return false;
  }
  return true;
}

const MISSING_CONFIG_VALUE = Symbol("missing-config-value");
type ConfigMergeValue = unknown | typeof MISSING_CONFIG_VALUE;

function isPlainConfigRecord(
  value: ConfigMergeValue,
): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownConfigValue(
  record: Record<string, unknown>,
  key: string,
): ConfigMergeValue {
  return Object.hasOwn(record, key) ? record[key] : MISSING_CONFIG_VALUE;
}

function cloneConfigValue(value: ConfigMergeValue): ConfigMergeValue {
  return value === MISSING_CONFIG_VALUE ? value : structuredClone(value);
}

const FORBIDDEN_CONFIG_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function reconcileConfigRecord(
  live: Record<string, unknown>,
  baseline: Record<string, unknown>,
  persisted: Record<string, unknown>,
  skippedKeys?: ReadonlySet<string>,
): void {
  const keys = new Set([
    ...Object.keys(baseline),
    ...Object.keys(live),
    ...Object.keys(persisted),
  ]);
  for (const key of keys) {
    if (FORBIDDEN_CONFIG_KEYS.has(key) || skippedKeys?.has(key)) continue;
    const merged = reconcileConfigValue(
      ownConfigValue(baseline, key),
      ownConfigValue(live, key),
      ownConfigValue(persisted, key),
    );
    if (merged === MISSING_CONFIG_VALUE) delete live[key];
    else live[key] = merged;
  }
}

function reconcileConfigValue(
  baseline: ConfigMergeValue,
  live: ConfigMergeValue,
  persisted: ConfigMergeValue,
): ConfigMergeValue {
  const liveChanged = !deepEqual(live, baseline);
  const persistedChanged = !deepEqual(persisted, baseline);

  if (!liveChanged) {
    if (
      live !== MISSING_CONFIG_VALUE &&
      Array.isArray(live) &&
      Array.isArray(persisted)
    ) {
      live.splice(0, live.length, ...structuredClone(persisted));
      return live;
    }
    if (isPlainConfigRecord(live) && isPlainConfigRecord(persisted)) {
      reconcileConfigRecord(
        live,
        isPlainConfigRecord(baseline) ? baseline : {},
        persisted,
      );
      return live;
    }
    return cloneConfigValue(persisted);
  }

  if (!persistedChanged) return live;

  if (
    isPlainConfigRecord(live) &&
    isPlainConfigRecord(persisted) &&
    (baseline === MISSING_CONFIG_VALUE || isPlainConfigRecord(baseline))
  ) {
    reconcileConfigRecord(
      live,
      isPlainConfigRecord(baseline) ? baseline : {},
      persisted,
    );
  }
  // Same-leaf conflicts prefer the pending live management mutation.
  return live;
}

/**
 * Reconcile an async OAuth disk commit into the shared live config without erasing
 * management mutations that have not saved yet. The baseline is a normalized disk
 * snapshot from immediately before login; disjoint object edits merge recursively,
 * while same-leaf conflicts prefer live state.
 */
export function reconcileLiveConfigFromDisk(
  config: OcxConfig,
  persistedBaseline: OcxConfig,
): void {
  const diagnostics = readConfigDiagnostics();
  if (diagnostics.source === "fallback") {
    throw new Error(
      `OAuth config reconciliation failed: ${diagnostics.error ?? "invalid config file"}`,
    );
  }
  const persisted = diagnostics.config;
  const claudeGuardArmed = claudeCodeBaseline.has(config);
  const pendingLiveClaudeMutation =
    claudeGuardArmed &&
    !deepEqual(config.claudeCode, claudeCodeBaseline.get(config));

  persistedLiveServerBinding.set(config, {
    port: persisted.port,
    ...(persisted.hostname !== undefined
      ? { hostname: persisted.hostname }
      : {}),
  });

  reconcileConfigRecord(
    config as unknown as Record<string, unknown>,
    persistedBaseline as unknown as Record<string, unknown>,
    persisted as unknown as Record<string, unknown>,
    new Set(["hostname", "port", ...(claudeGuardArmed ? ["claudeCode"] : [])]),
  );

  if (claudeGuardArmed && !pendingLiveClaudeMutation) {
    if (persisted.claudeCode === undefined) delete config.claudeCode;
    else config.claudeCode = structuredClone(persisted.claudeCode);
    claudeCodeBaseline.set(config, structuredClone(config.claudeCode));
  }
  if (providersBaseline.has(config)) {
    providersBaseline.set(
      config,
      structuredClone(persisted.providers ?? {}) as Record<string, unknown>,
    );
  }
  if (defaultProviderBaseline.has(config)) {
    defaultProviderBaseline.set(config, persisted.defaultProvider);
  }
}

/** The literal file, with no schema merge or default injection. */
function readRawConfigJson(): Record<string, unknown> | undefined {
  try {
    const configPath = getConfigPath();
    if (!existsSync(configPath)) return undefined;
    const raw = readFileSync(configPath, "utf-8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    // Unreadable or corrupt: behave exactly as before. Never fail a save over protection.
    return undefined;
  }
}

/**
 * Read only schema-valid binding fields from the literal file. Missing fields mean
 * their schema defaults; malformed fields keep the last known persisted value.
 */
function readPersistedServerBinding(
  raw: Record<string, unknown>,
  baseline: PersistedServerBinding,
): PersistedServerBinding {
  const port =
    raw.port === undefined
      ? 10100
      : typeof raw.port === "number" &&
          Number.isInteger(raw.port) &&
          raw.port >= 0 &&
          raw.port <= 65535
        ? raw.port
        : baseline.port;
  const hostname =
    raw.hostname === undefined
      ? undefined
      : typeof raw.hostname === "string"
        ? raw.hostname
        : baseline.hostname;
  return { port, ...(hostname !== undefined ? { hostname } : {}) };
}

interface PersistedProvidersRead {
  providers: Record<string, unknown>;
  skippedKeys: Set<string>;
  hadInvalidRows: boolean;
}

function readPersistedProviders(
  raw: Record<string, unknown>,
  validationConfig?: Pick<
    OcxConfig,
    "codexAccountNamespaces" | "codexAccounts"
  >,
): PersistedProvidersRead | undefined {
  if (!isPlainConfigRecord(raw.providers)) return undefined;
  const shapeValid: Record<string, unknown> = {};
  const skippedKeys = new Set<string>();
  let hadInvalidRows = false;
  for (const [name, value] of Object.entries(raw.providers)) {
    if (FORBIDDEN_CONFIG_KEYS.has(name) || !isValidProviderName(name)) {
      skippedKeys.add(name);
      hadInvalidRows = true;
      continue;
    }
    const parsed = providerConfigSchema.safeParse(value);
    if (!parsed.success) {
      skippedKeys.add(name);
      hadInvalidRows = true;
      continue;
    }
    shapeValid[name] = parsed.data;
  }

  // Keep malformed rows out of the next save, but do not let one bad row discard
  // unrelated valid hand edits. Validate the candidate set with the same semantic
  // provider refinement used for normal config loading, then quarantine only the
  // rows that own an issue.
  const providerNames = Object.keys(shapeValid);
  if (providerNames.length === 0) {
    return { providers: {}, skippedKeys, hadInvalidRows };
  }
  const issues: { path?: unknown[] }[] = [];
  const ctx = {
    addIssue: (issue: { path?: unknown[] }) => {
      issues.push(issue);
    },
  } as unknown as Parameters<typeof refineConfigSchema>[1];
  refineConfigSchema(
    {
      providers: shapeValid as Record<
        string,
        Record<string, unknown> & { adapter: string; baseUrl: string }
      >,
      defaultProvider: providerNames[0]!,
      ...(validationConfig?.codexAccountNamespaces !== undefined
        ? {
            codexAccountNamespaces: validationConfig.codexAccountNamespaces,
          }
        : {}),
      ...(validationConfig?.codexAccounts !== undefined
        ? { codexAccounts: validationConfig.codexAccounts }
        : {}),
    },
    ctx,
  );
  const invalidProviders = new Set<string>();
  for (const issue of issues) {
    if (!Array.isArray(issue.path)) continue;
    if (issue.path[0] === "providers" && typeof issue.path[1] === "string") {
      invalidProviders.add(issue.path[1]);
      continue;
    }
    // Namespace collisions are reported on the namespace key, not on the
    // provider row. Attribute them back to the colliding hand-edited provider
    // so that row is quarantined instead of being merged into an unbootable save.
    if (
      issue.path[0] === "codexAccountNamespaces" &&
      typeof issue.path[1] === "string"
    ) {
      const namespaceKey = codexProviderNamespaceKey(issue.path[1]);
      for (const name of Object.keys(shapeValid)) {
        if (codexProviderNamespaceKey(name) === namespaceKey) {
          invalidProviders.add(name);
        }
      }
    }
  }
  const validated: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(shapeValid)) {
    if (invalidProviders.has(name)) {
      skippedKeys.add(name);
      hadInvalidRows = true;
    } else {
      validated[name] = value;
    }
  }
  return { providers: validated, skippedKeys, hadInvalidRows };
}

function readPersistedDefaultProvider(
  raw: Record<string, unknown>,
): string | undefined {
  return typeof raw.defaultProvider === "string" &&
    raw.defaultProvider.length > 0
    ? raw.defaultProvider
    : undefined;
}

/**
 * Reconcile claudeCode, providers, defaultProvider, and persisted server binding prior to saving a LIVE server config.
 */
export function saveConfigWithLiveGuards(
  config: OcxConfig,
  writeConfig: (value: OcxConfig) => void,
): void {
  const bindingBaseline = persistedLiveServerBinding.get(config);
  const providersGuardArmed = providersBaseline.has(config);
  const defaultProviderGuardArmed = defaultProviderBaseline.has(config);
  const onDisk =
    claudeCodeBaseline.has(config) ||
    providersGuardArmed ||
    defaultProviderGuardArmed ||
    bindingBaseline
      ? readRawConfigJson()
      : undefined;
  if (claudeCodeBaseline.has(config)) {
    if (onDisk !== undefined) {
      const baseline = claudeCodeBaseline.get(config);
      const persistedClaudeCode = normalizePersistedClaudeCode(
        onDisk.claudeCode,
      );
      const diskChanged = !deepEqual(persistedClaudeCode, baseline);
      const weChanged = !deepEqual(config.claudeCode, baseline);
      if (diskChanged && !weChanged) {
        config.claudeCode = persistedClaudeCode;
      }
    }
  }
  if (providersGuardArmed && onDisk !== undefined) {
    const persistedProviders = readPersistedProviders(onDisk, config);
    if (persistedProviders !== undefined) {
      if (!isPlainConfigRecord(config.providers)) {
        config.providers = {};
      }
      const baseline = providersBaseline.get(config)!;
      const skippedKeys = new Set(persistedProviders.skippedKeys);
      if (persistedProviders.hadInvalidRows) {
        // Preserve the literal pre-save file before invalid rows are excluded from
        // the rewritten config; otherwise a typo in a secret-bearing hand edit is
        // silently unrecoverable. The backup helper writes a chmod-600 sibling.
        backupInvalidConfig(getConfigPath());
        // A malformed hand edit makes deletion intent ambiguous: valid additions and
        // updates still merge, but missing baseline rows are preserved instead of
        // being deleted as collateral damage.
        for (const name of Object.keys(baseline)) {
          if (!Object.hasOwn(persistedProviders.providers, name)) {
            skippedKeys.add(name);
          }
        }
      }
      reconcileConfigRecord(
        config.providers as unknown as Record<string, unknown>,
        baseline,
        persistedProviders.providers,
        skippedKeys,
      );
    }
  }
  if (defaultProviderGuardArmed && onDisk !== undefined) {
    const persistedDefaultProvider = readPersistedDefaultProvider(onDisk);
    if (persistedDefaultProvider !== undefined) {
      const baseline = defaultProviderBaseline.get(config)!;
      const diskChanged = persistedDefaultProvider !== baseline;
      const weChanged = config.defaultProvider !== baseline;
      if (
        diskChanged &&
        !weChanged &&
        hasOwnProvider(config.providers, persistedDefaultProvider)
      ) {
        config.defaultProvider = persistedDefaultProvider;
      }
    }
  }
  const persistedBinding =
    bindingBaseline && onDisk
      ? readPersistedServerBinding(onDisk, bindingBaseline)
      : bindingBaseline;
  if (persistedBinding) {
    const persistedConfig: OcxConfig = {
      ...config,
      port: persistedBinding.port,
    };
    if (persistedBinding.hostname === undefined)
      delete persistedConfig.hostname;
    else persistedConfig.hostname = persistedBinding.hostname;
    writeConfig(persistedConfig);
    persistedLiveServerBinding.set(config, persistedBinding);
  } else {
    writeConfig(config);
  }
  if (claudeCodeBaseline.has(config)) {
    claudeCodeBaseline.set(config, structuredClone(config.claudeCode));
  }
  if (providersGuardArmed) {
    providersBaseline.set(
      config,
      structuredClone(config.providers ?? {}) as Record<string, unknown>,
    );
  }
  if (defaultProviderGuardArmed) {
    defaultProviderBaseline.set(config, config.defaultProvider);
  }
}
