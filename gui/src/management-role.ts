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
 * When `actual` is `null` (loopback, admin-token, or unresolved identity), returns `true`
 * so local/admin flows are never blocked client-side; backend RBAC remains authoritative.
 */
export function roleSatisfies(
  actual: ManagementRole | null,
  required: ManagementRole,
): boolean {
  if (actual === null) return true;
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
