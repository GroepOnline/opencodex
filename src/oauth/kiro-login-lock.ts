import { homedir } from "node:os";
import { resolveKiroCliNativeSessionEntries } from "./kiro-credentials";
import { OAUTH_REFRESH_LOCK_WAIT_MS } from "./store";
import {
  createOAuthSqliteTransactionLock,
  type OAuthSqliteTransactionLockOptions,
} from "./sqlite-lock";

function nativeKiroHome(): string {
  if (process.platform === "win32") return homedir();
  return process.env.HOME?.trim() || homedir();
}

export function getKiroCliSessionTransactionLockPath(): string {
  const [entry] = resolveKiroCliNativeSessionEntries({
    env: process.env,
    platform: process.platform,
    home: nativeKiroHome(),
  });
  return `${entry.path}.opencodex-login-lock.sqlite3`;
}

/**
 * Serializes OCX logins around the shared user-level kiro-cli session resource.
 * This path deliberately follows the external CLI store, not OPENCODEX_HOME.
 */
export function createKiroCliSessionTransactionLock(
  overrides: Partial<OAuthSqliteTransactionLockOptions> = {},
) {
  return createOAuthSqliteTransactionLock({
    path: getKiroCliSessionTransactionLockPath(),
    waitTimeoutMs: OAUTH_REFRESH_LOCK_WAIT_MS,
    ...overrides,
  });
}
