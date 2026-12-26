import type { OcxApiKeyEntry } from "../api-key-types";
import { readJsonRequestBody } from "./request-decompress";

export interface ApiKeyPolicyPatch {
  allowedModels?: string[] | null;
  expiresAt?: string | null;
  budgetUsd?: number | null;
  rpmLimit?: number | null;
}

export type ApiKeyPolicyValidationResult =
  { ok: true; patch: ApiKeyPolicyPatch } | { ok: false; error: string };

const ISO_8601_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function validateAllowedModels(
  raw: unknown,
  allowNullClear: boolean,
):
  | { ok: true; value: string[] | null | undefined }
  | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) {
    if (allowNullClear) return { ok: true, value: null };
    return {
      ok: false,
      error: "allowedModels must be an array of non-empty model strings",
    };
  }
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error: "allowedModels must be an array of non-empty model strings",
    };
  }
  if (raw.length === 0) {
    return {
      ok: false,
      error: "allowedModels must contain at least one non-empty model string",
    };
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) {
      return {
        ok: false,
        error: "allowedModels entries must be non-empty strings",
      };
    }
    const trimmed = item.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return { ok: true, value: normalized };
}

function validateExpiresAt(
  raw: unknown,
  allowNullClear: boolean,
):
  | { ok: true; value: string | null | undefined }
  | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) {
    if (allowNullClear) return { ok: true, value: null };
    return { ok: false, error: "expiresAt must be a valid ISO-8601 timestamp" };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "expiresAt must be a valid ISO-8601 timestamp" };
  }
  const trimmed = raw.trim();
  if (!trimmed || !ISO_8601_TIMESTAMP_RE.test(trimmed)) {
    return { ok: false, error: "expiresAt must be a valid ISO-8601 timestamp" };
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    return { ok: false, error: "expiresAt must be a valid ISO-8601 timestamp" };
  }
  return { ok: true, value: new Date(parsedMs).toISOString() };
}

function validateBudgetUsd(
  raw: unknown,
  allowNullClear: boolean,
):
  | { ok: true; value: number | null | undefined }
  | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) {
    if (allowNullClear) return { ok: true, value: null };
    return { ok: false, error: "budgetUsd must be a positive number" };
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return { ok: false, error: "budgetUsd must be a positive number" };
  }
  return { ok: true, value: raw };
}

function validateRpmLimit(
  raw: unknown,
  allowNullClear: boolean,
):
  | { ok: true; value: number | null | undefined }
  | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) {
    if (allowNullClear) return { ok: true, value: null };
    return { ok: false, error: "rpmLimit must be a positive integer" };
  }
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw <= 0
  ) {
    return { ok: false, error: "rpmLimit must be a positive integer" };
  }
  return { ok: true, value: raw };
}

export function validateApiKeyPolicyInput(
  input: Record<string, unknown>,
  options: { allowNullClear?: boolean } = {},
): ApiKeyPolicyValidationResult {
  const allowNullClear = options.allowNullClear === true;
  const modelsRes = validateAllowedModels(input.allowedModels, allowNullClear);
  if (!modelsRes.ok) return modelsRes;
  const expiresRes = validateExpiresAt(input.expiresAt, allowNullClear);
  if (!expiresRes.ok) return expiresRes;
  const budgetRes = validateBudgetUsd(input.budgetUsd, allowNullClear);
  if (!budgetRes.ok) return budgetRes;
  const rpmRes = validateRpmLimit(input.rpmLimit, allowNullClear);
  if (!rpmRes.ok) return rpmRes;

  const patch: ApiKeyPolicyPatch = {};
  if (modelsRes.value !== undefined) patch.allowedModels = modelsRes.value;
  if (expiresRes.value !== undefined) patch.expiresAt = expiresRes.value;
  if (budgetRes.value !== undefined) patch.budgetUsd = budgetRes.value;
  if (rpmRes.value !== undefined) patch.rpmLimit = rpmRes.value;
  return { ok: true, patch };
}

export function applyApiKeyPolicyPatch(
  entry: OcxApiKeyEntry,
  patch: ApiKeyPolicyPatch,
): OcxApiKeyEntry {
  const next: OcxApiKeyEntry = { ...entry };
  if (patch.allowedModels === null) delete next.allowedModels;
  else if (patch.allowedModels !== undefined) {
    next.allowedModels = [...patch.allowedModels];
  }
  if (patch.expiresAt === null) delete next.expiresAt;
  else if (patch.expiresAt !== undefined) next.expiresAt = patch.expiresAt;
  if (patch.budgetUsd === null) delete next.budgetUsd;
  else if (patch.budgetUsd !== undefined) next.budgetUsd = patch.budgetUsd;
  if (patch.rpmLimit === null) delete next.rpmLimit;
  else if (patch.rpmLimit !== undefined) next.rpmLimit = patch.rpmLimit;
  return next;
}

export function isApiKeyExpired(
  entry: Pick<OcxApiKeyEntry, "expiresAt">,
  now = Date.now(),
): boolean {
  if (!entry.expiresAt) return false;
  const ms = Date.parse(entry.expiresAt);
  return Number.isFinite(ms) && now >= ms;
}

export function isModelAllowedForApiKey(
  entry: Pick<OcxApiKeyEntry, "allowedModels"> | undefined,
  model: string,
): boolean {
  if (!entry?.allowedModels || entry.allowedModels.length === 0) return true;
  const trimmed = model.trim();
  if (!trimmed) return false;
  return entry.allowedModels.includes(trimmed);
}

export function expiredApiKeyResponse(
  format: "openai" | "anthropic" = "openai",
): Response {
  const message = "API key has expired";
  const body =
    format === "anthropic"
      ? {
          type: "error",
          error: {
            type: "authentication_error",
            code: "api_key_expired",
            message,
          },
        }
      : {
          error: {
            type: "authentication_error",
            code: "api_key_expired",
            message,
          },
        };
  return new Response(JSON.stringify(body), {
    status: 401,
    headers: { "Content-Type": "application/json" },
  });
}

export function modelNotAllowedResponse(
  model: string,
  format: "openai" | "anthropic" = "openai",
): Response {
  const message = `Model '${model}' is not allowed for this API key`;
  const body =
    format === "anthropic"
      ? {
          type: "error",
          error: {
            type: "permission_error",
            code: "model_not_allowed",
            message,
          },
        }
      : {
          error: {
            type: "permission_error",
            code: "model_not_allowed",
            message,
          },
        };
  return new Response(JSON.stringify(body), {
    status: 403,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Checks `allowedModels` against the JSON request body's `model` field before caching or routing.
 * No-op (zero body read) when the request has no `allowedModels` policy.
 */
export async function enforceApiKeyModelPolicy(
  req: Request,
  apiKey: OcxApiKeyEntry | undefined,
  format: "openai" | "anthropic" = "openai",
): Promise<Response | null> {
  if (!apiKey?.allowedModels || apiKey.allowedModels.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = await readJsonRequestBody(req.clone());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const model = (parsed as Record<string, unknown>).model;
  if (typeof model !== "string" || !model.trim()) return null;
  if (!isModelAllowedForApiKey(apiKey, model)) {
    return modelNotAllowedResponse(model.trim(), format);
  }
  return null;
}
