import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { recordOwnedConfigPath } from "../lib/config-ownership";

export const ACCOUNT_RUNTIME_HEALTH_FILENAME = "account-runtime-health.json";

export type RuntimeHealthKind = "cooldown" | "auth-failed";
export type RuntimeCooldownSource = "retry-after" | "reset-derived" | "default";

export interface RuntimeHealthRecord {
  provider: string;
  accountId: string;
  kind: RuntimeHealthKind;
  until?: number;
  cooldownSource?: RuntimeCooldownSource;
  scope?: string;
  identityHash?: string;
  updatedAt: number;
}

export type RuntimeHealthWrite = Omit<RuntimeHealthRecord, "updatedAt"> & {
  updatedAt?: number;
};

type RuntimeHealthHydrator = (record: RuntimeHealthRecord) => void;

type SerializedRuntimeHealth = {
  version: 1;
  records: Record<string, unknown>;
};

const COOLDOWN_SOURCES = new Set<RuntimeCooldownSource>([
  "retry-after",
  "reset-derived",
  "default",
]);

const runtimeRecords = new Map<string, RuntimeHealthRecord>();
const hydrators = new Map<string, RuntimeHealthHydrator>();
let persistedPath: string | null = null;

function runtimeHealthKey(record: {
  provider: string;
  accountId: string;
  kind: RuntimeHealthKind;
  scope?: string;
  identityHash?: string;
}): string {
  const base = `${record.provider}\0${record.accountId}\0${record.kind}`;
  const scoped = record.scope ? `${base}\0${record.scope}` : base;
  return record.identityHash ? `${scoped}\0${record.identityHash}` : scoped;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function normalizeRecord(raw: unknown): RuntimeHealthRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<RuntimeHealthRecord>;
  if (typeof candidate.provider !== "string" || candidate.provider.length === 0)
    return null;
  if (
    typeof candidate.accountId !== "string" ||
    candidate.accountId.length === 0
  )
    return null;
  if (candidate.kind !== "cooldown" && candidate.kind !== "auth-failed")
    return null;
  if (!isFiniteNumber(candidate.updatedAt)) return null;
  if (
    candidate.scope !== undefined &&
    (typeof candidate.scope !== "string" || candidate.scope.length === 0)
  )
    return null;
  if (
    candidate.identityHash !== undefined &&
    (typeof candidate.identityHash !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(candidate.identityHash))
  )
    return null;
  if (candidate.until !== undefined && !isFiniteNumber(candidate.until))
    return null;
  if (
    candidate.cooldownSource !== undefined &&
    !COOLDOWN_SOURCES.has(candidate.cooldownSource)
  )
    return null;

  if (candidate.kind === "cooldown" && !isFiniteNumber(candidate.until))
    return null;

  return {
    provider: candidate.provider,
    accountId: candidate.accountId,
    kind: candidate.kind,
    ...(candidate.until !== undefined ? { until: candidate.until } : {}),
    ...(candidate.cooldownSource !== undefined
      ? { cooldownSource: candidate.cooldownSource }
      : {}),
    ...(candidate.scope !== undefined ? { scope: candidate.scope } : {}),
    ...(candidate.identityHash !== undefined
      ? { identityHash: candidate.identityHash }
      : {}),
    updatedAt: candidate.updatedAt,
  };
}

export function isActiveRuntimeHealthRecord(
  record: RuntimeHealthRecord,
  now = Date.now(),
): boolean {
  if (record.kind === "auth-failed") return true;
  return (
    typeof record.until === "number" &&
    Number.isFinite(record.until) &&
    record.until > now
  );
}

function dropExpiredRecords(now = Date.now()): void {
  for (const [key, record] of runtimeRecords) {
    if (!isActiveRuntimeHealthRecord(record, now)) runtimeRecords.delete(key);
  }
}

function writeRuntimeHealthState(): boolean {
  if (!persistedPath) return true;
  const path = persistedPath;
  const tmpPath = `${path}.tmp`;
  try {
    dropExpiredRecords();
    if (runtimeRecords.size === 0) {
      const parent = dirname(path);
      let parentExists = true;
      try {
        lstatSync(parent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        parentExists = false;
      }
      if (parentExists && !statSync(parent).isDirectory()) {
        throw new Error("runtime health parent is not a directory");
      }
      rmSync(path, { force: true });
      rmSync(tmpPath, { force: true });
      return true;
    }
    const records: Record<string, RuntimeHealthRecord> = {};
    for (const [key, record] of runtimeRecords) records[key] = record;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(tmpPath, JSON.stringify({ version: 1, records }), {
      mode: 0o600,
    });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      /* platform may ignore chmod */
    }
    renameSync(tmpPath, path);
    return true;
  } catch {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* ignored */
    }
    console.warn("opencodex: runtime health persistence write failed");
    return false;
  }
}

