/**
 * Trusted Cloudflare Access hostname checks for Codex CLI service headers.
 */

export function cfAccessTrustedHosts(): Set<string> {
  const raw =
    Bun.env.CF_ACCESS_ALLOWED_HOSTS?.trim() ||
    Bun.env.CF_ACCESS_HOST?.trim() ||
    "";
  return new Set(
    raw
      .split(",")
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isCfAccessTrustedHost(hostname: string | undefined): boolean {
  if (!hostname) return false;
  return cfAccessTrustedHosts().has(
    hostname.trim().toLowerCase().replace(/\.$/, ""),
  );
}
