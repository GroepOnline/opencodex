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
 * - Loopback / admin-token sessions (`source !== "oidc"`) remain unrestricted (`true`);
 *   backend RBAC remains authoritative.
 */
export function roleSatisfies(
  actual: ManagementRole | null,
  required: ManagementRole,
  source?: SessionIdentitySource,
): boolean {
  if (actual === null) return source !== "oidc";
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

export type ManagementRoleContextValue = {
  role: ManagementRole | null;
  source: SessionIdentitySource;
};

export const ManagementRoleContext = createContext<ManagementRoleContextValue>({
  role: null,
  source: "none",
});

export function useManagementRole(): ManagementRoleContextValue {
  return useContext(ManagementRoleContext);
}
