import type { Server } from "bun";
import type { CacheHit } from "../../cache/response-cache-middleware";
import type { OcxApiKeyEntry } from "../../api-key-types";
import type { OcxConfig } from "../../types";
import { formatErrorResponse } from "../../bridge";
import { anthropicErrorResponse } from "../../claude/outbound";
import { beginTrace, noteTraceCacheHit } from "../../trace/capture";
import { getBudgetTracker } from "../../usage/budgets";
import {
  corsHeaders,
  isAllowedManagementOrigin,
  isAllowedRequestOrigin,
  jsonResponse,
  managementCorsHeaders,
  resolveRequestDataPlaneCredential,
  withCors,
} from "../auth-cors";
import { isDraining } from "../lifecycle";
import {
  GuiSessionUpstreamUnavailableError,
  issueGuiSession,
  type GuiSessionBootstrap,
  type ManagementAuthState,
} from "../management-auth";
import type { AdmissionGate, ServerAdmissionControl } from "../rate-limit";
import {
  addFinalRequestLog,
  nextRequestLogId,
  type RequestLogContext,
} from "../request-log";
import type { WsData } from "../ws-bridge";

export interface ServerRuntimeContext {
  config: OcxConfig;
  listenPort: number;
  managementAuth: ManagementAuthState;
  admission: ServerAdmissionControl;
  getServer: () => Server<WsData>;
}

export type DataPlaneAuthMode =
  "responses" | "api" | "data-plane-admission" | "anthropic";

export interface DataPlaneAdmissionOptions {
  surface: Parameters<ServerAdmissionControl["gate"]>[0];
  authMode: DataPlaneAuthMode;
  checkDraining?: boolean;
  budget?: "openai" | "anthropic";
  originMessage?: string;
  wrap?: (response: Response) => Response;
  skipCommit?: boolean;
}

export type DataPlaneAdmissionResult =
  | { ok: true; gate: AdmissionGate; apiKey?: OcxApiKeyEntry }
  | { ok: false; response: Response };

export async function tryIssueGuiSession(
  req: Request,
  config: OcxConfig,
  state: ManagementAuthState,
): Promise<{
  session: GuiSessionBootstrap | null;
  upstreamResponse: Response | null;
}> {
  try {
    return {
      session: await issueGuiSession(req, config, state),
      upstreamResponse: null,
    };
  } catch (error) {
    if (!(error instanceof GuiSessionUpstreamUnavailableError)) throw error;
    if (error.reason === "client_auth_error") {
      return {
        session: null,
        upstreamResponse: jsonResponse(
          {
            error: "OIDC client credentials rejected by identity provider",
            code: "oidc_client_misconfigured",
          },
          502,
          req,
          config,
        ),
      };
    }
    const retryAfterSeconds = Math.max(1, Math.floor(error.retryAfterSeconds));
    const response = jsonResponse(
      {
        error: "Identity provider temporarily unavailable",
        code: "oidc_upstream_unavailable",
        retryAfterSeconds,
      },
      503,
      req,
      config,
    );
    response.headers.set("Retry-After", String(retryAfterSeconds));
    return { session: null, upstreamResponse: response };
  }
}

/**
 * Record a served-from-cache request in /api/logs so request counts reflect real client traffic.
 * A cache hit did NOT reach an upstream, so no usage/cost is attributed: logCtx carries no usage,
 * and addFinalRequestLog omits the usage/totalTokens fields when it is absent. The response itself
 * already carries `x-cache: HIT`; this is purely the request-count / observability entry.
 */
export async function logCacheHitRequest(
  hit: CacheHit,
  clientAttribution: Pick<
    RequestLogContext,
    "clientAddress" | "clientUserAgent"
  >,
): Promise<void> {
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: hit.model || "unknown",
    provider: hit.provider || "unknown",
    ...clientAttribution,
  };
  await beginTrace(logCtx, hit.request);
  noteTraceCacheHit(logCtx.trace, hit.responseBody, hit.sourceTraceId);
  addFinalRequestLog(requestId, start, logCtx, 200);
}

// Codex treats empty / non-JSON 503 bodies as "Unknown error" (#452). Keep Retry-After and
// the server_is_overloaded code so clients can back off, but always return a JSON envelope.
export function drainingResponse(req: Request, config: OcxConfig): Response {
  const response = formatErrorResponse(
    503,
    "server_error",
    "Service shutting down",
  );
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(corsHeaders(req, config))) {
    headers.set(name, value);
  }
  headers.set("Retry-After", "5");
  return new Response(response.body, { status: 503, headers });
}