function loadRuntimeHealthState(): void {
  if (!persistedPath || !existsSync(persistedPath)) return;
  try {
    const parsed = JSON.parse(
      readFileSync(persistedPath, "utf8"),
    ) as SerializedRuntimeHealth;
    if (
      !parsed ||
      parsed.version !== 1 ||
      !parsed.records ||
      typeof parsed.records !== "object"
    )
      return;
    for (const raw of Object.values(parsed.records)) {
      const record = normalizeRecord(raw);
      if (!record || !isActiveRuntimeHealthRecord(record)) continue;
      runtimeRecords.set(runtimeHealthKey(record), record);
    }
  } catch {
    /* corrupt runtime-health state is treated as absent */
  }
}

function replayProviderRuntimeHealth(provider: string, now = Date.now()): void {
  const hydrate = hydrators.get(provider);
  if (!hydrate) return;
  for (const record of runtimeRecords.values()) {
    if (
      record.provider !== provider ||
      !isActiveRuntimeHealthRecord(record, now)
    )
      continue;
    try {
      hydrate(record);
    } catch {
      /* runtime health hydration is best-effort and must not prevent startup */
    }
  }
}

function replayRuntimeHealth(): void {
  for (const provider of hydrators.keys())
    replayProviderRuntimeHealth(provider);
}

export function listRuntimeHealthRecords(
  provider: string,
): RuntimeHealthRecord[] {
  return [...runtimeRecords.values()].filter(
    (record) => record.provider === provider,
  );
}

export function registerRuntimeHealthHydrator(
  provider: string,
  hydrate: RuntimeHealthHydrator,
): void {
  hydrators.set(provider, hydrate);
  replayProviderRuntimeHealth(provider);
}

export function installRuntimeHealthPersistence(filePath: string): void {
  persistedPath = filePath;
  recordOwnedConfigPath(dirname(filePath), filePath);
  recordOwnedConfigPath(dirname(filePath), `${filePath}.tmp`);
  if (runtimeRecords.size === 0) loadRuntimeHealthState();
  else writeRuntimeHealthState();
  replayRuntimeHealth();
}

/** Detach persistence and drop the in-memory cache without deleting the snapshot. Test helper. */
export function uninstallRuntimeHealthPersistence(): void {
  persistedPath = null;
  runtimeRecords.clear();
}

export function persistRuntimeHealthRecord(input: RuntimeHealthWrite): boolean {
  const record = normalizeRecord({
    ...input,
    updatedAt: input.updatedAt ?? Date.now(),
  });
  if (!record) return true;
  const key = runtimeHealthKey(record);
  if (!isActiveRuntimeHealthRecord(record)) runtimeRecords.delete(key);
  else runtimeRecords.set(key, record);
  return writeRuntimeHealthState();
}

export function persistRuntimeHealthCooldown(input: {
  provider: string;
  accountId: string;
  until: number;
  cooldownSource?: RuntimeCooldownSource;
  scope?: string;
  identityHash?: string;
  now?: number;
}): boolean {
  return persistRuntimeHealthRecord({
    provider: input.provider,
    accountId: input.accountId,
    kind: "cooldown",
    until: input.until,
    ...(input.cooldownSource ? { cooldownSource: input.cooldownSource } : {}),
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.identityHash ? { identityHash: input.identityHash } : {}),
    updatedAt: input.now,
  });
}

export function persistRuntimeHealthAuthFailed(input: {
  provider: string;
  accountId: string;
  scope?: string;
  identityHash?: string;
  now?: number;
}): boolean {
  return persistRuntimeHealthRecord({
    provider: input.provider,
    accountId: input.accountId,
    kind: "auth-failed",
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.identityHash ? { identityHash: input.identityHash } : {}),
    updatedAt: input.now,
  });
}

export function clearRuntimeHealthRecord(input: {
  provider: string;
  accountId: string;
  kind: RuntimeHealthKind;
  scope?: string;
  identityHash?: string;
}): boolean {
  if (input.identityHash !== undefined) {
    runtimeRecords.delete(runtimeHealthKey(input));
    return writeRuntimeHealthState();
  }
  for (const [key, record] of runtimeRecords) {
    if (record.provider !== input.provider) continue;
    if (record.accountId !== input.accountId) continue;
    if (record.kind !== input.kind) continue;
    if ((record.scope ?? undefined) !== (input.scope ?? undefined)) continue;
    runtimeRecords.delete(key);
  }
  return writeRuntimeHealthState();
}

export function clearRuntimeHealthForProvider(
  provider: string,
  kind?: RuntimeHealthKind,
): boolean {
  let changed = false;
  for (const [key, record] of runtimeRecords) {
    if (record.provider !== provider) continue;
    if (kind !== undefined && record.kind !== kind) continue;
    runtimeRecords.delete(key);
    changed = true;
  }
  if (changed || persistedPath) return writeRuntimeHealthState();
  return true;
}
