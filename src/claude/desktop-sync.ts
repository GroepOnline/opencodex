import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import {
  DESKTOP_LIBRARY_ID,
  resolveDesktop3pConfigLibraryPath,
} from "./desktop-3p";
import {
  withDesktopLibraryLockAsync,
  type DesktopLibraryLockOptions,
} from "./desktop-library-lock";
import { canonicalJsonString } from "../lib/canonical-json";
import { resolveDataPlaneAdmissionToken } from "../lib/service-secrets";
import { claudeConfigDir, realAdmissionToken } from "./auth-detect";
import {
  assertLibraryDirectory,
  assertRegularFile,
  DesktopSyncError,
  isRecordObject as object,
  MAX_LIBRARY_BYTES,
  protectFile,
  pruneSyncBackups,
  readObject,
  writeProtectedAtomic,
  writeProtectedFile,
} from "./desktop-sync-fs";

const SAFE_ID = DESKTOP_LIBRARY_ID;

export interface DesktopSyncOptions {
  automatic?: boolean;
  /** Override where the cross-process library lock lives (tests and sandboxes). */
  lockOptions?: DesktopLibraryLockOptions;
  libraryPath?: string;
  settingsPath?: string;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  runKeyHelper?: (command: string) => string;
  fileIO?: {
    harden?: (path: string) => void | { ok: boolean };
    atomicWrite?: (path: string, content: string | Buffer) => void;
  };
}

export type DesktopSyncResult = {
  status: "synced" | "unchanged" | "skipped";
  models: number;
};

function sameJsonContent(
  original: Buffer | string | null,
  next: unknown,
): boolean {
  if (original === null) return false;
  try {
    return (
      canonicalJsonString(JSON.parse(original.toString())) ===
      canonicalJsonString(next)
    );
  } catch {
    return false;
  }
}

/** Mirror the applied library over the existing client gateway; never stop either client. */
export async function syncClaudeDesktopLibrary(
  options: DesktopSyncOptions = {},
): Promise<DesktopSyncResult> {
  try {
    return await syncLibrary(options);
  } catch (error) {
    // JSON, transport and filesystem exceptions may embed secret-bearing input or paths.
    if (error instanceof DesktopSyncError) throw error;
    throw new DesktopSyncError(
      "Claude Desktop sync failed; local configuration was not confirmed updated",
    );
  }
}

interface LocalDesktopMeta {
  /** Raw `_meta.json` text, or null when the file does not exist yet. */
  originalMeta: string | null;
  /** Exact `_meta.json` bytes for conflict detection and backups. */
  originalMetaBytes: Buffer | null;
  localMeta: Record<string, unknown>;
  /** Every original `entries` value, including non-object data that must not be dropped. */
  entryValues: unknown[];
  entries: Record<string, unknown>[];
}

/** Read and shape-check the library's `_meta.json`; a missing file is an empty library. */
function readLocalMeta(metaPath: string): LocalDesktopMeta {
  assertRegularFile(metaPath);
  const originalMetaBytes = existsSync(metaPath)
    ? readFileSync(metaPath)
    : null;
  const originalMeta =
    originalMetaBytes === null ? null : originalMetaBytes.toString("utf8");
  const localMeta: unknown =
    originalMeta === null ? {} : JSON.parse(originalMeta);
  if (!object(localMeta))
    throw new DesktopSyncError(
      "Claude Desktop sync configuration has an invalid shape",
    );
  const entryValues = Array.isArray(localMeta.entries) ? localMeta.entries : [];
  const entries = entryValues.filter(object);
  return { originalMeta, originalMetaBytes, localMeta, entryValues, entries };
}

