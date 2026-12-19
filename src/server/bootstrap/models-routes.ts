import type { Server } from "bun";
import {
  buildDesktop3pRegistry,
  readAppliedDesktop3pLibrary,
} from "../../claude/desktop-3p";
import { websocketsEnabled } from "../../config";
import type { OcxApiKeyEntry } from "../../api-key-types";
import type { OcxConfig } from "../../types";
import { isModelAllowedForApiKey } from "../api-key-policy";
import { jsonResponse, withCors, withNoStore } from "../auth-cors";
import { fetchAllModels } from "../management-api";
import type { WsData } from "../ws-bridge";
import { admitDataPlaneRequest, type ServerRuntimeContext } from "./middleware";

type OrderedModel = Awaited<ReturnType<typeof fetchAllModels>>[number];

async function handleAnthropicModelsList(
  req: Request,
  url: URL,
  config: OcxConfig,
  goOrdered: OrderedModel[],
  visibleNativeSlugs: (cfg: OcxConfig) => string[],
  apiKey?: OcxApiKeyEntry,
): Promise<Response> {
  if (config.claudeCode?.enabled === false) {
    return jsonResponse({ data: [] }, 200, req, config);
  }
  buildDesktop3pRegistry(
    [...visibleNativeSlugs(config)],
    goOrdered.map((m) => ({
      provider: m.provider,
      id: m.id,
      contextWindow: m.contextWindow,
    })),
    config.claudeCode?.desktopProfile,
  );
  const { buildAnthropicModelInfos } = await import("../../claude/model-info");
  const { resolveAutoContext } = await import("../../claude/context-windows");
  const { activeDesktop3pAlias } = await import("../../claude/desktop-3p");
  const idsParam = url.searchParams.get("ids");
  const idStyle =
    idsParam === "cli"
      ? ("readable" as const)
      : idsParam === "desktop"
        ? ("desktop3p" as const)
        : /^claude-code\//i.test(req.headers.get("user-agent") ?? "")
          ? ("readable" as const)
          : ("desktop3p" as const);
  const rawData = buildAnthropicModelInfos(
    [...visibleNativeSlugs(config)],
    goOrdered,
    resolveAutoContext(config.claudeCode),
    idStyle,
    activeDesktop3pAlias,
  );
  const data = apiKey?.allowedModels
    ? rawData.filter((item) => isModelAllowedForApiKey(apiKey, item.id))
    : rawData;
  return jsonResponse({ data }, 200, req, config);
}

async function handleCodexCatalogModels(
  req: Request,
  url: URL,
  config: OcxConfig,
  nativeSlugs: string[],
  goOrdered: OrderedModel[],
  apiKey?: OcxApiKeyEntry,
): Promise<Response> {
  const {
    applyNativeVisibility,
    buildCatalogEntries,
    disabledNativeSlugs,
    exactComboCatalogSlugs,
    loadCatalogTemplate,
  } = await import("../../codex/catalog");
  const { authoritativeNativeEntriesBySlug, discoverNativeOpenAiCatalog } =
    await import("../../codex/catalog/native-discovery");
  const requestedClientVersion =
    url.searchParams.get("client_version")?.trim() || null;
  const liveNative = await discoverNativeOpenAiCatalog(config, {
    resolveClientVersion: () => requestedClientVersion,
  });
  const authoritativeNativeEntries = authoritativeNativeEntriesBySlug(
    liveNative.models as { slug?: unknown }[],
  );
  const authoritativeNativeSlugs = new Set(authoritativeNativeEntries.keys());
  const codexNativeSlugs = [
    ...new Set([...nativeSlugs, ...authoritativeNativeSlugs]),
  ];

  const maMode =
    config.multiAgentMode === "v1" || config.multiAgentMode === "v2"
      ? config.multiAgentMode
      : "default";
  const entries = buildCatalogEntries(
    loadCatalogTemplate(),
    codexNativeSlugs,
    goOrdered,
    config.subagentModels,
    websocketsEnabled(config),
    maMode as "v1" | "default" | "v2",
    exactComboCatalogSlugs(config),
    authoritativeNativeEntries,
  );
  const visibleModels = applyNativeVisibility(
    entries,
    disabledNativeSlugs(config),
    authoritativeNativeSlugs,
  );
  const filteredModels = apiKey?.allowedModels
    ? visibleModels.filter(
        (entry) =>
          typeof entry.slug === "string" &&
          isModelAllowedForApiKey(apiKey, entry.slug),
      )
    : visibleModels;
  return jsonResponse(
    {
      models: filteredModels,
    },
    200,
    req,
    config,
  );
}

export async function handleModelsRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  url: URL,
  requestServer: Server<WsData>,
): Promise<Response> {
  const { config } = ctx;
  const admitted = admitDataPlaneRequest(ctx, req, requestServer, {
    surface: "model-discovery",
    authMode: "api",
  });
  if (!admitted.ok) return admitted.response;

  const goModels = await fetchAllModels(config);
  const {
    nativeOpenAiSlugs,
    orderForSubagents,
    filterCatalogVisibleModels,
    filterClientCatalogModels,
    uniqueCatalogModelsForRawPublicList,
    visibleNativeSlugs,
  } = await import("../../codex/catalog");
  const nativeSlugs = nativeOpenAiSlugs();
  const goEnabled = filterClientCatalogModels(
    filterCatalogVisibleModels(goModels, config),
    config,
  );
  const goOrdered = orderForSubagents(goEnabled, config.subagentModels);
  const wantsAnthropicList =
    req.headers.get("anthropic-version") !== null ||
    url.searchParams.get("flavor") === "anthropic";
  if (wantsAnthropicList && !url.searchParams.has("client_version")) {
    return handleAnthropicModelsList(
      req,
      url,
      config,
      goOrdered,
      visibleNativeSlugs,
      admitted.apiKey,
    );
  }
  if (url.searchParams.has("client_version")) {
    return handleCodexCatalogModels(
      req,
      url,
      config,
      nativeSlugs,
      goOrdered,
      admitted.apiKey,
    );
  }
  const allModels = [
    ...visibleNativeSlugs(config).map((id) => ({
      id,
      object: "model",
      created: 0,
      owned_by: "openai",
    })),
    ...uniqueCatalogModelsForRawPublicList(goOrdered).map((m) => ({
      id: m.alias ?? `${m.provider}/${m.id}`,
      object: "model",
      created: 0,
      owned_by: m.owned_by ?? m.provider,
    })),
  ];
  const data = admitted.apiKey?.allowedModels
    ? allModels.filter((m) => isModelAllowedForApiKey(admitted.apiKey, m.id))
    : allModels;
  return jsonResponse({ object: "list", data }, 200, req, config);
}

export async function handleDesktop3pLibraryRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  requestServer: Server<WsData>,
): Promise<Response> {
  const { config } = ctx;
  const noStoreCors = (response: Response) =>
    withNoStore(withCors(response, req, config));
  const admitted = admitDataPlaneRequest(ctx, req, requestServer, {
    surface: "model-discovery",
    authMode: "data-plane-admission",
    wrap: noStoreCors,
  });
  if (!admitted.ok) return admitted.response;
  try {
    const library = readAppliedDesktop3pLibrary();
    if (!library.ok) {
      return noStoreCors(
        jsonResponse({ error: library.error }, library.status, req, config),
      );
    }
    return noStoreCors(jsonResponse(library, 200, req, config));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `[desktop-3p] failed to read applied library: ${message}\n`,
    );
    return noStoreCors(
      jsonResponse(
        { error: "Failed to read applied desktop library" },
        400,
        req,
        config,
      ),
    );
  }
}
