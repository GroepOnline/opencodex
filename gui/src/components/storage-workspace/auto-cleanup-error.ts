import {
  formatInsufficientRoleMessage,
  parseInsufficientRoleBody,
  readInsufficientRoleError,
} from "../../fetch-json";
import type { TFn } from "../../i18n/shared";

/** Formats a failed storage-policy save response, surfacing HTTP 403 RBAC details. */
export async function resolveCleanupSaveError(
  res: Response,
  t: TFn,
): Promise<string> {
  const roleErr = await readInsufficientRoleError(res);
  return roleErr
    ? formatInsufficientRoleMessage(roleErr.requiredRole, roleErr.role, t)
    : t("storage.policy.saveFailed");
}

/** Formats a failed cleanup run-now response, preserving RBAC and domain error codes. */
export function resolveCleanupRunError(
  status: number,
  failed: { error?: string },
  t: TFn,
): string {
  const roleErr = parseInsufficientRoleBody(status, failed);
  if (roleErr) {
    return formatInsufficientRoleMessage(roleErr.requiredRole, roleErr.role, t);
  }
  if (failed.error === "already_running") {
    return t("storage.policy.alreadyRunning");
  }
  return t("storage.policy.runFailed");
}
