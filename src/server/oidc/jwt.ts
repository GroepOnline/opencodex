import {
  oidcAllowedGroups,
  readOidcRolePolicy,
  resolveOidcRoleFromGroups,
} from "../management-rbac";
import {
  DEFAULT_RETRY_AFTER_SECONDS,
  groupsSatisfyRequirement,
  issuerEquals,
  oidcClientId,
  oidcIssuer,
  oidcResource,
  type OidcIdentity,
  type OidcVerificationResult,
} from "./config";
import { isTransientOidcError, loadDiscovery, loadJwks } from "./discovery";
import { jwtResourceValid, parseGroupsFromPayload } from "./resource";

export function decodeJwtPart(part: string): unknown {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

export function idTokenExpSeconds(token: string): number | undefined {
  try {
    const payload = decodeJwtPart(token.split(".")[1] ?? "") as {
      exp?: number;
    };
    return typeof payload.exp === "number" ? payload.exp : undefined;
  } catch {
    return undefined;
  }
}

export function parseAccessTokenExpiresAt(
  tokenResponse: {
    expires_in?: unknown;
    access_token?: unknown;
  },
  idToken: string | undefined,
  now: number,
): number | undefined {
  if (
    typeof tokenResponse.expires_in === "number" &&
    Number.isFinite(tokenResponse.expires_in) &&
    tokenResponse.expires_in > 0
  ) {
    return now + Math.floor(tokenResponse.expires_in * 1000);
  }
  if (typeof tokenResponse.access_token === "string") {
    const accessExp = idTokenExpSeconds(tokenResponse.access_token);
    if (accessExp !== undefined) return accessExp * 1000;
  }
  if (idToken) {
    const idExp = idTokenExpSeconds(idToken);
    if (idExp !== undefined) return idExp * 1000;
  }
  return undefined;
}

function audMatches(claim: unknown, expected: string): boolean {
  if (typeof claim === "string") return claim === expected;
  if (Array.isArray(claim)) return claim.some((entry) => entry === expected);
  return false;
}

function identityFromPayload(
  payload: {
    email?: unknown;
    preferred_username?: unknown;
    sub?: unknown;
    groups?: unknown;
    cg_groups?: unknown;
  },
  options?: { fallbackEmail?: string },
): OidcIdentity | null {
  const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!sub) return null;
  const payloadEmail =
    typeof payload.email === "string" ? payload.email.trim() : "";
  const preferredUsername =
    typeof payload.preferred_username === "string"
      ? payload.preferred_username.trim()
      : "";
  const fallbackEmail = options?.fallbackEmail?.trim() ?? "";
  const emailRaw = payloadEmail || fallbackEmail || preferredUsername;
  if (!emailRaw) return null;
  const groups = parseGroupsFromPayload(payload);
  if (groups === null) return null;
  return {
    email: emailRaw.toLowerCase(),
    sub,
    ...(groups !== undefined ? { groups } : {}),
  };
}

type OidcJwtHeader = { alg?: string; kid?: string };
type OidcJwtPayload = {
  aud?: unknown;
  resource?: unknown;
  cg_plane?: unknown;
  iss?: string;
  exp?: number;
  iat?: number;
  nbf?: number;
  azp?: string;
  nonce?: string;
  email?: unknown;
  preferred_username?: unknown;
  sub?: unknown;
  groups?: unknown;
  cg_groups?: unknown;
};

function parseOidcJwt(token: string): {
  headerB64: string;
  payloadB64: string;
  signatureB64: string;
  header: OidcJwtHeader;
  payload: OidcJwtPayload;
} | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts;
  try {
    return {
      headerB64,
      payloadB64,
      signatureB64,
      header: decodeJwtPart(headerB64) as OidcJwtHeader,
      payload: decodeJwtPart(payloadB64) as OidcJwtPayload,
    };
  } catch {
    return null;
  }
}

