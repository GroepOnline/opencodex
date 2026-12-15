export type WorkspaceBannerVisibilityInput = {
  sessionExpired: boolean;
  adminTokenCancelled: boolean;
  proxyOffline: boolean;
};

export function workspaceBannerVisibility({
  sessionExpired,
  adminTokenCancelled,
  proxyOffline,
}: WorkspaceBannerVisibilityInput): {
  any: boolean;
  sessionExpired: boolean;
  adminLocked: boolean;
  proxyOffline: boolean;
} {
  const adminLocked = adminTokenCancelled;
  return {
    any: sessionExpired || adminLocked || proxyOffline,
    sessionExpired,
    adminLocked,
    proxyOffline,
  };
}
