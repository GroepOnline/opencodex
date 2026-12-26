/**
 * Centralized management RBAC policy:
 * - Fail-closed OIDC group-to-role resolution (`viewer` < `operator` < `owner`).
 * - Complete method+path policy table for `/metrics`, `/api/provenance`, and `/api/*`.
 * - Any unmapped management route defaults to `owner`.
 */

export type ManagementRole = "viewer" | "operator" | "owner";

const ROLE_RANK: Record<ManagementRole, number> = {
  viewer: 1,
  operator: 2,
  owner: 3,
};

export interface OidcRolePolicy {
  owner: Set<string>;
  operator: Set<string>;
  viewer: Set<string>;
  isConfigured: boolean;
}

export function isManagementRole(value: unknown): value is ManagementRole {
  return value === "viewer" || value === "operator" || value === "owner";
}

export function roleSatisfies(
  actual: ManagementRole,
  required: ManagementRole,
): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

function parseGroupList(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  const groups = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return new Set(groups);
}

function resolveRequiredGroupsFallbackRole(): ManagementRole | null {
  const raw = Bun.env.OIDC_REQUIRED_GROUPS_ROLE?.trim().toLowerCase();
  if (!raw) return "owner";
  return isManagementRole(raw) ? raw : null;
}

/**
 * Reads the active OIDC group-to-role mapping from environment variables.
 * Fails closed (`isConfigured: false`) when no role or required group is set.
 *
 * Supported variables:
 * - `OIDC_OWNER_GROUPS`    -> `owner`
 * - `OIDC_OPERATOR_GROUPS` -> `operator`
 * - `OIDC_VIEWER_GROUPS`   -> `viewer`
 * - `OIDC_REQUIRED_GROUPS` -> backward-compatible fallback mapped to
 *   `OIDC_REQUIRED_GROUPS_ROLE` (default: `owner`).
 */
export function readOidcRolePolicy(): OidcRolePolicy {
  const owner = parseGroupList(Bun.env.OIDC_OWNER_GROUPS);
  const operator = parseGroupList(Bun.env.OIDC_OPERATOR_GROUPS);
  const viewer = parseGroupList(Bun.env.OIDC_VIEWER_GROUPS);

  const fallbackGroups = parseGroupList(Bun.env.OIDC_REQUIRED_GROUPS);
  if (fallbackGroups.size > 0) {
    const fallbackRole = resolveRequiredGroupsFallbackRole();
    if (fallbackRole === "owner") {
      for (const group of fallbackGroups) owner.add(group);
    } else if (fallbackRole === "operator") {
      for (const group of fallbackGroups) operator.add(group);
    } else if (fallbackRole === "viewer") {
      for (const group of fallbackGroups) viewer.add(group);
    }
  }

  return {
    owner,
    operator,
    viewer,
    isConfigured: owner.size > 0 || operator.size > 0 || viewer.size > 0,
  };
}

export function oidcGroupPolicyConfigured(): boolean {
  return readOidcRolePolicy().isConfigured;
}

export function oidcAllowedGroups(
  policy: OidcRolePolicy = readOidcRolePolicy(),
): Set<string> {
  const combined = new Set<string>();
  for (const group of policy.owner) combined.add(group);
  for (const group of policy.operator) combined.add(group);
  for (const group of policy.viewer) combined.add(group);
  return combined;
}

/**
 * Resolves the highest-privilege management role granted by the user's verified
 * group claims. Fails closed (`null`) whenever no policy is configured or no
 * group matches.
 */
export function resolveOidcRoleFromGroups(
  groups: readonly string[] | undefined,
  policy: OidcRolePolicy = readOidcRolePolicy(),
): ManagementRole | null {
  if (!policy.isConfigured || !groups?.length) return null;
  if (groups.some((group) => policy.owner.has(group))) return "owner";
  if (groups.some((group) => policy.operator.has(group))) return "operator";
  if (groups.some((group) => policy.viewer.has(group))) return "viewer";
  return null;
}

/**
 * Centralized exact method+path policy table for `/metrics`, `/api/provenance`,
 * and `/api/*`. Any unmapped management route defaults to `owner`.
 */
export const MANAGEMENT_ROUTE_POLICIES: Readonly<
  Record<string, ManagementRole>
