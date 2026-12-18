import { isManagementRole, type ManagementRole } from "./management-role";

export type PermissionDeniedCode = "insufficient_role" | "oidc_forbidden";

export type PermissionDeniedState = {
  denied: boolean;
  code: PermissionDeniedCode | null;
  requiredRole: ManagementRole | null;
  role: ManagementRole | null;
};

const EMPTY_PERMISSION_DENIED: PermissionDeniedState = {
  denied: false,
  code: null,
  requiredRole: null,
  role: null,
};

let permissionDeniedState: PermissionDeniedState = EMPTY_PERMISSION_DENIED;
const permissionDeniedListeners = new Set<() => void>();

function setPermissionDeniedState(next: PermissionDeniedState): void {
  if (
    permissionDeniedState.denied === next.denied &&
    permissionDeniedState.code === next.code &&
    permissionDeniedState.requiredRole === next.requiredRole &&
    permissionDeniedState.role === next.role
  ) {
    return;
  }
  permissionDeniedState = next;
  for (const listener of permissionDeniedListeners) listener();
}

export function getPermissionDeniedState(): PermissionDeniedState {
  return permissionDeniedState;
}

export function subscribePermissionDenied(listener: () => void): () => void {
  permissionDeniedListeners.add(listener);
  return () => {
    permissionDeniedListeners.delete(listener);
  };
}

export function dismissPermissionDenied(): void {
  setPermissionDeniedState(EMPTY_PERMISSION_DENIED);
}

export function resetPermissionDeniedForTests(): void {
  setPermissionDeniedState(EMPTY_PERMISSION_DENIED);
  permissionDeniedListeners.clear();
}

export async function inspectForbiddenResponse(
  response: Response,
): Promise<void> {
  if (response.status !== 403) return;
  try {
    const payload = (await response.clone().json()) as {
      code?: unknown;
      requiredRole?: unknown;
      role?: unknown;
    } | null;
    if (!payload || typeof payload !== "object") return;
    if (payload.code === "insufficient_role") {
      setPermissionDeniedState({
        denied: true,
        code: "insufficient_role",
        requiredRole: isManagementRole(payload.requiredRole)
          ? payload.requiredRole
          : null,
        role: isManagementRole(payload.role) ? payload.role : null,
      });
    } else if (payload.code === "oidc_forbidden") {
      setPermissionDeniedState({
        denied: true,
        code: "oidc_forbidden",
        requiredRole: null,
        role: null,
      });
    }
  } catch {
    /* non-JSON 403 bodies do not trigger the structured permission banner */
  }
}