async function syncLibrary(
  options: DesktopSyncOptions,
): Promise<DesktopSyncResult> {
  const env = options.env ?? process.env;
  const library = options.libraryPath ?? resolveDesktop3pConfigLibraryPath();
  assertLibraryDirectory(library);
  const metaPath = join(library, "_meta.json");
  // A first read rejects a malformed library and lets an automatic sync stop before any network
  // traffic. The authoritative read happens again under the library lock, right before the write.
  const early = readLocalMeta(metaPath);
  if (
    options.automatic &&
    !early.entries.some((entry) => entry.name === "opencodex")
  ) {
    return { status: "skipped", models: 0 };
  }
  const settings = readObject(
    options.settingsPath ?? join(claudeConfigDir(env), "settings.json"),
  );
  const settingsEnv = object(settings.env) ? settings.env : {};
  const rawBase = env.ANTHROPIC_BASE_URL ?? settingsEnv.ANTHROPIC_BASE_URL;
  if (typeof rawBase !== "string") {
    if (options.automatic) return { status: "skipped", models: 0 };
    throw new DesktopSyncError(
      "Claude Desktop sync requires the configured Claude Code gateway",
    );
  }
  const base = new URL(rawBase);
  // Credentials only cross the configured protected local tunnel, never an arbitrary remote host.
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname) ||
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !["", "/", "/v1", "/v1/"].includes(base.pathname)
  ) {
    throw new DesktopSyncError(
      "Claude Desktop sync requires a loopback OCX gateway or protected local tunnel",
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const health = await fetchImpl(`${base.origin}/healthz`, {
    redirect: "error",
    signal: AbortSignal.timeout(3000),
  });
  if (!health.ok)
    throw new DesktopSyncError(
      `OCX health probe returned HTTP ${health.status}`,
    );
  const identity = await readBoundedJson(health, 64 * 1024);
  if (
    !object(identity) ||
    identity.service !== "opencodex" ||
    identity.status !== "ok"
  ) {
    throw new DesktopSyncError(
      "Claude Desktop gateway did not identify as OCX",
    );
  }
  const admissionEnv = {
    ...env,
    OPENCODEX_API_AUTH_TOKEN:
      realAdmissionToken(env.OPENCODEX_API_AUTH_TOKEN) ?? undefined,
  };
  let token = [
    env.OPENCODEX_API_KEY,
    resolveDataPlaneAdmissionToken(admissionEnv),
    env.ANTHROPIC_AUTH_TOKEN,
    env.ANTHROPIC_API_KEY,
    settingsEnv.ANTHROPIC_AUTH_TOKEN,
    settingsEnv.ANTHROPIC_API_KEY,
  ]
    .map((value) =>
      typeof value === "string" ? realAdmissionToken(value) : null,
    )
    .find(Boolean);
  if (!token && typeof settings.apiKeyHelper === "string") {
    try {
      token = (
        options.runKeyHelper ??
        ((command) =>
          execSync(command, {
            encoding: "utf8",
            timeout: 5000,
            maxBuffer: 16 * 1024,
            stdio: ["ignore", "pipe", "pipe"],
          }))
      )(settings.apiKeyHelper).trim();
    } catch {
      throw new DesktopSyncError(
        "Claude Code apiKeyHelper failed during Desktop sync",
      );
    }
  }
  if (
    typeof token !== "string" ||
    !realAdmissionToken(token) ||
    /[\r\n]/.test(token)
  ) {
    throw new DesktopSyncError(
      "Claude Desktop sync has no valid data-plane admission credential",
    );
  }
  const response = await fetchImpl(
    `${base.origin}/v1/claude-desktop-3p-library`,
    {
      headers: {
        authorization: `Bearer ${token.trim()}`,
        accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    },
  );
  if (!response.ok) {
    throw new DesktopSyncError(
      `Claude Desktop library returned HTTP ${response.status}`,
    );
  }
  const payload = await readBoundedJson(response, MAX_LIBRARY_BYTES);
  if (
    !object(payload) ||
    payload.ok !== true ||
    typeof payload.appliedId !== "string" ||
    !SAFE_ID.test(payload.appliedId) ||
    !object(payload.config) ||
    !object(payload.meta) ||
    payload.meta.appliedId !== payload.appliedId ||
    !Array.isArray(payload.meta.entries) ||
    !payload.meta.entries.some(
      (entry) =>
        object(entry) &&
        entry.name === "opencodex" &&
        entry.id === payload.appliedId,
    )
  ) {
    throw new DesktopSyncError(
      "Claude Desktop library has an invalid applied profile",
    );
  }
  const appliedId = payload.appliedId;
  const remoteConfig = payload.config;
  // Apply and sync share one lock so their _meta.json read-modify-write cycles cannot interleave.
  // The metadata snapshot is taken inside the lock: a snapshot from before the network round trip
  // could already be stale, which would turn a harmless wait into a "changed during sync" failure.
  return withDesktopLibraryLockAsync(() => {
    const fresh = readLocalMeta(metaPath);
    if (
      options.automatic &&
      !fresh.entries.some((entry) => entry.name === "opencodex")
    ) {
      return { status: "skipped" as const, models: 0 };
    }
    return writeLibrary(
      library,
      metaPath,
      fresh.localMeta,
      fresh.entryValues,
      fresh.entries,
      fresh.originalMeta,
      fresh.originalMetaBytes,
      appliedId,
      remoteConfig,
      base.origin,
      options.fileIO,
    );
  }, options.lockOptions);
}

async function readBoundedJson(
  response: Response,
  limit: number,
): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new DesktopSyncError("Claude Desktop library exceeds the size limit");
  }
  const reader = response.body?.getReader();
  if (!reader)
    throw new DesktopSyncError("Claude Desktop library response is empty");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit)
        throw new DesktopSyncError(
          "Claude Desktop library exceeds the size limit",
        );
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sameNullableBytes(left: Buffer | null, right: Buffer | null): boolean {
  if (left === null || right === null) return left === right;
  return left.equals(right);
}

