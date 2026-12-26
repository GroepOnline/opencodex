import { rateLimitFingerprinter, type RateLimitPrincipal } from "../ratelimit";
import type { OcxConfig } from "../types";
import { extractDataPlaneAdmissionToken } from "./api-key-admission";
import { resolveDataPlaneAdmissionCredential } from "./auth-cors";

export interface ResolvedDataPlaneRateLimit {
  principal: RateLimitPrincipal;
  rpmLimit?: number;
}

/**
 * Resolve an opaque limiter principal (and optional per-key `rpmLimit` override)
 * without letting unvalidated credentials mint buckets. Raw credentials remain
 * inside the auth boundary; Origin and forwarded-address headers are never identity inputs.
 */
export function resolveDataPlaneRateLimitIdentity(
  req: Request,
  config: OcxConfig,
  remoteAddress: string | null | undefined,
): ResolvedDataPlaneRateLimit {
  const presented = extractDataPlaneAdmissionToken(req);
  if (presented) {
    const credential = resolveDataPlaneAdmissionCredential(presented, config);
    if (credential) {
      return {
        principal: rateLimitFingerprinter.admissionKey(presented),
        ...(credential.kind === "api_key" &&
        credential.entry.rpmLimit !== undefined
          ? { rpmLimit: credential.entry.rpmLimit }
          : {}),
      };
    }
  }
  const address = remoteAddress?.trim();
  if (address) {
    return { principal: rateLimitFingerprinter.remoteAddress(address) };
  }
  return { principal: rateLimitFingerprinter.anonymous() };
}

export function resolveDataPlaneRateLimitPrincipal(
  req: Request,
  config: OcxConfig,
  remoteAddress: string | null | undefined,
): RateLimitPrincipal {
  return resolveDataPlaneRateLimitIdentity(req, config, remoteAddress)
    .principal;
}
