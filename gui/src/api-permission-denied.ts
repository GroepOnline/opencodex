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
let permissionDeniedGeneration = 0;
let permissionDeniedRequestSequence = 0;
let newestAppliedPermissionSequence = 0;
const permissionDeniedListeners = new Set<() => void>();

export type PermissionDeniedInspectionToken = {
  generation: number;
  sequence: number;
};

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
  let firstError: unknown;
  let hasError = false;
  for (const listener of permissionDeniedListeners) {
    try {
      listener();
    } catch (error) {
      if (!hasError) {
        hasError = true;
        firstError = error;
      }
    }
  }
  if (hasError) throw firstError;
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

export function capturePermissionDeniedInspection(): PermissionDeniedInspectionToken {
  permissionDeniedRequestSequence += 1;
  return {
    generation: permissionDeniedGeneration,
    sequence: permissionDeniedRequestSequence,
  };
}

function invalidatePermissionDeniedInspections(): void {
  permissionDeniedGeneration += 1;
}

export function dismissPermissionDenied(): void {
  invalidatePermissionDeniedInspections();
  setPermissionDeniedState(EMPTY_PERMISSION_DENIED);
}

export function resetPermissionDeniedForTests(): void {
  invalidatePermissionDeniedInspections();
  permissionDeniedRequestSequence = 0;
  newestAppliedPermissionSequence = 0;
  setPermissionDeniedState(EMPTY_PERMISSION_DENIED);
}

export async function inspectForbiddenResponse(
  response: Response,
  inspection?: PermissionDeniedInspectionToken,
): Promise<void> {
  if (response.status !== 403) return;
  const token = inspection ?? {
    generation: permissionDeniedGeneration,
    sequence: permissionDeniedRequestSequence,
  };
  try {
    const payload = (await response.clone().json()) as {
      code?: unknown;
      requiredRole?: unknown;
      role?: unknown;
    } | null;
    if (token.generation !== permissionDeniedGeneration) return;
    if (token.sequence < newestAppliedPermissionSequence) return;
    newestAppliedPermissionSequence = token.sequence;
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
    if (
      token.generation === permissionDeniedGeneration &&
      token.sequence > newestAppliedPermissionSequence
    ) {
      newestAppliedPermissionSequence = token.sequence;
    }
  }
}
