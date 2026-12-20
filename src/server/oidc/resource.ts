import { oidcResource, parseGroupsClaim } from "./config";

export type OidcResourceJwtPayload = {
  aud?: unknown;
  resource?: unknown;
  cg_plane?: unknown;
};

export function parseGroupsFromPayload(payload: {
  groups?: unknown;
  cg_groups?: unknown;
}): string[] | undefined | null {
  const standard = parseGroupsClaim(payload.groups);
  if (standard === null) return null;
  const cgGroups = parseGroupsClaim(payload.cg_groups);
  if (cgGroups === null) return null;
  if (standard === undefined && cgGroups === undefined) return undefined;
  return [...new Set([...(standard ?? []), ...(cgGroups ?? [])])];
}

function normalizeResourceUrl(value: string): string {
  const trimmed = value.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname === "/" && !parsed.search && !parsed.hash) {
      if (parsed.origin !== "null") return parsed.origin;
      if (parsed.host) return `${parsed.protocol}//${parsed.host}`;
    }
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

function resourceClaimMatches(
  claim: unknown,
  expectedResource: string,
): boolean {
  const expected = normalizeResourceUrl(expectedResource);
  if (typeof claim === "string") {
    return normalizeResourceUrl(claim) === expected;
  }
  if (Array.isArray(claim)) {
    return claim.some(
      (entry) =>
        typeof entry === "string" && normalizeResourceUrl(entry) === expected,
    );
  }
  return false;
}

function explicitOidcExpectedPlane(): string | null {
  const raw = Bun.env.OIDC_EXPECTED_PLANE?.trim();
  return raw || null;
}

export function cgPlaneValid(cgPlane: unknown): boolean {
  const explicit = explicitOidcExpectedPlane();
  if (cgPlane === undefined) return explicit === null;
  if (typeof cgPlane !== "string") return false;
  return cgPlane.trim() === (explicit ?? "internal");
}

export function jwtResourceValid(
  payload: OidcResourceJwtPayload,
  expectedResource: string | null,
  clientId: string,
): boolean {
  if (!cgPlaneValid(payload.cg_plane)) return false;
  if (!expectedResource) return true;
  if (
    payload.resource !== undefined &&
    !resourceClaimMatches(payload.resource, expectedResource)
  ) {
    return false;
  }
  if (Array.isArray(payload.aud)) {
    const hasExtraAud = payload.aud.some((entry) => entry !== clientId);
    if (hasExtraAud && !resourceClaimMatches(payload.aud, expectedResource)) {
      return false;
    }
  }
  return true;
}

export type LocalAccessTokenResourceCheck =
  "verified" | "mismatch" | "needs_introspection";

function decodeJwtPayload(token: string): OidcResourceJwtPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(
      Buffer.from(parts[1]!, "base64url").toString("utf8"),
    ) as OidcResourceJwtPayload;
  } catch {
    return null;
  }
}

export function checkAccessTokenResourceLocally(
  accessToken: string,
  expectedResource = oidcResource(),
): LocalAccessTokenResourceCheck {
  if (!expectedResource) return "verified";
  const payload = decodeJwtPayload(accessToken);
  if (!payload) return "needs_introspection";
  if (!cgPlaneValid(payload.cg_plane)) return "mismatch";
  if (payload.resource !== undefined) {
    return resourceClaimMatches(payload.resource, expectedResource)
      ? "verified"
      : "mismatch";
  }
  if (payload.aud !== undefined) {
    return resourceClaimMatches(payload.aud, expectedResource)
      ? "verified"
      : "mismatch";
  }
  return "needs_introspection";
}

export function introspectionResourceValid(
  result: { aud?: unknown; resource?: unknown },
  expectedResource: string | null,
): boolean {
  if (!expectedResource) return true;
  if (result.resource !== undefined) {
    return resourceClaimMatches(result.resource, expectedResource);
  }
  if (result.aud !== undefined) {
    return resourceClaimMatches(result.aud, expectedResource);
  }
  return false;
}

export function idTokenHasMatchingResource(
  idToken: string | undefined,
  expectedResource: string,
): boolean {
  if (!idToken) return false;
  const payload = decodeJwtPayload(idToken);
  if (!payload || !cgPlaneValid(payload.cg_plane)) return false;
  return (
    payload.resource !== undefined &&
    resourceClaimMatches(payload.resource, expectedResource)
  );
}

export function userinfoResourceValid(
  info: { aud?: unknown; resource?: unknown },
  expectedResource: string | null,
  requireResource: boolean,
): boolean {
  if (!expectedResource) return true;
  if (info.resource !== undefined) {
    return resourceClaimMatches(info.resource, expectedResource);
  }
  if (info.aud !== undefined) {
    return resourceClaimMatches(info.aud, expectedResource);
  }
  return !requireResource;
}
