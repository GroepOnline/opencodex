import * as z from "zod/v4";
import { isValidCodexAccountNamespaceTarget } from "../codex/account-namespace-match";
import { DEFAULT_RATE_LIMIT_WEBSOCKET_CONCURRENCY } from "../ratelimit";
import { refineConfigSchema } from "./schema-refinements";
import { isValidProviderName } from "./validators";

export const providerConfigSchema = z
  .object({
    adapter: z.string().min(1),
    baseUrl: z.string().min(1),
    apiKeyTransport: z.enum(["x-api-key", "bearer"]).optional(),
    responsesPath: z.string().min(1).optional(),
    allowPrivateNetwork: z.boolean().optional(),
    codexAccountMode: z.enum(["pool", "direct"]).optional(),
    responsesItemIdRepair: z
      .object({
        message: z.array(z.string().min(1)).optional(),
        reasoning: z.array(z.string().min(1)).optional(),
        repairMissingTerminalIds: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .passthrough();

const CODEX_ACCOUNT_NAMESPACES_RECORD_ERROR =
  "codexAccountNamespaces must be a plain object mapping account selectors to Codex account ids";
const CODEX_ACCOUNT_NAMESPACE_KEY_ERROR =
  "account selectors must use 1-64 letters, numbers, dots, underscores, or hyphens and cannot be reserved JavaScript object keys";
const CODEX_ACCOUNT_NAMESPACE_TARGET_ERROR =
  "account selector targets must be @main or valid Codex pool-account ids";

export const codexAccountNamespacesSchema = z
  .custom<Record<string, unknown>>(
    (value): value is Record<string, unknown> =>
      !!value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null),
    { error: CODEX_ACCOUNT_NAMESPACES_RECORD_ERROR },
  )
  .superRefine((accountNamespaces, ctx) => {
    // Inspect raw own entries before z.record parses them; Zod omits __proto__ record keys.
    for (const [namespace, accountId] of Object.entries(accountNamespaces)) {
      if (!isValidProviderName(namespace)) {
        ctx.addIssue({
          code: "custom",
          path: [namespace],
          message: CODEX_ACCOUNT_NAMESPACE_KEY_ERROR,
        });
      }
      if (!isValidCodexAccountNamespaceTarget(accountId)) {
        ctx.addIssue({
          code: "custom",
          path: [namespace],
          message: CODEX_ACCOUNT_NAMESPACE_TARGET_ERROR,
        });
      }
    }
  })
  .pipe(z.record(z.string(), z.string()));

const RATE_LIMIT_SURFACE_NAMES = [
  "management",
  "responses-http",
  "responses-websocket",
  "chat-completions",
  "claude-messages",
  "images",
  "search",
  "live",
  "model-discovery",
  // Cross-surface: shared per-socket bucket for REJECTED credentials only.
  // Charged via AdmissionGate.authFailed(), never through commit().
  "failed-auth",
] as const;

const rateLimitSurfacePolicySchema = z
  .object({
    requestsPerMinute: z.number().positive().finite(),
    burst: z.number().int().min(1),
  })
  .strict();

/**
 * Canonical rate-limit settings (structure/plugin-metrics-ratelimit-benchmarks.md §3).
 * Strict on purpose: an unknown surface name or field is a hand-edit mistake that would
 * otherwise silently leave a surface unprotected, so it fails validation instead of passing
 * through. The HMAC principal secret is process-local and is deliberately NOT a config field.
 */
export const rateLimitConfigSchema = z
  .object({
    enabled: z.boolean(),
    loopbackBypass: z.boolean().optional(),
    maxBuckets: z.number().int().min(1).max(1_000_000).optional(),
    staleAfterMs: z.number().int().min(1).optional(),
    surfaces: z
      .partialRecord(
        z.enum(RATE_LIMIT_SURFACE_NAMES),
        rateLimitSurfacePolicySchema,
      )
      .optional(),
    websocket: z
      .object({
        perPrincipal: z.number().int().min(1).optional(),
        global: z.number().int().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((rateLimit, ctx) => {
    if (rateLimit.enabled !== true && rateLimit.loopbackBypass === true) {
      ctx.addIssue({
        code: "custom",
        path: ["loopbackBypass"],
        message: "loopbackBypass requires enabled: true",
      });
    }
    // Compare EFFECTIVE limits: an omitted value is resolved from the runtime default before the
    // check, so a partial override like `{ global: 1 }` cannot pass validation and then contradict
    // the default `perPrincipal` at runtime (the per-principal cap would never be reachable).
    const websocket = rateLimit.websocket;
    const effectivePerPrincipal =
      websocket?.perPrincipal ??
      DEFAULT_RATE_LIMIT_WEBSOCKET_CONCURRENCY.perPrincipal;
    const effectiveGlobal =
      websocket?.global ?? DEFAULT_RATE_LIMIT_WEBSOCKET_CONCURRENCY.global;
    if (effectivePerPrincipal > effectiveGlobal) {
      const perPrincipalLabel =
        websocket?.perPrincipal !== undefined
          ? String(websocket.perPrincipal)
          : `${DEFAULT_RATE_LIMIT_WEBSOCKET_CONCURRENCY.perPrincipal} (default)`;
      const globalLabel =
        websocket?.global !== undefined
          ? String(websocket.global)
          : `${DEFAULT_RATE_LIMIT_WEBSOCKET_CONCURRENCY.global} (default)`;
      ctx.addIssue({
        code: "custom",
        path: [
          "websocket",
          websocket?.perPrincipal !== undefined ? "perPrincipal" : "global",
        ],
        message: `websocket.perPrincipal must not exceed websocket.global (effective perPrincipal ${perPrincipalLabel}, global ${globalLabel})`,
      });
    }
    for (const [surface, policy] of Object.entries(rateLimit.surfaces ?? {})) {
      if (policy && policy.burst > 1_000_000) {
        ctx.addIssue({
          code: "custom",
          path: ["surfaces", surface, "burst"],
          message: "burst must not exceed 1000000",
        });
      }
    }
  });

export const budgetConfigSchema = z
  .object({
    tokenDaily: z.number().int().positive().optional(),
    tokenWeekly: z.number().int().positive().optional(),
    costDailyEur: z.number().finite().positive().optional(),
    alertActions: z.array(z.enum(["log", "posthog", "webhook"])).optional(),
    webhookUrl: z
      .string()
      .trim()
      .min(1)
      .refine(
        (value) => {
          try {
            const parsed = new URL(value);
            return parsed.protocol === "https:" && Boolean(parsed.hostname);
          } catch {
            return false;
          }
        },
        { message: "webhookUrl must be a valid https:// URL" },
      )
      .optional(),
    webhookSecret: z.string().trim().min(1).optional(),
    enforcementMode: z.enum(["alert", "block"]).optional(),
  })
  .strict();

export const configSchema = z
  .object({
    port: z.number().int().min(0).max(65535).default(10100),
    // A blank hostname degrades to undefined rather than failing the parse. `getDefaultConfig()`
    // carries no `hostname` key, so the backup-and-defaults repair path below cannot merge one
    // away — a hand-edited `"hostname": ""` would fail twice and reset providers/apiKeys to
    // defaults, which is strictly worse than the bind bug this validation exists for. Degrading
    // is safe: startServer() already falls back to 127.0.0.1 for a missing hostname. Write-time
    // rejection lives in validateConfigCandidate() so bad values still surface to the caller.
    hostname: z.string().trim().min(1).optional().catch(undefined),
    // "local" (default) runs the gateway here; "external" makes this host a client
    // of a gateway published elsewhere (tunnel/socket unit/another box). Degrades on
    // a typo instead of resetting providers — a bad role value must never wipe state.
    gatewayMode: z.enum(["local", "external"]).optional().catch(undefined),
    providers: z.record(z.string(), providerConfigSchema),
    defaultProvider: z.string().min(1).default("openai"),
    openaiProviderTierVersion: z.union([z.literal(1), z.literal(2)]).optional(),
    // Missing on every live file. Invalid values degrade instead of failing the
    // whole parse — a typo must never trip backup-and-defaults and wipe providers.
    schemaVersion: z.number().int().positive().optional().catch(undefined),
    providerContextCaps: z
      .record(z.string(), z.number().int().positive())
      .optional(),
    contextCapValue: z.number().int().positive().optional(),
    multiAgentGuidanceEnabled: z.boolean().optional(),
    // These selections pre-date schema validation and used to pass through as
    // unknown fields. Invalid hand edits must disable only the optional
    // delegation/native-default feature, not reject the whole config and hide
    // otherwise valid providers, accounts, or the configured listen port.
    injectionModel: z.string().optional().catch(undefined),
    injectionEffort: z.string().optional().catch(undefined),
    syncCodexSubagentDefaults: z.boolean().optional().catch(undefined),
    codexShimAutoRestore: z.boolean().optional(),
    pausedCodexAccountIds: z
      .array(z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/))
      .optional(),
    codexAccountNamespaces: codexAccountNamespacesSchema.optional(),
    // Model ids excluded from the Grok Build managed block (dashboard switches).
    grokExcludedModels: z.array(z.string()).optional(),
    // Invalid values degrade to undefined ("auto") instead of failing the whole
    // parse: a hand-edited typo must never trip the backup-and-defaults repair
    // path below and wipe providers/pool accounts. Warning emitted in loadConfig.
    streamMode: z
      .enum(["auto", "legacy-tee", "eager-relay"])
      .optional()
      .catch(undefined),
    /** Opt-in client picker hide for provider-level death. Default false (passthrough / unset). */
    hideUnavailableModels: z.boolean().optional(),
    /** Consecutive discovery fails before client hide. Default 3 when hide is enabled. */
    hideUnavailableAfterDiscoveryFails: z.number().int().min(1).optional(),
    /** Optional admission-aware rate limiting. Absent = disabled (backward compatible). */
    rateLimit: rateLimitConfigSchema.optional(),
    /** Optional usage-derived token/cost budgets, webhooks, and enforcement. */
    budgets: budgetConfigSchema.optional(),
  })
  .passthrough()
  .superRefine(refineConfigSchema);
