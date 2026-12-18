import {
  currentExternalCodexModelProvider,
  currentUserOwnedRootOpenaiBaseUrl,
  injectCodexConfig,
} from "./inject";
import {
  printProjectCodexConfigWarnings,
  groupProjectCodexConfigWarningsByPath,
  type ProjectCodexConfigWarning,
} from "./project-config-warnings";
import { refreshCodexModelCatalog } from "./refresh";
import { applyProxyEnv, loadConfig } from "../config";
import type { OcxConfig } from "../types";
import { collectOrcaCodexHomeDiagnostic } from "./home";
import {
  summarizeComboCatalogOmissions,
  type ComboCatalogOmission,
} from "./catalog/aggregation";
import { syncExternalOcxCatalog } from "./external-ocx-catalog";
import { getCodexHome } from "./paths";
import { activeDefaultCatalogPath } from "./catalog/parsing";

export interface CodexSyncResult {
  ok: boolean;
  added: number;
  catalogPath: string | null;
  catalogExists: boolean;
  catalogWritten: boolean;
  cacheSynced: boolean;
  message: string;
  warning?: string;
  comboOmissions?: ComboCatalogOmission[];
  nativeSubagentDefaultsWarning?: string;
  projectConfigWarnings?: ProjectCodexConfigWarning[];
  projectConfigGrouped?: { path: string; issues: string[]; bypass: string }[];
}

interface CodexSyncDeps {
  refreshCodexModelCatalog: typeof refreshCodexModelCatalog;
  injectCodexConfig: typeof injectCodexConfig;
  currentExternalCodexModelProvider?: typeof currentExternalCodexModelProvider;
  currentUserOwnedRootOpenaiBaseUrl?: typeof currentUserOwnedRootOpenaiBaseUrl;
  collectCodexHomeDiagnostic?: typeof collectOrcaCodexHomeDiagnostic;
  syncExternalOcxCatalog?: typeof syncExternalOcxCatalog;
}

const defaultDeps: CodexSyncDeps = {
  refreshCodexModelCatalog,
  injectCodexConfig,
};

function reportCodexHomeTarget(
  log: Pick<Console, "log" | "error"> | null,
  collectDiagnostic: typeof collectOrcaCodexHomeDiagnostic,
): void {
  if (!log) return;
  const target = collectDiagnostic();
  log.log(`   Target Codex home: ${target.effectiveCodexHome}`);
  if (target.warning) {
    log.error(`WARNING: ${target.warning}`);
    log.error(`Action: ${target.action}`);
  }
}

