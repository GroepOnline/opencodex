import type { ManagementPrincipal } from "./management-auth";
import type { ManagementRole } from "./management-rbac";
import { verifyOidcRequest, type OidcIdentity } from "./oidc-auth";

export type SessionIdentitySource = "oidc" | "none";

export type SessionIdentityView = {
  email: string | null;
  source: SessionIdentitySource;
  role: ManagementRole | null;
};

/**
 * Human dashboard identity after management auth already passed.
 * Email, source, and resolved role only — never tokens, subjects, groups, or JWTs.
 */
export async function resolveSessionIdentity(
  req: Request,
  verifiedOidc?: OidcIdentity | null,
  principal?: ManagementPrincipal,
): Promise<SessionIdentityView> {
  const oidc =
    verifiedOidc !== undefined ? verifiedOidc : await verifyOidcRequest(req);
  if (oidc?.email) {
    return {
      email: oidc.email,
      source: "oidc",
      role: principal?.role ?? oidc.role ?? null,
    };
  }
  return { email: null, source: "none", role: principal?.role ?? null };
}
