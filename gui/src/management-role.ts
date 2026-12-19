import { createContext, useContext } from "react";
import type { SessionIdentitySource } from "./session-identity";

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
 * Mirrors backend `viewer < operator < owner` hierarchy (`src/server/management-rbac.ts`).
 * When `actual` is `null`:
 * - OIDC sessions (`source === "oidc"`) with an unresolved/missing role are denied (`false`).
 * - Explicit loopback / admin-token sessions (`source === "none"`) remain
 *   unrestricted (`true`); backend RBAC remains authoritative.
 * - Missing/unknown identity and Cloudflare Access fallback identity without a
 *   management role are ambiguous and fail closed for privileged controls.
 */
export type ManagementRoleSource = SessionIdentitySource | "unknown";

export function roleSatisfies(
  actual: ManagementRole | null,
  required: ManagementRole,
  source?: ManagementRoleSource,
): boolean {
  if (actual === null) return source === "none";
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

export type ManagementRoleContextValue = {
  role: ManagementRole | null;
  source: ManagementRoleSource;
};

export const ManagementRoleContext = createContext<ManagementRoleContextValue>({
  role: null,
  // A missing provider is unknown identity, not a loopback/admin-token session.
  source: "unknown",
});

export function useManagementRole(): ManagementRoleContextValue {
  return useContext(ManagementRoleContext);
}
