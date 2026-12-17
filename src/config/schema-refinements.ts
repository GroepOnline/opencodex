import * as z from "zod/v4";
import { parseDesktopProfile } from "../claude/desktop-profile";
import {
  CODEX_ACCOUNT_NAMESPACE_COMBO_ALIAS_COLLISION_ERROR,
  codexAccountNamespaceForModel,
  codexProviderNamespaceKey,
  MAIN_CODEX_ACCOUNT_NAMESPACE_TARGET,
} from "../codex/account-namespace-match";
import { COMBO_NAMESPACE, comboConfigIssues } from "../combos/types";
import { providerDestinationConfigError } from "../lib/destination-policy";
import { providerFallbackIssues } from "../providers/fallback";
import { OPENAI_CODEX_PROVIDER_ID } from "../providers/openai-tiers";
import { openRouterRoutingConfigError } from "../providers/openrouter-routing";
import type { OcxComboConfig, OcxProviderConfig } from "../types";
import {
  apiKeyTransportConfigError,
  booleanRecordConfigError,
  hasOwnProvider,
  isValidProviderName,
  modelAdapterRecordConfigError,
  positiveIntegerConfigError,
  positiveIntegerRecordConfigError,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  providerResponsesPathConfigError,
  reasoningSummaryDeliveryRecordConfigError,
} from "./validators";

const CODEX_ACCOUNT_NAMESPACE_ACCOUNT_ID_COLLISION_ERROR =
  "account selectors must not collide with configured Codex pool-account ids or account selector targets";

function configuredCodexPoolAccountIds(value: unknown): Set<string> {
  const accountIds = new Set<string>();
  if (!Array.isArray(value)) return accountIds;
  for (const account of value) {
    if (!account || typeof account !== "object" || Array.isArray(account))
      continue;
    const { id, isMain } = account as { id?: unknown; isMain?: unknown };
    if (typeof id === "string" && isMain !== true) accountIds.add(id);
  }
  return accountIds;
}

function validateClaudeCodeField(
  claudeCode: unknown,
  ctx: z.RefinementCtx,
): void {
  if (claudeCode === undefined) return;
  if (
    !claudeCode ||
    typeof claudeCode !== "object" ||
    Array.isArray(claudeCode)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["claudeCode"],
      message: "claudeCode must be an object",
    });
    return;
  }
  const claude = claudeCode as {
    desktopProfile?: unknown;
    agentRouting?: unknown;
  };
  if (
    claude.agentRouting !== undefined &&
    claude.agentRouting !== "pinned" &&
    claude.agentRouting !== "dynamic"
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["claudeCode", "agentRouting"],
      message: 'agentRouting must be "pinned" or "dynamic"',
    });
  }
  if (claude.desktopProfile !== undefined) {
    try {
      parseDesktopProfile(claude.desktopProfile);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        path: ["claudeCode", "desktopProfile"],
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function validateCodexAccountNamespaces(
  accountNamespaces: Record<string, string> | undefined,
  codexAccounts: unknown,
  providers: Record<string, unknown>,
  ctx: z.RefinementCtx,
): void {
  if (!accountNamespaces) return;
  const configuredAccountIds = configuredCodexPoolAccountIds(codexAccounts);
  const configuredProviderNamespaces = new Set(
    [COMBO_NAMESPACE, OPENAI_CODEX_PROVIDER_ID, ...Object.keys(providers)].map(
      codexProviderNamespaceKey,
    ),
  );
  const namespaceTargets = new Set(
    Object.values(accountNamespaces).filter(
      (accountId) => accountId !== MAIN_CODEX_ACCOUNT_NAMESPACE_TARGET,
    ),
  );
  for (const namespace of Object.keys(accountNamespaces)) {
    if (
      configuredProviderNamespaces.has(codexProviderNamespaceKey(namespace))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["codexAccountNamespaces", namespace],
        message:
          "account selectors must not collide with configured provider or combo namespaces",
      });
    }
    if (
      configuredAccountIds.has(namespace) ||
      namespaceTargets.has(namespace)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["codexAccountNamespaces", namespace],
        message: CODEX_ACCOUNT_NAMESPACE_ACCOUNT_ID_COLLISION_ERROR,
      });
    }
  }
}

