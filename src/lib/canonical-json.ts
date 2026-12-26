/**
 * Deterministic canonical JSON serialization with UTF-16 code-unit object-key sorting.
 *
 * - Object keys are sorted by UTF-16 code unit (`Object.keys(value).sort()`).
 * - Array order is preserved; unsupported array items and non-finite numbers serialize as `"null"`.
 * - Object properties whose serialized value is `undefined` are omitted (matching `JSON.stringify`).
 * - Object `toJSON` methods are honored before key traversal (matching `JSON.stringify`).
 * - `"__proto__"` is preserved as ordinary data without mutating object prototypes.
 * - Circular references throw a `TypeError` (never swallowed).
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function serializeCanonicalJson(
  value: unknown,
  seen: Set<object>,
  key = "",
): string | undefined {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new TypeError("Converting circular structure to JSON");
    }
    seen.add(value);
    try {
      const items: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        items.push(
          serializeCanonicalJson(value[index], seen, String(index)) ?? "null",
        );
      }
      return "[" + items.join(",") + "]";
    } finally {
      seen.delete(value);
    }
  }
  if (isRecord(value)) {
    if (seen.has(value)) {
      throw new TypeError("Converting circular structure to JSON");
    }
    seen.add(value);
    try {
      const toJSON = (value as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === "function") {
        return serializeCanonicalJson(toJSON.call(value, key), seen, key);
      }
      if (
        value instanceof Number ||
        value instanceof String ||
        value instanceof Boolean
      ) {
        return serializeCanonicalJson(value.valueOf(), seen, key);
      }
      const fields: string[] = [];
      for (const childKey of Object.keys(value).sort()) {
        const child = serializeCanonicalJson(value[childKey], seen, childKey);
        if (child === undefined) continue;
        fields.push(JSON.stringify(childKey) + ":" + child);
      }
      return "{" + fields.join(",") + "}";
    } finally {
      seen.delete(value);
    }
  }
  if (typeof value === "number" && !Number.isFinite(value)) return "null";
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return JSON.stringify(value);
  }
  return undefined;
}

/**
 * Serialize JSON-compatible input with stable UTF-16 object-key ordering.
 * Returns `undefined` for top-level unsupported values (e.g., `undefined`, functions, symbols).
 */
export function canonicalJson(value: unknown): string | undefined {
  return serializeCanonicalJson(value, new Set<object>());
}

/**
 * Serialize JSON-compatible input with stable UTF-16 object-key ordering,
 * falling back to `"null"` for top-level unsupported values so callers always receive valid JSON.
 */
export function canonicalJsonString(value: unknown): string {
  return canonicalJson(value) ?? "null";
}