export async function syncModelsToCodex(
  port?: number,
  config: OcxConfig = loadConfig(),
  log: Pick<Console, "log" | "error"> | null = console,
  deps: CodexSyncDeps = defaultDeps,
): Promise<CodexSyncResult> {
  if (deps === defaultDeps) {
    try {
      getCodexHome();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Codex home validation failed";
      log?.error(message);
      return {
        ok: false,
        added: 0,
        catalogPath: null,
        catalogExists: false,
        catalogWritten: false,
        cacheSynced: false,
        message,
      };
    }
  }
  const p = port ?? config.port ?? 10100;
  const externalProvider = (
    deps.currentExternalCodexModelProvider ?? currentExternalCodexModelProvider
  )();
  if (externalProvider) {
    try {
      const remoteCatalog = await (
        deps.syncExternalOcxCatalog ?? syncExternalOcxCatalog
      )();
      if (remoteCatalog.handled) {
        // This provider already routes to a health-verified OCX proxy. The inject guard
        // deliberately preserves it, but its generic "NOT injected" warning is misleading
        // after a successful client catalog sync.
        const result = await deps.injectCodexConfig(p, config, {});
        const message = result.success
          ? `External OCX provider ${JSON.stringify(externalProvider)} verified; existing Codex routing preserved.`
          : result.message;
        const change =
          remoteCatalog.catalogWritten || remoteCatalog.cacheSynced
            ? "updated"
            : "unchanged";
        log?.log(
          `   ${remoteCatalog.models} models available from the central OCX catalog (${remoteCatalog.catalogPath}; ${change})`,
        );
        log?.log(message);
        reportCodexHomeTarget(
          log,
          deps.collectCodexHomeDiagnostic ?? collectOrcaCodexHomeDiagnostic,
        );
        return {
          ok: result.success,
          added: remoteCatalog.models,
          catalogPath: remoteCatalog.catalogPath,
          catalogExists: true,
          catalogWritten: remoteCatalog.catalogWritten,
          cacheSynced: remoteCatalog.cacheSynced,
          message,
          ...(result.nativeSubagentDefaultsWarning
            ? {
                nativeSubagentDefaultsWarning:
                  result.nativeSubagentDefaultsWarning,
              }
            : {}),
        };
      }
    } catch (error) {
      return {
        ok: false,
        added: 0,
        catalogPath: null,
        catalogExists: false,
        catalogWritten: false,
        cacheSynced: false,
        message: `OCX remote catalog sync failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const result = await deps.injectCodexConfig(p, config, {});
    log?.log(result.message);
    reportCodexHomeTarget(
      log,
      deps.collectCodexHomeDiagnostic ?? collectOrcaCodexHomeDiagnostic,
    );
    return {
      ok: result.success,
      added: 0,
      catalogPath: null,
      catalogExists: false,
      catalogWritten: false,
      cacheSynced: false,
      message: result.message,
      ...(result.nativeSubagentDefaultsWarning
        ? {
            nativeSubagentDefaultsWarning: result.nativeSubagentDefaultsWarning,
          }
        : {}),
    };
  }

  const userOwnedBaseUrl = (
    deps.currentUserOwnedRootOpenaiBaseUrl ?? currentUserOwnedRootOpenaiBaseUrl
  )();
  if (userOwnedBaseUrl) {
    // Routing and catalog ownership are atomic. Never refresh a catalog before this check.
    const result = await deps.injectCodexConfig(p, config, {});
    log?.log(result.message);
    reportCodexHomeTarget(
      log,
      deps.collectCodexHomeDiagnostic ?? collectOrcaCodexHomeDiagnostic,
    );
    return {
      ok: result.success,
      added: 0,
      catalogPath: null,
      catalogExists: false,
      catalogWritten: false,
      cacheSynced: false,
      message: result.message,
      ...(result.nativeSubagentDefaultsWarning
        ? {
            nativeSubagentDefaultsWarning: result.nativeSubagentDefaultsWarning,
          }
        : {}),
    };
  }

  applyProxyEnv(config); // `ocx ensure`/`ocx sync` fetch provider models outside the server process
  let added = 0;
  let catalogPath: string | null = null;
  let catalogPathForInjection: string | null | undefined;
  let catalogExists = false;
  let catalogWritten = false;
  let cacheSynced = false;
  let warning: string | undefined;
  let comboOmissions: ComboCatalogOmission[] = [];
  const canonicalCatalogPath = activeDefaultCatalogPath();

  try {
    const cat = await deps.refreshCodexModelCatalog(config, undefined, {
      catalogPath: canonicalCatalogPath,
    });
    added = cat.added;
    catalogExists = cat.catalogExists;
    catalogWritten = cat.catalogWritten;
    cacheSynced = cat.cacheSynced;
    // Existence alone is not authority. A sync that validated identical desired
    // bytes is trusted too; arbitrary pre-existing user catalogs are not.
    const managedCatalogReady =
      cat.catalogExists &&
      (cat.catalogWritten || cat.catalogValidated === true);
    catalogPathForInjection = managedCatalogReady ? cat.path : null;
    catalogPath = catalogPathForInjection;
    comboOmissions = cat.comboOmissions ?? [];
    if (cat.added > 0 && cat.catalogWritten) {
      log?.log(
        `   + ${cat.added} models appended to Codex catalog (${cat.path})`,
      );
    } else if (!cat.catalogExists) {
      warning =
        "catalog sync skipped: no Codex catalog source found; keeping Codex's native catalog.";
      log?.error(warning);
    } else if (!managedCatalogReady) {
      warning =
        "catalog sync did not materialize the managed OCX catalog; keeping Codex's native catalog.";
      log?.error(warning);
    }
    if (comboOmissions.length > 0) {
      // Individual omission lines already went through console.warn during gather;
      // keep a single summary on the sync logger to avoid duplicate stderr noise.
      const summary = summarizeComboCatalogOmissions(comboOmissions);
      log?.error(summary);
      warning = warning ? `${warning} ${summary}` : summary;
    }
  } catch (e) {
    warning = `catalog sync skipped: ${e instanceof Error ? e.message : String(e)}`;
    // Explicit null prevents inject from reusing a stale managed catalog after refresh failed.
    catalogPathForInjection = null;
    log?.error(warning);
  }

  const result = await deps.injectCodexConfig(p, config, {
    catalogPath: catalogPathForInjection,
  });
  log?.log(result.message);
  reportCodexHomeTarget(
    log,
    deps.collectCodexHomeDiagnostic ?? collectOrcaCodexHomeDiagnostic,
  );
  const projectConfigWarnings = printProjectCodexConfigWarnings(log, {
    cwd: process.cwd(),
  });
  return {
    ok: result.success,
    added,
    catalogPath,
    catalogExists,
    catalogWritten,
    cacheSynced,
    message: result.message,
    ...(warning ? { warning } : {}),
    ...(comboOmissions.length > 0 ? { comboOmissions } : {}),
    ...(result.nativeSubagentDefaultsWarning
      ? { nativeSubagentDefaultsWarning: result.nativeSubagentDefaultsWarning }
      : {}),
    ...(projectConfigWarnings.length > 0
      ? {
          projectConfigWarnings,
          projectConfigGrouped: groupProjectCodexConfigWarningsByPath(
            projectConfigWarnings,
          ),
        }
      : {}),
  };
}