> = {
  // ---- viewer: read-only telemetry, status, logs, usage, and inspection ----
  "GET /metrics": "viewer",
  "GET /api/whoami": "viewer",
  "GET /api/provenance": "viewer",
  "GET /api/health": "viewer",
  "GET /api/metrics/json": "viewer",
  "GET /api/system/memory": "viewer",
  "GET /api/logs": "viewer",
  "GET /api/debug": "viewer",
  "GET /api/debug/logs": "viewer",
  "GET /api/debug/usage-logs": "viewer",
  "GET /api/claude/inbound-debug": "viewer",
  "GET /api/debug/injection-logs": "viewer",
  "GET /api/usage": "viewer",
  "GET /api/budgets": "viewer",
  "GET /api/budgets/deliveries": "viewer",
  "GET /api/storage": "viewer",
  "GET /api/storage/trash": "viewer",
  "GET /api/storage/trash/restore/test-stream": "viewer",
  "GET /api/storage/cleanup-policy": "viewer",
  "GET /api/storage/cleanup-policy/test-stream": "viewer",
  "GET /api/response-cache": "viewer",
  "GET /api/availability": "viewer",
  "GET /api/accounts/runtime": "viewer",
  "GET /api/provider-quotas": "viewer",
  "GET /api/providers": "viewer",
  "GET /api/provider-context-caps": "viewer",
  "GET /api/provider-presets": "viewer",
  "GET /api/router": "viewer",
  "GET /api/models": "viewer",
  "GET /api/custom-models": "viewer",
  "GET /api/selected-models": "viewer",
  "GET /api/combos": "viewer",
  "GET /api/config": "viewer",
  "GET /api/settings": "viewer",
  "GET /api/startup-health": "viewer",
  "GET /api/windows-tray": "viewer",
  "GET /api/diagnostics/project-config": "viewer",
  "GET /api/update/check": "viewer",
  "GET /api/update/status": "viewer",
  "GET /api/sidecar-settings": "viewer",
  "GET /api/shadow-call-settings": "viewer",
  "GET /api/v2": "viewer",
  "GET /api/injection-model": "viewer",
  "GET /api/effort-caps": "viewer",
  "GET /api/subagent-models": "viewer",
  "GET /api/subagent-model-fallback": "viewer",
  "GET /api/claude-code": "viewer",
  "GET /api/claude-desktop": "viewer",
  "GET /api/claude-desktop/3p-library": "viewer",
  "GET /api/claude-desktop/status": "viewer",
  "GET /api/grok": "viewer",
  "GET /api/oauth/providers": "viewer",
  "GET /api/key-providers": "viewer",
  "GET /api/oauth/status": "viewer",
  "GET /api/oauth/accounts": "viewer",
  "GET /api/oauth/accounts/pool": "viewer",
  "GET /api/providers/keys": "viewer",
  "GET /api/keys": "viewer",
  "GET /api/codex-auth/accounts": "viewer",
  "GET /api/codex-auth/active": "viewer",
  "GET /api/codex-auth/quota": "viewer",
  "GET /api/codex-auth/reset-credits": "viewer",
  "GET /api/codex-auth/login-status": "viewer",

  // ---- operator: routine operational controls (cache, refresh, routing) ----
  "POST /api/response-cache/clear": "operator",
  "POST /api/providers/models/refresh": "operator",
  "POST /api/providers/test": "operator",
  "PUT /api/router": "operator",
  "PUT /api/debug": "operator",
  "PUT /api/disabled-models": "operator",
  "PUT /api/model-visibility": "operator",
  "PUT /api/selected-models": "operator",
  "POST /api/sync": "operator",
  "POST /api/storage/cleanup/preview": "operator",
  "POST /api/oauth/accounts/clear-cooldown": "operator",
  "PUT /api/oauth/accounts/active": "operator",
  "PUT /api/oauth/accounts/pool": "operator",
  "PATCH /api/oauth/accounts/pool": "operator",
  "PUT /api/codex-auth/accounts/pause": "operator",
  "PUT /api/codex-auth/accounts/pause-exhausted": "operator",
  "POST /api/codex-auth/accounts/clear-cooldown": "operator",
  "PUT /api/codex-auth/active": "operator",
  "PUT /api/codex-auth/auto-switch": "operator",
  "PUT /api/codex-auth/pool-strategy": "operator",
  "PATCH /api/codex-auth/pool-strategy": "operator",
  "PUT /api/codex-auth/failover": "operator",
  "POST /api/codex-auth/reset-credits/consume": "operator",

  // ---- owner: destructive, lifecycle, config, provider, and credential writes ----
  "POST /api/stop": "owner",
  "POST /api/system/restart": "owner",
  "POST /api/providers": "owner",
  "PATCH /api/providers": "owner",
  "DELETE /api/providers": "owner",
  "PUT /api/provider-context-caps": "owner",
  "PUT /api/config": "owner",
  "PUT /api/settings": "owner",
  "POST /api/startup-action": "owner",
  "POST /api/windows-tray": "owner",
  "POST /api/update/run": "owner",
  "PUT /api/sidecar-settings": "owner",
  "PUT /api/shadow-call-settings": "owner",
  "PUT /api/v2": "owner",
  "PUT /api/injection-model": "owner",
  "PUT /api/effort-caps": "owner",
  "PUT /api/subagent-models": "owner",
  "PUT /api/subagent-model-fallback": "owner",
  "POST /api/custom-models": "owner",
  "PUT /api/combos": "owner",
  "DELETE /api/combos": "owner",
  "PUT /api/claude-code": "owner",
  "PUT /api/claude-desktop": "owner",
  "POST /api/claude-desktop/apply": "owner",
  "PUT /api/grok/selection": "owner",
  "POST /api/grok/apply": "owner",
  "PUT /api/budgets": "owner",
  "POST /api/budgets/test-webhook": "owner",
  "POST /api/storage/cleanup": "owner",
  "POST /api/storage/trash/restore": "owner",
  "PUT /api/storage/cleanup-policy": "owner",
  "POST /api/storage/cleanup-policy/run": "owner",
  "POST /api/oauth/login": "owner",
  "POST /api/oauth/login/cancel": "owner",
  "POST /api/oauth/login/code": "owner",
  "POST /api/oauth/logout": "owner",
  "POST /api/oauth/accounts/import-key": "owner",
  "PUT /api/oauth/accounts/alias": "owner",
  "PUT /api/oauth/accounts/expiry": "owner",
  "DELETE /api/oauth/accounts": "owner",
  "POST /api/providers/keys": "owner",
  "PUT /api/providers/keys/active": "owner",
  "PUT /api/providers/keys/alias": "owner",
  "DELETE /api/providers/keys": "owner",
  "POST /api/keys": "owner",
  "DELETE /api/keys": "owner",
  "POST /api/codex-auth/accounts": "owner",
  "DELETE /api/codex-auth/accounts": "owner",
  "PUT /api/codex-auth/accounts/alias": "owner",
  "POST /api/codex-auth/login": "owner",
  "POST /api/codex-auth/login/code": "owner",
  "POST /api/codex-auth/login/cancel": "owner",
};

const PARAMETERIZED_ROUTE_POLICIES: readonly {
  method: string;
  pattern: RegExp;
  role: ManagementRole;
}[] = [
  {
    method: "PUT",
    pattern: /^\/api\/custom-models\/[^/]+$/,
    role: "owner",
  },
  {
    method: "DELETE",
    pattern: /^\/api\/custom-models\/[^/]+$/,
    role: "owner",
  },
  {
    method: "PATCH",
    pattern: /^\/api\/keys\/[^/]+$/,
    role: "owner",
  },
];

/**
 * Resolves the minimum required management role for a route.
 * Any unmapped management route defaults fail-closed to `owner`.
 */
export function requiredManagementRoleForRoute(
  method: string,
  pathname: string,
): ManagementRole {
  const normalizedMethod =
    method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  const exact = MANAGEMENT_ROUTE_POLICIES[`${normalizedMethod} ${pathname}`];
  if (exact) return exact;
  for (const rule of PARAMETERIZED_ROUTE_POLICIES) {
    if (rule.method === normalizedMethod && rule.pattern.test(pathname)) {
      return rule.role;
    }
  }
  return "owner";
}