function oidcClaimsMatch(
  payload: OidcJwtPayload,
  issuer: string,
  clientId: string,
  expectedNonce?: string,
): boolean {
  if (
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    payload.exp * 1000 <= Date.now()
  ) {
    return false;
  }
  if (
    typeof payload.iat !== "number" ||
    !Number.isFinite(payload.iat) ||
    payload.iat * 1000 > Date.now() + 30_000
  ) {
    return false;
  }
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== "number" ||
      !Number.isFinite(payload.nbf) ||
      payload.nbf * 1000 > Date.now())
  ) {
    return false;
  }
  if (payload.azp !== undefined && payload.azp !== clientId) return false;
  if (
    Array.isArray(payload.aud) &&
    payload.aud.length > 1 &&
    payload.azp !== clientId
  ) {
    return false;
  }
  if (!issuerEquals(payload.iss, issuer)) return false;
  if (!audMatches(payload.aud, clientId)) return false;
  if (!jwtResourceValid(payload, oidcResource(), clientId)) return false;
  if (expectedNonce && payload.nonce !== expectedNonce) return false;
  return true;
}

async function verifyOidcSignature(
  headerB64: string,
  payloadB64: string,
  signatureB64: string,
  kid: string,
  alg: "RS256" | "ES256",
): Promise<boolean> {
  const keys = await loadJwks();
  const jwk = keys.find((key) => key.kid === kid);
  if (!jwk) return false;
  if (jwk.alg && jwk.alg !== alg) return false;
  if (jwk.use && jwk.use !== "sig") return false;
  if (jwk.key_ops && !jwk.key_ops.includes("verify")) return false;

  const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = Buffer.from(signatureB64, "base64url");

  if (alg === "RS256") {
    if (jwk.kty !== "RSA") return false;
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, data);
  }

  if (jwk.kty !== "EC" || jwk.crv !== "P-256") return false;
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    signature,
    data,
  );
}

type OidcIdTokenVerificationOptions = {
  isGroupCheckSkipped?: boolean;
  fallbackEmail?: string;
};

export async function verifyOidcIdTokenDetailed(
  token: string,
  expectedNonce?: string,
  options?: OidcIdTokenVerificationOptions,
): Promise<OidcVerificationResult> {
  const issuer = oidcIssuer();
  const clientId = oidcClientId();
  if (!issuer || !clientId) return { status: "unauthenticated" };

  const parsed = parseOidcJwt(token);
  const alg = parsed?.header.alg;
  if (!parsed || (alg !== "RS256" && alg !== "ES256") || !parsed.header.kid) {
    return { status: "unauthenticated" };
  }
  if (!oidcClaimsMatch(parsed.payload, issuer, clientId, expectedNonce)) {
    return { status: "unauthenticated" };
  }
  const identity = identityFromPayload(parsed.payload, {
    fallbackEmail: options?.fallbackEmail,
  });
  if (!identity) return { status: "unauthenticated" };

  try {
    const discovery = await loadDiscovery();
    const advertised = discovery.id_token_signing_alg_values_supported;
    if (advertised?.length && !advertised.includes(alg)) {
      return { status: "unauthenticated" };
    }
    const ok = await verifyOidcSignature(
      parsed.headerB64,
      parsed.payloadB64,
      parsed.signatureB64,
      parsed.header.kid,
      alg,
    );
    if (!ok) return { status: "unauthenticated" };
    if (options?.isGroupCheckSkipped) {
      const resolved = resolveOidcRoleFromGroups(identity.groups);
      return {
        status: "authenticated",
        identity: resolved ? { ...identity, role: resolved } : identity,
        role: resolved ?? "viewer",
      };
    }
    const policy = readOidcRolePolicy();
    if (!policy.isConfigured) {
      return {
        status: "forbidden",
        reason: "OIDC authorization policy is not configured",
      };
    }
    const role = resolveOidcRoleFromGroups(identity.groups, policy);
    if (
      !role ||
      !groupsSatisfyRequirement(identity.groups, oidcAllowedGroups(policy))
    ) {
      return { status: "forbidden", reason: "OIDC group membership required" };
    }
    return {
      status: "authenticated",
      identity: { ...identity, role },
      role,
    };
  } catch (error) {
    process.stderr.write(
      `OIDC verification failed: ${error instanceof Error ? error.message : "unknown error"}\n`,
    );
    if (isTransientOidcError(error)) {
      return {
        status: "upstream_unavailable",
        retryAfterSeconds:
          error.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS,
      };
    }
    return { status: "unauthenticated" };
  }
}

export async function verifyOidcIdToken(
  token: string,
  expectedNonce?: string,
  options?: { isGroupCheckSkipped?: boolean },
): Promise<OidcIdentity | null> {
  const result = await verifyOidcIdTokenDetailed(token, expectedNonce, options);
  return result.status === "authenticated" ? result.identity : null;
}
