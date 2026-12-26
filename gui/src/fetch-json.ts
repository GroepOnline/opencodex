import { translateCached, type TFn, type TKey } from "./i18n/shared";
import { isManagementRole, type ManagementRole } from "./session-identity";

const ROLE_FALLBACK_LABELS: Record<ManagementRole, string> = {
  viewer: "Viewer",
  operator: "Operator",
  owner: "Owner",
};

export function roleLabelKey(role: ManagementRole): TKey {
  if (role === "viewer") return "rbac.role.viewer";
  if (role === "operator") return "rbac.role.operator";
  return "rbac.role.owner";
}

export function formatRoleLabel(role: ManagementRole, t?: TFn): string {
  const key = roleLabelKey(role);
  if (t) return t(key);
  return translateCached(key, undefined, ROLE_FALLBACK_LABELS[role]);
}

export function formatInsufficientRoleMessage(
  requiredRole: ManagementRole,
  role: ManagementRole | null,
  t?: TFn,
): string {
  const required = formatRoleLabel(requiredRole, t);
  if (role) {
    const current = formatRoleLabel(role, t);
    if (t) return t("rbac.insufficientRole", { required, current });
    return translateCached(
      "rbac.insufficientRole",
      { required, current },
      `Permission denied: requires ${required} role (your role is ${current}).`,
    );
  }
  if (t) return t("rbac.insufficientRoleUnknown", { required });
  return translateCached(
    "rbac.insufficientRoleUnknown",
    { required },
    `Permission denied: requires ${required} role.`,
  );
}

/** Structured error thrown when the management API returns HTTP 403 insufficient_role. */
export class InsufficientRoleError extends Error {
  readonly code = "insufficient_role" as const;
  readonly status = 403 as const;
  readonly requiredRole: ManagementRole;
  readonly role: ManagementRole | null;

  constructor(
    requiredRole: ManagementRole,
    role: ManagementRole | null,
    message?: string,
  ) {
    super(message ?? formatInsufficientRoleMessage(requiredRole, role));
    this.name = "InsufficientRoleError";
    this.requiredRole = requiredRole;
    this.role = role;
  }
}

export function isInsufficientRoleError(
  error: unknown,
): error is InsufficientRoleError {
  return error instanceof InsufficientRoleError;
}

export function parseInsufficientRoleBody(
  status: number,
  body: unknown,
): InsufficientRoleError | null {
  if (status !== 403 || !body || typeof body !== "object") return null;
  const record = body as {
    code?: unknown;
    requiredRole?: unknown;
    role?: unknown;
  };
  if (record.code !== "insufficient_role") return null;
  if (!isManagementRole(record.requiredRole)) return null;
  const actualRole = isManagementRole(record.role) ? record.role : null;
  return new InsufficientRoleError(record.requiredRole, actualRole);
}

/**
 * Inspects a non-OK Response for an HTTP 403 `insufficient_role` payload.
 * Returns the structured error when present, otherwise null.
 */
export async function readInsufficientRoleError(
  res: Response,
): Promise<InsufficientRoleError | null> {
  if (res.status !== 403) return null;
  try {
    const reader = typeof res.clone === "function" ? res.clone() : res;
    const body = await reader.json();
    return parseInsufficientRoleBody(res.status, body);
  } catch {
    return null;
  }
}

/**
 * Formats an error caught in a mutation handler: preserves localized 403
 * insufficient_role details instead of masking them behind a generic fallback.
 */
export function resolveMutationErrorMessage(
  error: unknown,
  fallback: string,
  t?: TFn,
): string {
  if (isInsufficientRoleError(error)) {
    return formatInsufficientRoleMessage(error.requiredRole, error.role, t);
  }
  return extractErrorMessage(error, fallback);
}

/**
 * Reads an error message from a non-OK Response, decoding HTTP 403
 * `insufficient_role` payloads into a localized permission message first.
 */
