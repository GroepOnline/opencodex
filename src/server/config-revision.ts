import { createHash } from "node:crypto";
import { canonicalJsonString } from "../lib/canonical-json";
import type { OcxConfig } from "../types";
import { safeConfigDTO } from "./auth-cors";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function currentSafeConfigRevisionForDTO(dto: unknown): string {
  return sha256Hex(canonicalJsonString(dto));
}

/** Current canonical revision token for the safe config DTO. */
export function safeConfigRevision(config: OcxConfig): string {
  return currentSafeConfigRevisionForDTO(safeConfigDTO(config, false));
}

/**
 * Pre-consolidation serialization used only to recognize editor baseline
 * tokens issued before canonical JSON matching `JSON.stringify` landed.
 * It intentionally preserves the legacy `undefined` interpolation behavior;
 * do not use it for newly issued revision tokens.
 */
function legacyCanonicalJson(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return `[${value.map((item) => legacyCanonicalJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map(
        (key) => `${JSON.stringify(key)}:${legacyCanonicalJson(record[key])}`,
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function legacySafeConfigRevisionForDTO(dto: unknown): string {
  const serialized = legacyCanonicalJson(dto);
  if (serialized === undefined) {
    throw new Error("legacy config revision serialization was undefined");
  }
  return sha256Hex(serialized);
}

export function legacySafeConfigRevision(config: OcxConfig): string {
  return legacySafeConfigRevisionForDTO(safeConfigDTO(config, false));
}

/** Accept a current revision token plus the exact legacy spelling of the same DTO. */
export function safeConfigRevisionMatches(
  config: OcxConfig,
  revision: string,
): boolean {
  const dto = safeConfigDTO(config, false);
  return (
    revision === currentSafeConfigRevisionForDTO(dto) ||
    revision === legacySafeConfigRevisionForDTO(dto)
  );
}
