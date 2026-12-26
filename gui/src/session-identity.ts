export type SessionIdentitySource = "cf-access" | "oidc" | "none";

export type ManagementRole = "viewer" | "operator" | "owner";

const ROLE_RANK: Record<ManagementRole, number> = {
  viewer: 1,
  operator: 2,
  owner: 3,
};

export function isManagementRole(value: unknown): value is ManagementRole {
  return value === "viewer" || value === "operator" || value === "owner";
}

/**
 * Checks whether an active session role satisfies the required management tier.
 * When `actual` is `null` (local or non-OIDC mode without RBAC tiers), preserves
 * full-access GUI behavior so local owners are never locked out.
 */
export function roleSatisfies(
  actual: ManagementRole | null,
  required: ManagementRole,
): boolean {
  if (actual === null) return true;
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

export type SessionIdentity = {
  email: string | null;
  source: SessionIdentitySource;
  role: ManagementRole | null;
};

type IdentityPayload = {
  email?: unknown;
  source?: unknown;
  role?: unknown;
};

function asEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (!email || !email.includes("@") || email.length > 254) return null;
  return email;
}

function asSource(value: unknown): SessionIdentitySource {
  if (value === "cf-access" || value === "oidc") return value;
  return "none";
}

function asRole(value: unknown): ManagementRole | null {
  return isManagementRole(value) ? value : null;
}

export function parseSessionIdentity(payload: unknown): SessionIdentity {
  if (!payload || typeof payload !== "object") {
    return { email: null, source: "none", role: null };
  }
  const body = payload as IdentityPayload;
  return {
    email: asEmail(body.email),
    source: asSource(body.source),
    role: asRole(body.role),
  };
}

async function readJson(url: string): Promise<unknown | null> {
  try {
    const response = await fetch(url, { credentials: "same-origin" });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Signed-in human identity for the dashboard chrome.
 * Management `/api/whoami` is preferred; Cloudflare Access get-identity is a
 * same-origin fallback when the proxy has not minted an email. Never reads tokens.
 */
export async function loadSessionIdentity(): Promise<SessionIdentity> {
  const managed = parseSessionIdentity(await readJson("/api/whoami"));
  if (managed.email) return managed;

  const access = await readJson("/cdn-cgi/access/get-identity");
  const email = asEmail(
    access && typeof access === "object"
      ? (access as IdentityPayload).email
      : null,
  );
  if (email) return { email, source: "cf-access", role: managed.role };
  return managed;
}