export function budgetBlockResponse(
  req: Request,
  config: OcxConfig,
  format: "openai" | "anthropic" = "openai",
  apiKey?: OcxApiKeyEntry,
): Response | null {
  const tracker = getBudgetTracker(config.budgets);
  const decision =
    tracker.checkEnforcement() ??
    (apiKey ? tracker.checkApiKeyBudget(apiKey) : null);
  if (!decision) return null;
  const body =
    format === "anthropic"
      ? {
          type: "error",
          error: {
            type: "rate_limit_error",
            code: "budget_exceeded",
            message: decision.message,
            budget_type: decision.type,
            threshold: decision.threshold,
            actual: decision.actual,
          },
        }
      : {
          error: {
            type: "rate_limit_error",
            code: "budget_exceeded",
            message: decision.message,
            budget_type: decision.type,
            threshold: decision.threshold,
            actual: decision.actual,
          },
        };
  const headers = new Headers({
    "Content-Type": "application/json",
    "Retry-After": String(decision.retryAfterSec),
    ...corsHeaders(req, config),
  });
  return new Response(JSON.stringify(body), { status: 429, headers });
}

export function handleOptionsPreflight(
  req: Request,
  url: URL,
  config: OcxConfig,
): Response {
  const managementPreflight =
    url.pathname.startsWith("/api/") || url.pathname === "/metrics";
  const allowed = managementPreflight
    ? isAllowedManagementOrigin(req, config)
    : isAllowedRequestOrigin(req, config);
  if (!allowed) {
    return new Response(null, { status: 403, headers: corsHeaders() });
  }
  return new Response(null, {
    status: 204,
    headers: managementPreflight
      ? managementCorsHeaders(req, config)
      : corsHeaders(req, config),
  });
}

function checkDataPlaneAuth(
  req: Request,
  config: OcxConfig,
  mode: DataPlaneAuthMode,
) {
  const missingAuthResponse = () =>
    mode === "anthropic"
      ? anthropicErrorResponse(
          401,
          "opencodex API key required",
          "authentication_error",
        )
      : formatErrorResponse(
          401,
          "authentication_error",
          "opencodex API key required",
        );
  return resolveRequestDataPlaneCredential(
    req,
    config,
    mode,
    missingAuthResponse,
  );
}

export function admitDataPlaneRequest(
  ctx: ServerRuntimeContext,
  req: Request,
  requestServer: Server<WsData>,
  opts: DataPlaneAdmissionOptions,
): DataPlaneAdmissionResult {
  const { config, admission } = ctx;
  const wrap = opts.wrap ?? ((r: Response) => withCors(r, req, config));
  if (opts.checkDraining && isDraining()) {
    return { ok: false, response: drainingResponse(req, config) };
  }
  const gate = admission.gate(opts.surface, req, requestServer);
  if (gate.preAuthDeny) {
    return { ok: false, response: wrap(gate.preAuthDeny) };
  }
  const authResult = checkDataPlaneAuth(req, config, opts.authMode);
  if (!authResult.ok) {
    return {
      ok: false,
      response: wrap(
        gate.authFailed(authResult.response) ?? authResult.response,
      ),
    };
  }
  const apiKey =
    authResult.credential?.kind === "api_key"
      ? authResult.credential.entry
      : undefined;
  if (!isAllowedRequestOrigin(req, config)) {
    const originResponse =
      opts.authMode === "anthropic"
        ? anthropicErrorResponse(
            403,
            opts.originMessage ?? "cross-origin data-plane request blocked",
            "permission_error",
          )
        : formatErrorResponse(
            403,
            "origin_rejected",
            opts.originMessage ?? "cross-origin data-plane request blocked",
          );
    return { ok: false, response: wrap(originResponse) };
  }
  if (opts.budget) {
    const budgetDeny = budgetBlockResponse(req, config, opts.budget, apiKey);
    if (budgetDeny) return { ok: false, response: budgetDeny };
  }
  if (!opts.skipCommit) {
    const rateDeny = gate.commit();
    if (rateDeny) return { ok: false, response: wrap(rateDeny) };
  }
  return { ok: true, gate, ...(apiKey ? { apiKey } : {}) };
}
