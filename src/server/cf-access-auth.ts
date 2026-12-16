/**
 * Trusted Cloudflare Access hostname checks for Codex CLI service headers.
 */

function trimLeadingTrailingC0OrSpace(value: string): string {
  return value.replace(/^[\x00-\x20]+/, "").replace(/[\x00-\x20]+$/, "");
}

function explicitUrlPort(value: string): number | null {
  const prepared = trimLeadingTrailingC0OrSpace(value).replace(/[\t\n\r]/g, "");
  const match = /^https?:\/\/([^/?#\\]*)/i.exec(prepared);
  if (!match) return null;
  let authority = match[1];
  const userinfoEnd = authority.lastIndexOf("@");
  if (userinfoEnd !== -1) authority = authority.slice(userinfoEnd + 1);
  let portText: string | null = null;
  if (authority.startsWith("[")) {
    const closingBracket = authority.indexOf("]");
    if (
      closingBracket !== -1 &&
      authority[closingBracket + 1] === ":" &&
      closingBracket + 2 < authority.length
    ) {
      portText = authority.slice(closingBracket + 2);
    }
  } else {
    const separator = authority.lastIndexOf(":");
    if (separator !== -1 && separator + 1 < authority.length) {
      portText = authority.slice(separator + 1);
    }
  }
  if (portText === null || !/^\d+$/.test(portText)) return null;
  return Number.parseInt(portText, 10);
}

function normalizeCfAccessHost(value: string): string {
  const urlInput = trimLeadingTrailingC0OrSpace(value).toLowerCase();
  if (!urlInput) return "";
  if (urlInput.startsWith("http://") || urlInput.startsWith("https://")) {
    try {
      const hostname = new URL(urlInput).hostname.replace(/\.$/, "");
      const explicitPort = explicitUrlPort(urlInput);
      return explicitPort === null
        ? hostname
        : hostWithPort(hostname, explicitPort);
    } catch {
      return "";
    }
  }
  const hostname = value.trim().toLowerCase();
  return hostname.replace(/\.$/, "");
}

export function cfAccessTrustedHosts(): Set<string> {
  const raw =
    Bun.env.CF_ACCESS_ALLOWED_HOSTS?.trim() ||
    Bun.env.CF_ACCESS_HOST?.trim() ||
    "";
  return new Set(raw.split(",").map(normalizeCfAccessHost).filter(Boolean));
}

function hostWithPort(hostname: string, port: number): string {
  if (hostname.startsWith("[")) return `${hostname}:${port}`;
  if (hostname.includes(":")) return `[${hostname}]:${port}`;
  return `${hostname}:${port}`;
}

export function isCfAccessTrustedHost(
  hostname: string | undefined,
  port?: number,
): boolean {
  if (!hostname) return false;
  const normalized = normalizeCfAccessHost(hostname);
  const trustedHosts = cfAccessTrustedHosts();
  if (trustedHosts.has(normalized)) return true;
  if (port === undefined) return false;
  return trustedHosts.has(hostWithPort(normalized, port));
}
