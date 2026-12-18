import { isManagementRole, type ManagementRole } from "./management-role";

export type { ManagementRole };
export type SessionIdentitySource = "cf-access" | "oidc" | "none" | "unknown";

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
  if (value === "cf-access" || value === "oidc" || value === "none")
    return value;
  return "unknown";
}

function asRole(value: unknown): ManagementRole | null {
  return isManagementRole(value) ? value : null;
}

export function parseSessionIdentity(payload: unknown): SessionIdentity {
  if (!payload || typeof payload !== "object") {
    return { email: null, source: "unknown", role: null };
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
 * same-origin email fallback only when the management identity carries no role.
 * Never combines the two independent identity signals and never reads tokens.
 */
export async function loadSessionIdentity(): Promise<SessionIdentity> {
  const managed = parseSessionIdentity(await readJson("/api/whoami"));
  if (managed.email) return managed;
  if (managed.role) return managed;

  const access = await readJson("/cdn-cgi/access/get-identity");
  const email = asEmail(
    access && typeof access === "object"
      ? (access as IdentityPayload).email
      : null,
  );
  if (email) return { email, source: "cf-access", role: null };
  return managed;
}