function writeLibrary(
  library: string,
  metaPath: string,
  localMeta: Record<string, unknown>,
  entryValues: unknown[],
  entries: Record<string, unknown>[],
  originalMeta: string | null,
  originalMetaBytes: Buffer | null,
  appliedId: string,
  remoteConfig: Record<string, unknown>,
  origin: string,
  fileIO: DesktopSyncOptions["fileIO"],
): DesktopSyncResult {
  assertLibraryDirectory(library);
  const collision = entries.find(
    (entry) => entry.id === appliedId && entry.name !== "opencodex",
  );
  if (collision)
    throw new DesktopSyncError(
      "Claude Desktop profile id conflicts with a local profile",
    );
  const config: Record<string, unknown> = {
    ...remoteConfig,
    inferenceGatewayBaseUrl: origin,
  };
  const meta = {
    ...localMeta,
    entries: [
      ...entryValues.filter(
        (entry) => !(object(entry) && entry.name === "opencodex"),
      ),
      { id: appliedId, name: "opencodex" },
    ],
    appliedId,
  };
  const configPath = join(library, `${appliedId}.json`);
  assertRegularFile(configPath);
  if (
    existsSync(configPath) &&
    !entries.some(
      (entry) => entry.id === appliedId && entry.name === "opencodex",
    )
  ) {
    throw new DesktopSyncError(
      "Claude Desktop profile id conflicts with an unregistered local profile",
    );
  }
  assertRegularFile(metaPath);
  if (
    !sameNullableBytes(
      existsSync(metaPath) ? readFileSync(metaPath) : null,
      originalMetaBytes,
    )
  ) {
    throw new DesktopSyncError(
      "Claude Desktop library changed during sync; retry without closing any client",
    );
  }
  const configText = JSON.stringify(config, null, 2) + "\n";
  const metaText = JSON.stringify(meta, null, 2) + "\n";
  const models = Array.isArray(config.inferenceModels)
    ? config.inferenceModels.length
    : 0;
  const originalConfig = existsSync(configPath)
    ? readFileSync(configPath)
    : null;
  const harden = (path: string): void => {
    const result = (fileIO?.harden ?? protectFile)(path);
    if (result && !result.ok)
      throw new DesktopSyncError(
        "Claude Desktop sync could not protect a configuration file",
      );
  };
  if (
    sameJsonContent(originalConfig, config) &&
    sameJsonContent(originalMeta, meta)
  ) {
    // JSON equivalence does not imply safe permissions: another writer may have
    // recreated both files with world-readable modes. Avoid rewriting bytes or
    // creating backups, but restore the confidentiality invariant before return.
    assertRegularFile(configPath);
    assertRegularFile(metaPath);
    harden(configPath);
    harden(metaPath);
    return { status: "unchanged", models };
  }
  const atomicWrite =
    fileIO?.atomicWrite ??
    ((path, content) => writeProtectedAtomic(path, content, harden));
  mkdirSync(library, { recursive: true, mode: 0o700 });
  for (const [path, previous] of [
    [configPath, originalConfig],
    [metaPath, originalMetaBytes],
  ] as const) {
    if (previous === null) continue;
    const digest = createHash("sha256")
      .update(previous)
      .digest("hex")
      .slice(0, 16);
    const backup = `${path}.before-sync-${digest}.bak`;
    assertRegularFile(backup);
    if (existsSync(backup)) {
      if (!readFileSync(backup).equals(previous))
        throw new DesktopSyncError(
          "Claude Desktop sync backup conflicts with existing data",
        );
      harden(backup);
    } else {
      writeProtectedFile(backup, previous, harden);
    }
    pruneSyncBackups(path, backup);
  }
  atomicWrite(configPath, configText);
  let writtenConfig: Stats | null = null;
  let metaConflict = false;
  try {
    writtenConfig = lstatSync(configPath);
    // Re-check right before the commit: the backup and hardening I/O above leaves a window in which
    // Desktop may have rewritten _meta.json. Never overwrite a concurrent change.
    assertRegularFile(metaPath);
    if (
      !sameNullableBytes(
        existsSync(metaPath) ? readFileSync(metaPath) : null,
        originalMetaBytes,
      )
    ) {
      metaConflict = true;
      throw new DesktopSyncError("Claude Desktop library changed during sync");
    }
    atomicWrite(metaPath, metaText);
  } catch {
    try {
      assertRegularFile(configPath);
      const current = lstatSync(configPath);
      if (
        writtenConfig === null ||
        current.dev !== writtenConfig.dev ||
        current.ino !== writtenConfig.ino ||
        !readFileSync(configPath).equals(Buffer.from(configText))
      )
        throw new Error("Configuration changed during rollback");
      if (originalConfig !== null) atomicWrite(configPath, originalConfig);
      else unlinkSync(configPath);
    } catch {
      throw new DesktopSyncError(
        "Claude Desktop metadata update failed and configuration rollback failed; protected backups are available",
      );
    }
    throw new DesktopSyncError(
      metaConflict
        ? "Claude Desktop library changed during sync; configuration was rolled back, retry without closing any client"
        : "Claude Desktop metadata update failed; configuration was rolled back",
    );
  }
  return { status: "synced", models };
}
