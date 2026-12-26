import { createContext, useContext } from "react";
import { formatRoleLabel } from "./fetch-json";
import { useT } from "./i18n/shared";
import type { ManagementRole } from "./session-identity";

export interface RoleContextValue {
  role: ManagementRole | null;
  roleSatisfies: (requiredRole: ManagementRole) => boolean;
}

const DEFAULT_ROLE_CONTEXT: RoleContextValue = {
  role: null,
  roleSatisfies: () => true,
};

export const RoleContext =
  createContext<RoleContextValue>(DEFAULT_ROLE_CONTEXT);

export function useRoleContext(): RoleContextValue {
  return useContext(RoleContext);
}

export function useManagementRole(): ManagementRole | null {
  return useContext(RoleContext).role;
}

/** Returns true when the active session role satisfies `requiredRole` (or role is null). */
export function useCanPerform(requiredRole: ManagementRole): boolean {
  const ctx = useContext(RoleContext);
  return ctx.roleSatisfies(requiredRole);
}

export interface RoleGateState {
  allowed: boolean;
  disabled: boolean;
  role: ManagementRole | null;
  requiredRole: ManagementRole;
  roleLabel: string;
  reason: string | undefined;
}

/** Returns role-gating state and a localized explanation when restricted. */
export function useRoleGate(requiredRole: ManagementRole): RoleGateState {
  const t = useT();
  const ctx = useContext(RoleContext);
  const allowed = ctx.roleSatisfies(requiredRole);
  const roleLabel = formatRoleLabel(requiredRole, t);
  const reason = allowed
    ? undefined
    : t("rbac.requiresRole", { role: roleLabel });
  return {
    allowed,
    disabled: !allowed,
    role: ctx.role,
    requiredRole,
    roleLabel,
    reason,
  };
}
