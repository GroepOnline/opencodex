import { useId, useMemo, type ReactNode } from "react";
import {
  RoleContext,
  useRoleGate,
  type RoleContextValue,
  type RoleGateState,
} from "./role-context-shared";
import { roleSatisfies, type ManagementRole } from "./session-identity";

/** Provides the active management role from GET /api/whoami to the dashboard tree. */
export function RoleProvider({
  role,
  children,
}: {
  role: ManagementRole | null;
  children: ReactNode;
}) {
  const value = useMemo<RoleContextValue>(
    () => ({
      role,
      roleSatisfies: (requiredRole) => roleSatisfies(role, requiredRole),
    }),
    [role],
  );
  return <RoleContext.Provider value={value}>{children}</RoleContext.Provider>;
}

/**
 * Reusable RBAC gate that disables restricted controls and attaches an
 * accessible explanation naming the required role.
 */
export function RoleGate({
  requiredRole,
  children,
  className,
  showHint = false,
}: {
  requiredRole: ManagementRole;
  children: ReactNode | ((gate: RoleGateState) => ReactNode);
  className?: string;
  showHint?: boolean;
}) {
  const gate = useRoleGate(requiredRole);
  const hintId = useId();

  if (typeof children === "function") {
    return (
      <span
        className={className ? `role-gate ${className}` : "role-gate"}
        title={gate.reason}
      >
        {children(gate)}
        {!gate.allowed && showHint && gate.reason && (
          <span id={hintId} className="role-gate-hint">
            {gate.reason}
          </span>
        )}
      </span>
    );
  }

  if (gate.allowed) {
    return <>{children}</>;
  }

  return (
    <span
      className={className ? `role-gate ${className}` : "role-gate"}
      title={gate.reason}
    >
      <fieldset
        disabled
        className="role-gate-fieldset"
        aria-describedby={hintId}
      >
        {children}
      </fieldset>
      <span id={hintId} className={showHint ? "role-gate-hint" : "sr-only"}>
        {gate.reason}
      </span>
    </span>
  );
}