export async function readResponseErrorMessage(
  res: Response,
  fallback: string,
  t?: TFn,
): Promise<string> {
  try {
    const body = (await res.json()) as {
      error?: unknown;
      message?: unknown;
      code?: unknown;
      requiredRole?: unknown;
      role?: unknown;
    };
    const roleErr = parseInsufficientRoleBody(res.status, body);
    if (roleErr) {
      return formatInsufficientRoleMessage(
        roleErr.requiredRole,
        roleErr.role,
        t,
      );
    }
    return errorMessageFromBody(body, fallback);
  } catch {
    return fallback;
  }
}

/**
 * Helpers that check Response status before consuming the body.
 * Satisfies react-doctor `no-fetch-response-used-without-status-check`
 * (`fetch` resolves on HTTP 4xx/5xx).
 */

/** Parse an OK response body; 204 / empty bodies yield `undefined`. */
async function readJsonBody<T>(res: Response): Promise<T | undefined> {
  if (res.status === 204) return undefined;
  // Prefer text() so empty OK bodies are detectable. Fall back to json() for
  // Response-like test doubles that only implement json().
  if (typeof res.text === "function") {
    const text = await res.text();
    if (!text.trim()) return undefined;
    return JSON.parse(text) as T;
  }
  return (await res.json()) as T;
}

function errorMessageFromBody(
  errBody: { error?: unknown; message?: unknown },
  fallback: string,
): string {
  if (typeof errBody.error === "string" && errBody.error.trim())
    return errBody.error.trim();
  // Some management routes (e.g. Grok apply orphan repair) put the actionable
  // copy in `message` rather than `error`.
  if (typeof errBody.message === "string" && errBody.message.trim())
    return errBody.message.trim();
  return fallback;
}

function defaultHttpFallback(
  res: Pick<Response, "status" | "statusText">,
): string {
  const statusText =
    typeof res.statusText === "string" ? res.statusText.trim() : "";
  return statusText ? `HTTP ${res.status} ${statusText}` : `HTTP ${res.status}`;
}

const SECRET_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bocx_[A-Za-z0-9_-]{4,}/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
];

/**
 * Extract a concise, user-safe diagnostic line from a thrown error or string.
 * Strips raw multiline stack traces and redacts obvious credential tokens.
 */
export function extractErrorMessage(error: unknown, fallback = ""): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const firstLine =
    raw
      .split(/\r\n|[\n\r\u2028\u2029]/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  if (!firstLine) return fallback;
  let sanitized = firstLine;
  for (const pattern of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[redacted]");
  }
  const trimmed = sanitized.trim();
  if (!trimmed) return fallback;
  return trimmed.length > 240 ? `${trimmed.slice(0, 237)}...` : trimmed;
}

export async function readJsonOrThrow<T>(
  res: Response,
  fallbackMessage?: string,
): Promise<T | undefined> {
  if (!res.ok) {
    const resolvedFallback = fallbackMessage ?? defaultHttpFallback(res);
    let message = resolvedFallback;
    let roleError: InsufficientRoleError | null = null;
    try {
      const errBody = (await res.json()) as {
        error?: unknown;
        message?: unknown;
        code?: unknown;
        requiredRole?: unknown;
        role?: unknown;
      };
      roleError = parseInsufficientRoleBody(res.status, errBody);
      if (!roleError) {
        message = errorMessageFromBody(errBody, resolvedFallback);
      }
    } catch {
      // non-JSON error bodies keep the fallback message
    }
    if (roleError) throw roleError;
    throw new Error(extractErrorMessage(message, resolvedFallback));
  }
  return readJsonBody<T>(res);
}

export async function readJsonIfOk<T>(
  res: Response,
): Promise<T | null | undefined> {
  if (!res.ok) return null;
  try {
    return await readJsonBody<T>(res);
  } catch {
    // Malformed / non-JSON OK bodies must not throw — callers treat null as "no usable payload".
    return null;
  }
}
