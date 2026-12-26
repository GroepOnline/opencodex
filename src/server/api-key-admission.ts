import { timingSafeEqual } from "node:crypto";
import type { OcxApiKeyEntry } from "../api-key-types";
import type { OcxConfig } from "../types";
import { expiredApiKeyResponse, isApiKeyExpired } from "./api-key-policy";

export function secretEquals(
  actual: string,
  expected: string | undefined,
): boolean {
  if (!expected) return false;
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    timingSafeEqual(expectedBuf, expectedBuf);
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

export type ResolvedDataPlaneCredential =
  { kind: "master" } | { kind: "api_key"; entry: OcxApiKeyEntry };

/**
 * Resolves `token` against the configured master data-plane token and `config.apiKeys`
 * using constant-time comparison (`timingSafeEqual`).
 */
export function resolveDataPlaneAdmissionCredential(
  token: string,
  config: OcxConfig,
  masterToken: string | undefined,
): ResolvedDataPlaneCredential | null {
  const actual = token.trim();
  if (!actual) return null;
  if (secretEquals(actual, masterToken)) {
    return { kind: "master" };
  }
  for (const entry of config.apiKeys ?? []) {
    if (secretEquals(actual, entry.key)) {
      return { kind: "api_key", entry };
    }
  }
  return null;
}

export const resolveCred = resolveDataPlaneAdmissionCredential;

export function extractDataPlaneAdmissionToken(
  req: Request,
): string | undefined {
  return (
    req.headers.get("x-opencodex-api-key")?.trim() ||
    req.headers
      .get("authorization")
      ?.replace(/^Bearer\s+/i, "")
      .trim() ||
    req.headers.get("x-api-key")?.trim()
  );
}

export function extractResponsesAdmissionToken(
  req: Request,
): string | undefined {
  return (
    req.headers.get("x-opencodex-api-key")?.trim() ||
    req.headers
      .get("authorization")
      ?.replace(/^Bearer\s+/i, "")
      .trim()
  );
}

export type DataPlaneCredentialCheckResult =
  | { ok: true; credential: ResolvedDataPlaneCredential | null }
  | { ok: false; response: Response };

export function checkRequestDataPlaneCredential(
  req: Request,
  config: OcxConfig,
  mode: "responses" | "api" | "data-plane-admission" | "anthropic",
  missingAuthResponse: () => Response,
  masterToken: string | undefined,
  apiAuthRequired: boolean,
): DataPlaneCredentialCheckResult {
  const format = mode === "anthropic" ? "anthropic" : "openai";
  const presented =
    mode === "responses"
      ? extractResponsesAdmissionToken(req)
      : extractDataPlaneAdmissionToken(req);
  const resolved = presented
    ? resolveDataPlaneAdmissionCredential(presented, config, masterToken)
    : null;

  if (resolved?.kind === "api_key" && isApiKeyExpired(resolved.entry)) {
    return { ok: false, response: expiredApiKeyResponse(format) };
  }

  const mustAuthenticate = mode === "data-plane-admission" || apiAuthRequired;
  if (mustAuthenticate && !resolved) {
    return { ok: false, response: missingAuthResponse() };
  }

  return { ok: true, credential: resolved };
}

export function checkHasValidApiAuth(
  req: Request,
  config: OcxConfig,
  masterToken: string | undefined,
  apiAuthRequired: boolean,
): boolean {
  const presented = extractDataPlaneAdmissionToken(req);
  const resolved = presented
    ? resolveDataPlaneAdmissionCredential(presented, config, masterToken)
    : null;
  if (resolved?.kind === "api_key" && isApiKeyExpired(resolved.entry)) {
    return false;
  }
  if (!apiAuthRequired) return true;
  return resolved !== null;
}
