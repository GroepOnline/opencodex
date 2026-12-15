/**
 * Trusted Cloudflare Access hostname checks for Codex CLI service headers.
 */

function normalizeCfAccessHost(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    try {
      return new URL(trimmed).hostname.replace(/\.$/, "");
    } catch {
      return "";
    }
  }
  return trimmed.replace(/\.$/, "");
}

export function cfAccessTrustedHosts(): Set<string> {
  const raw =
    Bun.env.CF_ACCESS_ALLOWED_HOSTS?.trim() ||
    Bun.env.CF_ACCESS_HOST?.trim() ||
    "";
  return new Set(raw.split(",").map(normalizeCfAccessHost).filter(Boolean));
}

export function isCfAccessTrustedHost(hostname: string | undefined): boolean {
  if (!hostname) return false;
  return cfAccessTrustedHosts().has(normalizeCfAccessHost(hostname));
}
