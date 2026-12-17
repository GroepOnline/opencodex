import { Database } from "bun:sqlite";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { hardenSecretPathAsync } from "../lib/windows-secret-acl";

export interface OAuthSqliteTransactionLockOptions {
  path: string;
  waitTimeoutMs?: number;
  pollMinMs?: number;
  pollMaxMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

export class OAuthSqliteTransactionLockError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OAuthSqliteTransactionLockError";
  }
}

const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
const DEFAULT_POLL_MIN_MS = 15;
const DEFAULT_POLL_MAX_MS = 125;
const defaultSleep = (ms: number) => Bun.sleep(ms);

function sqliteBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    code?: unknown;
    errno?: unknown;
    message?: unknown;
  };
  if (candidate.code === "SQLITE_BUSY" || candidate.code === "SQLITE_LOCKED")
    return true;
  return (
    typeof candidate.message === "string" &&
    /database is locked|table is locked/i.test(candidate.message)
  );
}

/**
 * Kernel-mediated mutex backed by a SQLite write transaction.
 *
 * Unlike timestamp lockfiles this cannot be stale-taken while the owner is merely
 * suspended: the OS releases the transaction only when the owning process dies or
 * releases it, so contenders fail closed after the wait timeout instead of entering
 * a second critical section.
 */
export function createOAuthSqliteTransactionLock(
  options: OAuthSqliteTransactionLockOptions,
): {
  acquire(): Promise<{ release(): void }>;
} {
  const waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const pollMinMs = options.pollMinMs ?? DEFAULT_POLL_MIN_MS;
  const pollMaxMs = options.pollMaxMs ?? DEFAULT_POLL_MAX_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;

  return {
    async acquire() {
      mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
      // Create the lock database with private permissions atomically instead of
      // letting SQLite create it with the process umask and tightening it later.
      closeSync(openSync(options.path, "a", 0o600));
      try {
        await hardenSecretPathAsync(options.path, {
          required: true,
          timeoutMemoKey: options.path,
        });
      } catch (error) {
        throw new OAuthSqliteTransactionLockError(
          "Could not harden OAuth SQLite transaction lock permissions",
          { cause: error },
        );
      }
      const db = new Database(options.path);
      try {
        chmodSync(options.path, 0o600);
      } catch {
        // Permission hardening is best-effort on filesystems that do not support chmod.
      }
      db.exec("PRAGMA busy_timeout = 0");
      const deadline = now() + waitTimeoutMs;
      let schemaReady = false;
      for (;;) {
        try {
          if (!schemaReady) {
            db.exec(
              "CREATE TABLE IF NOT EXISTS opencodex_transaction_lock (id INTEGER PRIMARY KEY CHECK (id = 1))",
            );
            schemaReady = true;
          }
          db.exec("BEGIN IMMEDIATE");
          break;
        } catch (error) {
          if (!sqliteBusy(error)) {
            db.close();
            throw new OAuthSqliteTransactionLockError(
              `Could not initialize OAuth SQLite transaction lock at ${options.path}`,
              { cause: error },
            );
          }
          if (now() >= deadline) {
            db.close();
            throw new OAuthSqliteTransactionLockError(
              `Timed out waiting for OAuth SQLite transaction lock at ${options.path}`,
              { cause: error },
            );
          }
          const spread = Math.max(0, pollMaxMs - pollMinMs);
          await sleep(pollMinMs + Math.floor(random() * (spread + 1)));
        }
      }

      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          try {
            db.exec("ROLLBACK");
          } catch {
            // Closing the connection rolls back an open transaction; do not mask the
            // original critical-section result with a duplicate cleanup failure.
          }
          db.close();
        },
      };
    },
  };
}
