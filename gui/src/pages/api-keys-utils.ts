import {
  externalModelFromAdminRow,
  type ExternalModelRow,
} from "../api-access-models";
import { extractErrorMessage, readJsonOrThrow } from "../fetch-json";

export interface ApiKeyEntry {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  allowedModels?: string[];
  expiresAt?: string;
  budgetUsd?: number;
  rpmLimit?: number;
  spentUsd?: number;
}

export interface ApiKeyPolicyDraft {
  allowedModels: string;
  expiresAt: string;
  budgetUsd: string;
  rpmLimit: string;
}

export interface ApiKeyPolicyPayload {
  allowedModels?: string[] | null;
  expiresAt?: string | null;
  budgetUsd?: number | null;
  rpmLimit?: number | null;
}

export const EMPTY_POLICY_DRAFT: ApiKeyPolicyDraft = {
  allowedModels: "",
  expiresAt: "",
  budgetUsd: "",
  rpmLimit: "",
};

export function policyDraftFromKey(entry: ApiKeyEntry): ApiKeyPolicyDraft {
  return {
    allowedModels: entry.allowedModels?.join(", ") ?? "",
    expiresAt: entry.expiresAt ?? "",
    budgetUsd: entry.budgetUsd !== undefined ? String(entry.budgetUsd) : "",
    rpmLimit: entry.rpmLimit !== undefined ? String(entry.rpmLimit) : "",
  };
}

export function buildPolicyPayload(
  draft: ApiKeyPolicyDraft,
  allowNullClear: boolean,
): { ok: true; payload: ApiKeyPolicyPayload } | { ok: false; error: string } {
  const payload: ApiKeyPolicyPayload = {};

  const modelsTrimmed = draft.allowedModels.trim();
  if (modelsTrimmed) {
    const models = modelsTrimmed
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (models.length === 0) {
      return {
        ok: false,
        error: "Allowed models must contain valid model IDs.",
      };
    }
    payload.allowedModels = models;
  } else if (allowNullClear) {
    payload.allowedModels = null;
  }

  const expiresTrimmed = draft.expiresAt.trim();
  if (expiresTrimmed) {
    const parsedMs = Date.parse(expiresTrimmed);
    if (!Number.isFinite(parsedMs)) {
      return {
        ok: false,
        error: "Expires at must be a valid ISO-8601 timestamp.",
      };
    }
    payload.expiresAt = new Date(parsedMs).toISOString();
  } else if (allowNullClear) {
    payload.expiresAt = null;
  }

  const budgetTrimmed = draft.budgetUsd.trim();
  if (budgetTrimmed) {
    const parsed = Number(budgetTrimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { ok: false, error: "Budget cap must be a positive number." };
    }
    payload.budgetUsd = parsed;
  } else if (allowNullClear) {
    payload.budgetUsd = null;
  }

  const rpmTrimmed = draft.rpmLimit.trim();
  if (rpmTrimmed) {
    const parsed = Number(rpmTrimmed);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
      return { ok: false, error: "RPM limit must be a positive whole number." };
    }
    payload.rpmLimit = parsed;
  } else if (allowNullClear) {
    payload.rpmLimit = null;
  }

  return { ok: true, payload };
}

export function isKeyExpired(entry: Pick<ApiKeyEntry, "expiresAt">): boolean {
  if (!entry.expiresAt) return false;
  const ms = Date.parse(entry.expiresAt);
  return Number.isFinite(ms) && Date.now() >= ms;
}

export function formatUsd(amount: number | undefined): string {
  const value =
    typeof amount === "number" && Number.isFinite(amount) ? amount : 0;
  if (value > 0 && value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

export interface ApiEndpointInfo {
  baseUrl: string;
  responses: string;
  chatCompletions: string;
  messages: string;
  models: string;
}

export type ModelTestState = "idle" | "testing" | "ok" | "error";

export const DEFAULT_ENDPOINTS: ApiEndpointInfo = {
  baseUrl: "http://127.0.0.1:10100/v1",
  responses: "http://127.0.0.1:10100/v1/responses",
  chatCompletions: "http://127.0.0.1:10100/v1/chat/completions",
  messages: "http://127.0.0.1:10100/v1/messages",
  models: "http://127.0.0.1:10100/v1/models",
};

export function deriveApiEndpoints(endpoint: string): ApiEndpointInfo {
  const responses = endpoint || DEFAULT_ENDPOINTS.responses;
  const match = responses.match(/^(.*)\/v1\/responses\/?$/);
  const baseUrl = match
    ? `${match[1]}/v1`
    : responses.replace(/\/responses\/?$/, "");
  return {
    baseUrl,
    responses,
    chatCompletions: `${baseUrl}/chat/completions`,
    messages: `${baseUrl}/messages`,
    models: `${baseUrl}/models`,
  };
}

export function formatCreatedDate(iso: string, localeTag?: string): string {
  return new Date(iso).toLocaleDateString(localeTag);
}

/** Management catalog fallback: session-authenticated, filtered to callable rows. */
export async function fetchAdminModelRows(
  apiBase: string,
): Promise<{ rows: ExternalModelRow[] | null; error: string | null }> {
  try {
    const res = await fetch(`${apiBase}/api/models`);
    const data = await readJsonOrThrow<unknown>(res);
    if (!Array.isArray(data)) return { rows: null, error: null };
    return {
      rows: data
        .map((row) => externalModelFromAdminRow(row))
        .filter((row): row is ExternalModelRow => row !== null),
      error: null,
    };
  } catch (error) {
    return { rows: null, error: extractErrorMessage(error) || null };
  }
}
