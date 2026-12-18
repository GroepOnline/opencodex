export type WorkspaceBannerVisibilityInput = {
  sessionExpired: boolean;
  adminTokenCancelled: boolean;
  permissionDenied?: boolean;
  proxyOffline: boolean;
};

export function workspaceBannerVisibility({
  sessionExpired,
  adminTokenCancelled,
  permissionDenied = false,
  proxyOffline,
}: WorkspaceBannerVisibilityInput): {
  any: boolean;
  sessionExpired: boolean;
  adminLocked: boolean;
  permissionDenied: boolean;
  proxyOffline: boolean;
} {
  const adminLocked = adminTokenCancelled;
  return {
    any: sessionExpired || adminLocked || permissionDenied || proxyOffline,
    sessionExpired,
    adminLocked,
    permissionDenied,
    proxyOffline,
  };
}