function addProviderIssue(
  ctx: z.RefinementCtx,
  name: string,
  field: string,
  message: string | null,
): void {
  if (message) {
    ctx.addIssue({
      code: "custom",
      path: ["providers", name, field],
      message,
    });
  }
}

type ProviderEntry = Record<string, unknown> & {
  adapter: string;
  baseUrl: string;
  responsesPath?: string;
  codexAccountMode?: "pool" | "direct";
};

function validateProviderRoutingAndDestination(
  name: string,
  provider: ProviderEntry,
  providers: Record<string, ProviderEntry>,
  ctx: z.RefinementCtx,
): void {
  const openRouterRoutingError = openRouterRoutingConfigError(provider);
  if (openRouterRoutingError) {
    const field = openRouterRoutingError.startsWith("modelOpenRouterRouting")
      ? "modelOpenRouterRouting"
      : "openRouterRouting";
    addProviderIssue(ctx, name, field, openRouterRoutingError);
  }
  for (const issue of providerFallbackIssues(
    name,
    provider.fallback,
    providers as Record<string, OcxProviderConfig>,
  )) {
    ctx.addIssue({
      code: "custom",
      path: ["providers", name, ...issue.path],
      message: issue.message,
    });
  }
  if (Object.hasOwn(provider, "virtualModels")) {
    addProviderIssue(
      ctx,
      name,
      "virtualModels",
      "virtualModels is registry-only and must not be persisted",
    );
  }
  const baseUrlError = providerBaseUrlConfigError(provider.baseUrl);
  if (baseUrlError) {
    addProviderIssue(ctx, name, "baseUrl", baseUrlError);
  } else {
    addProviderIssue(
      ctx,
      name,
      "baseUrl",
      providerDestinationConfigError(name, provider),
    );
  }
  addProviderIssue(
    ctx,
    name,
    "responsesPath",
    providerResponsesPathConfigError(provider.responsesPath),
  );
  addProviderIssue(
    ctx,
    name,
    "headers",
    providerHeadersConfigError(provider.headers),
  );
  addProviderIssue(
    ctx,
    name,
    "apiKeyTransport",
    apiKeyTransportConfigError(provider as unknown as OcxProviderConfig),
  );
}

function validateProviderModelFields(
  name: string,
  provider: Record<string, unknown> & {
    adapter: string;
    baseUrl: string;
    codexAccountMode?: "pool" | "direct";
  },
  ctx: z.RefinementCtx,
): void {
  addProviderIssue(
    ctx,
    name,
    "modelAdapters",
    modelAdapterRecordConfigError(
      provider.modelAdapters,
      "modelAdapters",
      name,
      provider,
    ),
  );
  addProviderIssue(
    ctx,
    name,
    "modelMaxInputTokens",
    positiveIntegerRecordConfigError(
      provider.modelMaxInputTokens,
      "modelMaxInputTokens",
    ),
  );
  addProviderIssue(
    ctx,
    name,
    "modelSupportsReasoningSummaries",
    booleanRecordConfigError(
      provider.modelSupportsReasoningSummaries,
      "modelSupportsReasoningSummaries",
    ),
  );
  addProviderIssue(
    ctx,
    name,
    "modelReasoningSummaryDelivery",
    reasoningSummaryDeliveryRecordConfigError(
      provider.modelReasoningSummaryDelivery,
      provider.modelSupportsReasoningSummaries,
    ),
  );
  addProviderIssue(
    ctx,
    name,
    "defaultMaxOutputTokens",
    positiveIntegerConfigError(
      provider.defaultMaxOutputTokens,
      "defaultMaxOutputTokens",
    ),
  );
  addProviderIssue(
    ctx,
    name,
    "modelMaxOutputTokens",
    positiveIntegerRecordConfigError(
      provider.modelMaxOutputTokens,
      "modelMaxOutputTokens",
    ),
  );
  if (
    Object.hasOwn(provider, "codexAccountMode") &&
    provider.codexAccountMode !== undefined
  ) {
    // Persisted account mode is valid ONLY on the canonical built-in `openai` forward provider.
    // Old openai-multi rows stay parseable (they never carry a mode) so startup can migrate them.
    const canonicalOpenAiShape =
      name === "openai" &&
      provider.adapter === "openai-responses" &&
      provider.authMode === "forward" &&
      typeof provider.baseUrl === "string" &&
      provider.baseUrl.replace(/\/+$/, "") ===
        "https://chatgpt.com/backend-api/codex";
    if (!canonicalOpenAiShape) {
      addProviderIssue(
        ctx,
        name,
        "codexAccountMode",
        "codexAccountMode is valid only on the canonical built-in openai provider",
      );
    }
  }
}

