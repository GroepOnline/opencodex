/**
 * ProviderWorkspaceShell — the workspace chrome (WP080b): search, filter
 * popover (status/pricing/type/sort), grouped rail with keyboard navigation,
 * empty state, and a render-prop `detail` slot. Detail/Overview panel bodies
 * arrive in WP090/091; until then the slot renders a real placeholder message.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useT } from "../../i18n/shared";
import { IconFilter, IconSearch } from "../../icons";
import {
  applyActiveAccountReauth,
  buildProviderWorkspace,
  hideRedundantChatGptForwardProviders,
  isFreeProvider,
  sortWorkspaceItems,
  type ProviderSortMode,
  type WorkspaceItem,
  type OAuthAccountPresence,
  type WorkspaceProvider,
  type WorkspaceSections,
} from "../../provider-workspace/catalog";
import { providerKind } from "../../provider-workspace/kind";
import { readJsonIfOk, readJsonOrThrow } from "../../fetch-json";
import {
  readSessionListCache,
  writeSessionListCache,
} from "../../session-list-cache";
import {
  countAvailableModels,
  parseAvailableModels,
  parseLiveModelCounts,
  parseSelectedModels,
  type ProviderAvailableModels,
  type ProviderLiveModelCounts,
  type ProviderModelCounts,
  type ProviderSelectedModels,
} from "../../provider-workspace/usage";
import type { ProviderQuotaReportView } from "../../provider-workspace/report";
import { useProviderQuotas } from "./use-provider-quotas";
import { formatProviderDisplayName } from "../../provider-icons";
import type {
  AddProviderIntent,
  PricingFilter,
  ProviderModelUsageRow,
  ProviderUsageTotals,
  StatusFilter,
  TypeFilter,
} from "./types";
import ProviderOverviewDashboard from "./ProviderOverviewDashboard";
import ProviderWorkspaceEmptyState from "./ProviderWorkspaceEmptyState";
import ProviderWorkspaceFilterMenu from "./ProviderWorkspaceFilterMenu";
import ProviderWorkspaceRailList from "./ProviderWorkspaceRailList";
import ProviderJsonEditor, { type JsonEditorState } from "./ProviderJsonEditor";

/** Detail-slot data plumbed per selected provider (props-down; no shared hook). */
export interface DetailSlotData {
  usageTotals?: import("./types").ProviderUsageTotals;
  modelUsage?: ProviderModelUsageRow[];
  quotaReport?: ProviderQuotaReportView;
  availableModels: string[];
  /** Did the last successful discovery return rows? Server-reported, never inferred. */
  hasLiveModels: boolean;
  selectedModels: string[];
  modelsLoading: boolean;
  modelsLoadFailed: boolean;
  onRetryModels?: () => void;
  /** Active weekly/inference-cap cooldown for this provider, if any. */
  capCooldown?: import("../../pages/providers-shared").ProviderCapCooldown;
  quotaRefreshing?: boolean;
  quotaFailed?: boolean;
  onRefreshQuota?: () => void;
}

