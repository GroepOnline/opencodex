import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  getCodexAccountCredentialFromSnapshot,
  loadCodexAccountRecordSnapshot,
} from "./account-store";
import { loadConfig } from "../config";
import { resolveCodexHomeDir } from "./home";
import { extractAccountId } from "../oauth/chatgpt";
import { isSelectableCodexPoolAccount } from "./account-id";

export interface CodexTokens {
  access_token: string;
  account_id: string;
  id_token?: string;
}

/**
 * Why a read *outcome* and not just `Tokens | null`: callers need to tell a real sign-out apart
 * from a transient read failure. A single null collapsed "file absent", "malformed JSON", and
 * "read error" into one answer, so a half-written `auth.json` looked exactly like a logout and
 * callers destroyed healthy cached account state because of it.
 */
export type CodexTokenReadResult =
  | { status: "ok"; tokens: CodexTokens }
  | { status: "missing" | "invalid" | "unreadable" };

interface CodexTokensStatFingerprint {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface CodexTokensCacheEntry {
  path: string;
  fingerprint: CodexTokensStatFingerprint;
  result: { status: "ok"; tokens: CodexTokens } | { status: "invalid" };
}

let codexTokensCache: CodexTokensCacheEntry | null = null;

function hasErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function readCodexTokensStatFingerprint(
  path: string,
): CodexTokensStatFingerprint | null {
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
    };
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR"))
      return null;
    throw error;
  }
}

function sameCodexTokensStatFingerprint(
  a: CodexTokensStatFingerprint,
  b: CodexTokensStatFingerprint,
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

function cloneCodexTokenReadResult(
  result: { status: "ok"; tokens: CodexTokens } | { status: "invalid" },
): CodexTokenReadResult {
  if (result.status === "ok") {
    return { status: "ok", tokens: { ...result.tokens } };
  }
  return { status: "invalid" };
}

/**
 * Reads the Codex CLI credential file and classifies the outcome. Uses a stat-fingerprint cache
 * on `~/.codex/auth.json` so repeated `__main__` usability checks avoid synchronous disk reads
 * while immediately observing external edits, replacements, or deletions.
 * Never returns or logs the raw error or any token material.
 */
export function readCodexTokensResult(): CodexTokenReadResult {
  const path = join(resolveCodexHomeDir(), "auth.json");
  let current: CodexTokensStatFingerprint | null;
  try {
    current = readCodexTokensStatFingerprint(path);
  } catch {
    codexTokensCache = null;
    return { status: "unreadable" };
  }
  if (!current) {
    codexTokensCache = null;
    return { status: "missing" };
  }
  if (
    codexTokensCache &&
    codexTokensCache.path === path &&
    sameCodexTokensStatFingerprint(codexTokensCache.fingerprint, current)
  ) {
    return cloneCodexTokenReadResult(codexTokensCache.result);
  }

  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (error) {
    codexTokensCache = null;
    return { status: hasErrnoCode(error, "ENOENT") ? "missing" : "unreadable" };
  }
  try {
    const j = JSON.parse(raw) as {
      tokens?: {
        access_token?: string;
        account_id?: string;
        id_token?: string;
      };
    };
    if (!j?.tokens?.access_token) {
      codexTokensCache = {
        path,
        fingerprint: current,
        result: { status: "invalid" },
      };
      return { status: "invalid" };
    }
    const parsed: { status: "ok"; tokens: CodexTokens } = {
      status: "ok",
      tokens: {
        access_token: j.tokens.access_token,
        account_id: j.tokens.account_id ?? "",
        id_token: j.tokens.id_token,
      },
    };
    codexTokensCache = { path, fingerprint: current, result: parsed };
    return cloneCodexTokenReadResult(parsed);
  } catch {
    codexTokensCache = {
      path,
      fingerprint: current,
      result: { status: "invalid" },
    };
    return { status: "invalid" };
  }
}

/**
 * Compatibility wrapper: any usable-token check keeps the original null contract, which keeps
 * request routing fail-closed. Only callers that must distinguish the failure reason should use
 * `readCodexTokensResult()`.
 */
export function readCodexTokens(): CodexTokens | null {
  const result = readCodexTokensResult();
  return result.status === "ok" ? result.tokens : null;
}

export function getMainChatgptAccountId(): string | null {
  const tokens = readCodexTokens();
  if (!tokens) return null;
  return (
    extractAccountId(tokens.id_token, tokens.access_token) ??
    (tokens.account_id || null)
  );
}

function normalizedEmail(email: string | undefined | null): string | null {
  const trimmed = email?.trim().toLowerCase();
  return trimmed || null;
}

function isWorkspacePlan(plan: string | undefined | null): boolean {
  return !!plan && /team|business|enterprise|workspace|edu/i.test(plan);
}

// Main login and managed pool accounts are separate duplicate buckets.
// Inside the pool, personal and workspace subscriptions are also separate buckets.
// Within each pool bucket, keep the original ChatGPT account id + email collision guard.
export function checkAccountIdCollisionInAccounts(
  accounts:
    | readonly {
        id: string;
        email?: string | null;
        plan?: string | null;
        isMain: boolean;
      }[]
    | undefined,
  chatgptAccountId: string,
  email?: string | null,
  plan?: string | null,
  excludeAccountId?: string | null,
): { collision: true; reason: string } | { collision: false } {
  const candidateEmail = normalizedEmail(email);
  const candidateWorkspace = isWorkspacePlan(plan);
  const poolAccounts = accounts ?? [];
  const candidatePlanKnown = typeof plan === "string" && plan.trim() !== "";
  const snapshot =
    poolAccounts.length > 0 ? loadCodexAccountRecordSnapshot() : null;
  for (const account of poolAccounts) {
    if (excludeAccountId && account.id === excludeAccountId) continue;
    if (!isSelectableCodexPoolAccount(account)) continue;
    const accountPlanKnown =
      typeof account.plan === "string" && account.plan.trim() !== "";
    if (
      candidatePlanKnown &&
      accountPlanKnown &&
      isWorkspacePlan(account.plan) !== candidateWorkspace
    )
      continue;
    const cred = snapshot
      ? getCodexAccountCredentialFromSnapshot(snapshot, account.id)
      : null;
    const poolEmail = normalizedEmail(account.email);
    if (
      cred &&
      cred.chatgptAccountId === chatgptAccountId &&
      (!candidateEmail || !poolEmail || poolEmail === candidateEmail)
    ) {
      return {
        collision: true,
        reason: `Account is already in the pool (${account.id}).`,
      };
    }
  }
  return { collision: false };
}

export function checkAccountIdCollision(
  chatgptAccountId: string,
  email?: string | null,
  plan?: string | null,
  excludeAccountId?: string | null,
): { collision: true; reason: string } | { collision: false } {
  return checkAccountIdCollisionInAccounts(
    loadConfig().codexAccounts,
    chatgptAccountId,
    email,
    plan,
    excludeAccountId,
  );
}
