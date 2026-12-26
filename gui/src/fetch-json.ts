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

function defaultHttpFallback(
  res: Pick<Response, "status" | "statusText">,
): string {
  const statusText =
    typeof res.statusText === "string" ? res.statusText.trim() : "";
  return statusText ? `HTTP ${res.status} ${statusText}` : `HTTP ${res.status}`;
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
    try {
      const errBody = (await res.json()) as {
        error?: unknown;
        message?: unknown;
      };
      message = errorMessageFromBody(errBody, resolvedFallback);
    } catch {
      // non-JSON error bodies keep the fallback message
    }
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