export default function ProviderWorkspaceShell({
  providers,
  apiBase,
  defaultProvider,
  selectedName,
  onSelect,
  onRemoveProvider,
  onAddProvider,
  onEditConfig,
  jsonEditor,
  jsonSaving = false,
  modelsRefreshToken = 0,
  activeAccountNeedsReauth,
  oauthAccountPresence,
  providerCooldowns,
  availability,
  /** Stable key of active OAuth account ids — refetch overview quotas after account switch. */
  quotaRefreshKey = "",
  detail,
}: {
  providers: Record<string, WorkspaceProvider>;
  apiBase: string;
  defaultProvider: string;
  selectedName: string | null;
  onSelect: (name: string | null) => void;
  /** WP4: mouse accelerator for deleting a provider straight from the rail. */
  onRemoveProvider?: (name: string) => void;
  onAddProvider?: (intent?: AddProviderIntent) => void;
  onEditConfig?: () => void;
  jsonEditor?: JsonEditorState;
  jsonSaving?: boolean;
  /** Bump after login/config changes so /api/selected-models is refetched. */
  modelsRefreshToken?: number;
  activeAccountNeedsReauth?: Record<string, boolean>;
  oauthAccountPresence?: OAuthAccountPresence;
  /** Active weekly/inference-cap cooldowns from /api/config. */
  providerCooldowns?: Record<
    string,
    import("../../pages/providers-shared").ProviderCapCooldown
  >;
  /** Live routing read-model from GET /api/availability. */
  availability?: import("../../pages/providers-shared").AvailabilityProviderView[];
  /**
   * Explicit active-account identity key (e.g. `anthropic:<id>|…`). Prefer this over
   * `activeAccountNeedsReauth` object identity so healthy account switches still refresh.
   */
  quotaRefreshKey?: string;
  /** Detail body for the selected provider (WP090); a placeholder renders when absent. */
  detail?: (item: WorkspaceItem, data: DetailSlotData) => ReactNode;
}) {
  const t = useT();
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>({
    ready: true,
    needsSetup: true,
    disabled: true,
  });
  const [pricingFilter, setPricingFilter] = useState<PricingFilter>({
    free: true,
    paid: true,
  });
  const [typeFilter, setTypeFilter] = useState<TypeFilter>({
    cloud: true,
    local: true,
    selfHosted: true,
    login: true,
  });
  const [sortMode, setSortMode] = useState<ProviderSortMode>("az");
  const [filterOpen, setFilterOpen] = useState(false);
  const [railFocusName, setRailFocusName] = useState<string | null>(null);
  const [modelCounts, setModelCounts] = useState<ProviderModelCounts>({});
  const [availableModels, setAvailableModels] =
    useState<ProviderAvailableModels>({});
  const [liveModelCounts, setLiveModelCounts] =
    useState<ProviderLiveModelCounts>({});
  const [selectedModels, setSelectedModels] = useState<ProviderSelectedModels>(
    {},
  );
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsLoadFailed, setModelsLoadFailed] = useState(false);
  const quotasCacheKey = `ocx.providers.quotas.v1:${apiBase}`;
  const usageCacheKey = `ocx.providers.usage.v1:${apiBase}`;
  const [usageTotals, setUsageTotals] = useState<
    Record<string, ProviderUsageTotals>
  >(
    () =>
      readSessionListCache<{ totals: Record<string, ProviderUsageTotals> }>(
        usageCacheKey,
      )?.totals ?? {},
  );
  const [usageModels, setUsageModels] = useState<
    Record<string, ProviderModelUsageRow[]>
  >(
    () =>
      readSessionListCache<{ models: Record<string, ProviderModelUsageRow[]> }>(
        usageCacheKey,
      )?.models ?? {},
  );
  const [usageLoading, setUsageLoading] = useState(
    () => !readSessionListCache(usageCacheKey),
  );
  const [modelsLoadEpoch, setModelsLoadEpoch] = useState(0);
  const filterWrapRef = useRef<HTMLDivElement>(null);

  const sections = useMemo(() => {
    const base = buildProviderWorkspace(
      hideRedundantChatGptForwardProviders(providers),
      oauthAccountPresence,
    );
    return applyActiveAccountReauth(base, activeAccountNeedsReauth ?? {});
  }, [providers, oauthAccountPresence, activeAccountNeedsReauth]);

  const retryModels = useCallback(() => {
    setModelsLoadEpoch((epoch) => epoch + 1);
  }, []);

  useEffect(() => {
    // Deferred load (matches Models/Usage/ClaudeCode): avoids synchronous setState
    // inside the effect, per the react-hooks/set-state-in-effect lint gate.
    let cancelled = false;
    const timeout = window.setTimeout(() => {
      setModelsLoading(true);
      void (async () => {
        try {
          const res = await fetch(`${apiBase}/api/selected-models`);
          const data = await readJsonOrThrow(res);
          if (cancelled) return;
          setModelCounts(countAvailableModels(data));
          setAvailableModels(parseAvailableModels(data));
          setLiveModelCounts(parseLiveModelCounts(data));
          setSelectedModels(parseSelectedModels(data));
          setModelsLoadFailed(false);
        } catch {
          if (cancelled) return;
          setModelsLoadFailed(true);
        } finally {
          if (!cancelled) setModelsLoading(false);
        }
      })();
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [apiBase, modelsRefreshToken, modelsLoadEpoch]);

  useEffect(() => {
    let cancelled = false;
    const timeout = window.setTimeout(() => {
      // Keep last-good paint when sessionStorage already seeded — don't flash loading skeletons.
      // Read inside the effect (keyed by usageCacheKey) so the seed check stays correct without
      // closing over an unstable cachedUsage render value.
      if (!readSessionListCache(usageCacheKey)) setUsageLoading(true);
      void fetch(`${apiBase}/api/usage?range=30d`)
        .then((r) =>
          readJsonIfOk<{
            providers?: Array<{
              provider: string;
              requests: number;
              totalTokens?: number;
            }>;
            models?: Array<{
              provider: string;
              model: string;
              resolvedModel?: string;
              requests: number;
              totalTokens: number;
              inputTokens: number;
              outputTokens: number;
              shareRatio: number;
              estimatedCostUsd?: number;
            }>;
          }>(r),
        )
        .then((data) => {
          if (cancelled || !data) return;
          const byProvider: Record<string, ProviderUsageTotals> = {};
          for (const p of data.providers ?? [])
            byProvider[p.provider] = {
              requests: p.requests,
              totalTokens: p.totalTokens,
            };
          setUsageTotals(byProvider);
          // Group model rows by provider
          const byProviderModels: Record<string, ProviderModelUsageRow[]> = {};
          for (const m of data.models ?? []) {
            const key = m.provider;
            if (!byProviderModels[key]) byProviderModels[key] = [];
            byProviderModels[key].push({
              model: m.model,
              ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
              requests: m.requests,
              totalTokens: m.totalTokens,
              inputTokens: m.inputTokens,
              outputTokens: m.outputTokens,
              shareRatio: m.shareRatio,
              ...(m.estimatedCostUsd !== undefined
                ? { estimatedCostUsd: m.estimatedCostUsd }
                : {}),
            });
          }
          setUsageModels(byProviderModels);
          writeSessionListCache(usageCacheKey, {
            totals: byProvider,
            models: byProviderModels,
          });
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setUsageLoading(false);
        });
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [apiBase, usageCacheKey]);

  useEffect(() => {
    if (!filterOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (
        filterWrapRef.current &&
        !filterWrapRef.current.contains(e.target as Node)
      )
        setFilterOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFilterOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [filterOpen]);

  const allItems = useMemo(
    () => [...sections.ready, ...sections.needsSetup, ...sections.disabled],
    [sections],
  );
  const freeCount = useMemo(
    () => allItems.filter(isFreeProvider).length,
    [allItems],
  );

  // Per-provider quota fan-out (design-system opencodex brief): each card fetches
  // independently so a slow provider never blocks another. The controller owns race
  // protection, dedupe, bounded backoff, and the VERS/VEROUDERD stale ticker.
  const providerNames = useMemo(
    () => Object.keys(hideRedundantChatGptForwardProviders(providers)).sort(),
    [providers],
  );
  const { cards: quotaCards, refresh: refreshQuota } = useProviderQuotas({
    apiBase,
    providers: providerNames,
    cacheKey: quotasCacheKey,
  });
  const quotaReports = useMemo(() => {
    const map: Record<string, ProviderQuotaReportView> = {};
    for (const [name, card] of Object.entries(quotaCards)) {
      if (card.report) map[name] = card.report;
    }
    return map;
  }, [quotaCards]);
  const quotasLoading = useMemo(
    () => Object.values(quotaCards).some((c) => c.status === "loading"),
    [quotaCards],
  );
  // An active-account switch changes which quota each provider should show; re-probe
  // every card (force bypasses dedupe + server cache so the new account's data lands).
  const quotaRefreshMountedRef = useRef(false);
  useEffect(() => {
    if (!quotaRefreshMountedRef.current) {
      quotaRefreshMountedRef.current = true;
      return;
    }
    refreshQuota(undefined, { force: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- quotaRefreshKey is the identity
  }, [quotaRefreshKey]);
  const paidCount = allItems.length - freeCount;
  const typeCounts = useMemo(() => {
    const counts = { cloud: 0, local: 0, selfHosted: 0, login: 0 };
    for (const item of allItems) counts[providerKind(item)] += 1;
    return counts;
  }, [allItems]);

  const filteredSections = useMemo((): WorkspaceSections => {
    const q = search.trim().toLowerCase();
    const byQueryAndFacets = (items: WorkspaceItem[]) => {
      const filtered = items.filter((p) => {
        if (
          q &&
          !p.name.toLowerCase().includes(q) &&
          !p.adapter.toLowerCase().includes(q)
        )
          return false;
        const free = isFreeProvider(p);
        if (free && !pricingFilter.free) return false;
        if (!free && !pricingFilter.paid) return false;
        if (!typeFilter[providerKind(p)]) return false;
        return true;
      });
      return sortWorkspaceItems(filtered, sortMode);
    };
    return {
      ready: statusFilter.ready ? byQueryAndFacets(sections.ready) : [],
      needsSetup: statusFilter.needsSetup
        ? byQueryAndFacets(sections.needsSetup)
        : [],
      disabled: statusFilter.disabled
        ? byQueryAndFacets(sections.disabled)
        : [],
    };
  }, [sections, search, statusFilter, pricingFilter, typeFilter, sortMode]);

  const filterActive =
    !statusFilter.ready ||
    !statusFilter.needsSetup ||
    !statusFilter.disabled ||
    !pricingFilter.free ||
    !pricingFilter.paid ||
    !typeFilter.cloud ||
    !typeFilter.local ||
    !typeFilter.selfHosted ||
    !typeFilter.login ||
    sortMode !== "az";

  const resetFilters = () => {
    setStatusFilter({ ready: true, needsSetup: true, disabled: true });
    setPricingFilter({ free: true, paid: true });
    setTypeFilter({ cloud: true, local: true, selfHosted: true, login: true });
    setSortMode("az");
  };

  const selectedItem = useMemo(
    () =>
      selectedName
        ? (allItems.find((p) => p.name === selectedName) ?? null)
        : null,
    [selectedName, allItems],
  );

  if (allItems.length === 0 && !jsonEditor?.open) {
    return <ProviderWorkspaceEmptyState onAddProvider={onAddProvider} />;
  }

  return (
    <div className="pws-shell-container">
      <div className="pws-root">
        <aside className="pws-rail" aria-label={t("pws.providerList")}>
          <div className="pws-search-row">
            <div className="pws-search-wrap">
              <IconSearch
                className="pws-search-icon"
                width={15}
                height={15}
                aria-hidden="true"
              />
              <input
                type="search"
                className="input pws-search-input"
                placeholder={t("pws.searchPlaceholder")}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label={t("pws.searchPlaceholder")}
              />
            </div>
            <div className="pws-filter-wrap" ref={filterWrapRef}>
              <button
                type="button"
                className={`pws-filter-btn${filterActive || filterOpen ? " pws-filter-btn--active" : ""}`}
                onClick={() => setFilterOpen((open) => !open)}
                aria-label={t("pws.filterAria")}
                aria-expanded={filterOpen}
                aria-controls="pws-provider-filters"
              >
                <IconFilter width={18} height={18} aria-hidden="true" />
                {filterActive && (
                  <span className="pws-filter-dot" aria-hidden="true" />
                )}
              </button>
              {filterOpen && (
                <ProviderWorkspaceFilterMenu
                  sections={sections}
                  statusFilter={statusFilter}
                  pricingFilter={pricingFilter}
                  typeFilter={typeFilter}
                  sortMode={sortMode}
                  freeCount={freeCount}
                  paidCount={paidCount}
                  typeCounts={typeCounts}
                  isFilterActive={filterActive}
                  setStatusFilter={setStatusFilter}
                  setPricingFilter={setPricingFilter}
                  setTypeFilter={setTypeFilter}
                  setSortMode={setSortMode}
                  onResetFilters={resetFilters}
                />
              )}
            </div>
          </div>
          <ProviderWorkspaceRailList
            filteredSections={filteredSections}
            allItems={allItems}
            search={search}
            isFilterActive={filterActive}
            selectedName={selectedName}
            railFocusName={railFocusName}
            onRailFocus={setRailFocusName}
            onSelect={onSelect}
            onRemoveProvider={onRemoveProvider}
            modelCounts={modelCounts}
            defaultProvider={defaultProvider}
            providerCooldowns={providerCooldowns}
          />
        </aside>
        <main className="pws-main" aria-label={t("pws.workspaceMainAria")}>
          {jsonEditor?.open ? (
            <ProviderJsonEditor
              editor={jsonEditor}
              providerName={t("nav.providers")}
              saving={jsonSaving}
              onSave={() => {
                void jsonEditor.onSave();
              }}
            />
          ) : selectedItem ? (
            (detail?.(selectedItem, {
              usageTotals: usageTotals[selectedItem.name],
              modelUsage: usageModels[selectedItem.name],
              quotaReport: quotaReports[selectedItem.name],
              availableModels: availableModels[selectedItem.name] ?? [],
              hasLiveModels: (liveModelCounts[selectedItem.name] ?? 0) > 0,
              selectedModels: selectedModels[selectedItem.name] ?? [],
              modelsLoading,
              modelsLoadFailed,
              onRetryModels: retryModels,
              capCooldown: providerCooldowns?.[selectedItem.name],
              quotaRefreshing:
                quotaCards[selectedItem.name]?.status === "loading",
              quotaFailed: quotaCards[selectedItem.name]?.status === "error",
              onRefreshQuota: () =>
                refreshQuota(selectedItem.name, { force: true }),
            }) ?? (
              <div className="pws-detail-placeholder">
                <h3>{formatProviderDisplayName(selectedItem.name)}</h3>
                <p className="muted">{t("pws.detailComingSoon")}</p>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => onSelect(null)}
                >
                  {t("modal.back")}
                </button>
              </div>
            ))
          ) : (
            <ProviderOverviewDashboard
              sections={sections}
              quotaCards={quotaCards}
              usageTotals={usageTotals}
              providerCooldowns={providerCooldowns}
              availability={availability}
              usageLoading={usageLoading}
              quotasLoading={quotasLoading}
              onSelectProvider={(name) => onSelect(name)}
              onRefreshQuota={(name) => refreshQuota(name, { force: true })}
              onEditConfig={onEditConfig}
            />
          )}
        </main>
      </div>
    </div>
  );
}
