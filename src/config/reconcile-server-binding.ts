import type { OcxConfig } from "../types";

export type PersistedServerBinding = Pick<OcxConfig, "port" | "hostname">;

/**
 * Read only schema-valid binding fields from the literal file. Missing fields mean
 * their schema defaults; malformed fields keep the last known persisted value.
 */
export function readPersistedServerBinding(
  raw: Record<string, unknown>,
  baseline: PersistedServerBinding,
): PersistedServerBinding {
  const port =
    raw.port === undefined
      ? 10100
      : typeof raw.port === "number" &&
          Number.isInteger(raw.port) &&
          raw.port >= 0 &&
          raw.port <= 65535
        ? raw.port
        : baseline.port;
  const hostname =
    raw.hostname === undefined
      ? undefined
      : typeof raw.hostname === "string"
        ? raw.hostname
        : baseline.hostname;
  return { port, ...(hostname !== undefined ? { hostname } : {}) };
}