function validateCombosField(
  combos: unknown,
  providers: Record<string, ProviderEntry>,
  accountNamespaces: Record<string, string> | undefined,
  ctx: z.RefinementCtx,
): void {
  if (combos === undefined) return;
  if (!combos || typeof combos !== "object" || Array.isArray(combos)) {
    ctx.addIssue({
      code: "custom",
      path: ["combos"],
      message: "combos must be an object",
    });
    return;
  }
  for (const [id, raw] of Object.entries(combos as Record<string, unknown>)) {
    const alias =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as { alias?: unknown }).alias
        : undefined;
    if (
      typeof alias === "string" &&
      codexAccountNamespaceForModel(accountNamespaces, alias.trim())
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["combos", id, "alias"],
        message: CODEX_ACCOUNT_NAMESPACE_COMBO_ALIAS_COLLISION_ERROR,
      });
    }
    // Pass the full map so cross-combo rules (alias uniqueness) apply at load time
    // too, not just via the management API; each combo is excluded from its own check.
    for (const issue of comboConfigIssues(
      id,
      raw,
      providers as Record<string, OcxProviderConfig>,
      {
        combos: combos as Record<string, OcxComboConfig>,
        excludeComboId: id,
      },
    )) {
      ctx.addIssue({
        code: "custom",
        path: ["combos", id, ...issue.path],
        message: issue.message,
      });
    }
  }
}

export function refineConfigSchema(
  config: {
    providers: Record<
      string,
      Record<string, unknown> & {
        adapter: string;
        baseUrl: string;
        responsesPath?: string;
        codexAccountMode?: "pool" | "direct";
      }
    >;
    defaultProvider: string;
    codexAccountNamespaces?: Record<string, string>;
    [key: string]: unknown;
  },
  ctx: z.RefinementCtx,
): void {
  validateClaudeCodeField(config.claudeCode, ctx);
  validateCodexAccountNamespaces(
    config.codexAccountNamespaces,
    config.codexAccounts,
    config.providers,
    ctx,
  );
  for (const name of Object.keys(config.providers)) {
    if (!isValidProviderName(name)) {
      ctx.addIssue({
        code: "custom",
        path: ["providers", name],
        message:
          "provider names must use letters, numbers, dot, underscore, or hyphen and cannot be reserved JavaScript object keys",
      });
    }
    const provider = config.providers[name]!;
    validateProviderRoutingAndDestination(
      name,
      provider,
      config.providers,
      ctx,
    );
    validateProviderModelFields(name, provider, ctx);
  }
  if (!hasOwnProvider(config.providers, config.defaultProvider)) {
    ctx.addIssue({
      code: "custom",
      path: ["defaultProvider"],
      message: "defaultProvider must exist in providers",
    });
  }
  validateCombosField(
    config.combos,
    config.providers,
    config.codexAccountNamespaces,
    ctx,
  );
}
