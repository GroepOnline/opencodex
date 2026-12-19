import { parseManagementRole, type ManagementRole } from "./session-identity";

export type PermissionDeniedState =
  | {
      code: "insufficient_role";
      role: ManagementRole | null;
      requiredRole: ManagementRole | null;
    }
  | {
      code: "oidc_forbidden";
      role: null;
      requiredRole: null;
    };

let permissionDenied: PermissionDeniedState | null = null;
const permissionDeniedListeners = new Set<() => void>();

function emitPermissionDenied(): void {
  for (const listener of permissionDeniedListeners) listener();
}

function setPermissionDenied(next: PermissionDeniedState | null): void {
  if (
    permissionDenied?.code === next?.code &&
    permissionDenied?.role === next?.role &&
    permissionDenied?.requiredRole === next?.requiredRole
  ) {
    return;
  }
  permissionDenied = next;
  emitPermissionDenied();
}

export function getPermissionDenied(): PermissionDeniedState | null {
  return permissionDenied;
}

export function subscribePermissionDenied(listener: () => void): () => void {
  permissionDeniedListeners.add(listener);
  return () => {
    permissionDeniedListeners.delete(listener);
  };
}

export function dismissPermissionDenied(): void {
  setPermissionDenied(null);
}

async function readPermissionDenied(
  response: Response,
): Promise<PermissionDeniedState | null> {
  if (response.status !== 403) return null;
  try {
    const payload = (await response.clone().json()) as {
      code?: unknown;
      role?: unknown;
      requiredRole?: unknown;
    };
    if (payload.code === "insufficient_role") {
      return {
        code: "insufficient_role",
        role: parseManagementRole(payload.role),
        requiredRole: parseManagementRole(payload.requiredRole),
      };
    }
    if (payload.code === "oidc_forbidden") {
      return {
        code: "oidc_forbidden",
        role: null,
        requiredRole: null,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function notifyPermissionDeniedIf403(
  response: Response,
): Promise<void> {
  if (response.status !== 403) return;
  const denied = await readPermissionDenied(response);
  if (denied) setPermissionDenied(denied);
}

export function resetPermissionDeniedForTests(): void {
  setPermissionDenied(null);
  permissionDeniedListeners.clear();
}
