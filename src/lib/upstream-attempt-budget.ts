export const OCX_MAX_UPSTREAM_ATTEMPTS = 3;

export interface UpstreamAttemptBudget {
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  tryBegin(): boolean;
}

export function createUpstreamAttemptBudget(
  limit = OCX_MAX_UPSTREAM_ATTEMPTS,
): UpstreamAttemptBudget {
  const normalizedLimit = Math.max(1, Math.floor(limit));
  let used = 0;
  return {
    get limit() {
      return normalizedLimit;
    },
    get used() {
      return used;
    },
    get remaining() {
      return Math.max(0, normalizedLimit - used);
    },
    tryBegin() {
      if (used >= normalizedLimit) return false;
      used += 1;
      return true;
    },
  };
}

/**
 * Create a child attempt budget backed by `parent` that caps a single target's
 * physical sends to `maxAttempts` so retries on one combo target cannot exhaust
 * the shared budget and block failover to remaining eligible targets.
 */
export function createScopedAttemptBudget(
  parent: UpstreamAttemptBudget,
  maxAttempts: number,
): UpstreamAttemptBudget {
  const normalizedCap = Math.max(1, Math.floor(maxAttempts));
  let used = 0;
  return {
    get limit() {
      return Math.min(normalizedCap, parent.limit);
    },
    get used() {
      return used;
    },
    get remaining() {
      return Math.min(Math.max(0, normalizedCap - used), parent.remaining);
    },
    tryBegin() {
      if (used >= normalizedCap) return false;
      if (!parent.tryBegin()) return false;
      used += 1;
      return true;
    },
  };
}
