import { isOidcTrustedHost } from "./oidc-auth";

/** Public dashboard hosts trusted by ChefGroep Auth OIDC. */
export function isDashboardTrustedHost(hostname: string | undefined): boolean {
  return isOidcTrustedHost(hostname);
}
