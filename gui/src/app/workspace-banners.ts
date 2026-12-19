export type WorkspaceBannerVisibilityInput = {
  sessionExpired: boolean;
  adminTokenCancelled: boolean;
  proxyOffline: boolean;
  permissionDenied?: boolean;
};

export function workspaceBannerVisibility({
  sessionExpired,
  adminTokenCancelled,
  proxyOffline,
  permissionDenied = false,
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
