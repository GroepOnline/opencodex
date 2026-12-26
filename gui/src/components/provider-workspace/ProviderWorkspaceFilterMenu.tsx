import { useId, type Dispatch, type SetStateAction } from "react";
import { useT } from "../../i18n/shared";
import type {
  ProviderSortMode,
  WorkspaceSections,
} from "../../provider-workspace/catalog";
import type { PricingFilter, StatusFilter, TypeFilter } from "./types";

const SORT_DEFS: {
  id: ProviderSortMode;
  labelKey:
    | "pws.sort.az"
    | "pws.sort.za"
    | "pws.sort.freePaid"
    | "pws.sort.paidFree"
    | "pws.sort.accountsFirst";
}[] = [
  { id: "az", labelKey: "pws.sort.az" },
  { id: "za", labelKey: "pws.sort.za" },
  { id: "free-paid", labelKey: "pws.sort.freePaid" },
  { id: "paid-free", labelKey: "pws.sort.paidFree" },
  { id: "accounts-first", labelKey: "pws.sort.accountsFirst" },
];

export default function ProviderWorkspaceFilterMenu({
  sections,
  statusFilter,
  pricingFilter,
  typeFilter,
  sortMode,
  freeCount,
  paidCount,
  typeCounts,
  isFilterActive,
  setStatusFilter,
  setPricingFilter,
  setTypeFilter,
  setSortMode,
  onResetFilters,
}: {
  sections: WorkspaceSections;
  statusFilter: StatusFilter;
  pricingFilter: PricingFilter;
  typeFilter: TypeFilter;
  sortMode: ProviderSortMode;
  freeCount: number;
  paidCount: number;
  typeCounts: Record<keyof TypeFilter, number>;
  isFilterActive: boolean;
  setStatusFilter: Dispatch<SetStateAction<StatusFilter>>;
  setPricingFilter: Dispatch<SetStateAction<PricingFilter>>;
  setTypeFilter: Dispatch<SetStateAction<TypeFilter>>;
  setSortMode: Dispatch<SetStateAction<ProviderSortMode>>;
  onResetFilters: () => void;
}) {
  const t = useT();
  const statusFilterHeadId = useId();
  const pricingFilterHeadId = useId();
  const typeFilterHeadId = useId();
  const statusFilterOptions = [
    {
      key: "ready" as const,
      label: t("pws.status.ready"),
      count: sections.ready.length,
    },
    {
      key: "needsSetup" as const,
      label: t("pws.status.needsSetup"),
      count: sections.needsSetup.length,
    },
    {
      key: "disabled" as const,
      label: t("prov.disabledBadge"),
      count: sections.disabled.length,
    },
  ];

  return (
    <div
      id="pws-provider-filters"
      className="pws-filter-menu"
      role="group"
      aria-label={t("pws.providerFiltersAria")}
    >
      <div className="pws-filter-title">{t("pws.filters")}</div>
      <div id={statusFilterHeadId} className="pws-filter-head">
        {t("pws.filterStatus")}
      </div>
      <div role="group" aria-labelledby={statusFilterHeadId}>
        {statusFilterOptions.map(({ key, label, count }) => (
          <label key={key} className="pws-filter-option">
            <input
              type="checkbox"
              checked={statusFilter[key]}
              onChange={() =>
                setStatusFilter((prev) => ({
                  ...prev,
                  [key]: !prev[key],
                }))
              }
            />
            <span className="pws-filter-label">{label}</span>
            <span className="pws-filter-count">{count}</span>
          </label>
        ))}
      </div>
      <div id={pricingFilterHeadId} className="pws-filter-head">
        {t("pws.pricing")}
      </div>
      <div role="group" aria-labelledby={pricingFilterHeadId}>
        <label className="pws-filter-option">
          <input
            type="checkbox"
            checked={pricingFilter.free}
            onChange={() =>
              setPricingFilter((prev) => ({
                ...prev,
                free: !prev.free,
              }))
            }
          />
          <span className="pws-filter-label">{t("modal.badge.free")}</span>
          <span className="pws-filter-count">{freeCount}</span>
        </label>
        <label className="pws-filter-option">
          <input
            type="checkbox"
            checked={pricingFilter.paid}
            onChange={() =>
              setPricingFilter((prev) => ({
                ...prev,
                paid: !prev.paid,
              }))
            }
          />
          <span className="pws-filter-label">{t("pws.paid")}</span>
          <span className="pws-filter-count">{paidCount}</span>
        </label>
      </div>
      <div id={typeFilterHeadId} className="pws-filter-head">
        {t("pws.filterType")}
      </div>
      <div role="group" aria-labelledby={typeFilterHeadId}>
        {[
          {
            key: "cloud" as const,
            label: t("pws.type.cloud"),
            count: typeCounts.cloud,
          },
          {
            key: "local" as const,
            label: t("pws.type.local"),
            count: typeCounts.local,
          },
          {
            key: "selfHosted" as const,
            label: t("pws.type.selfHosted"),
            count: typeCounts.selfHosted,
          },
          {
            key: "login" as const,
            label: t("pws.type.login"),
            count: typeCounts.login,
          },
        ].map(({ key, label, count }) => (
          <label key={key} className="pws-filter-option">
            <input
              type="checkbox"
              checked={typeFilter[key]}
              onChange={() =>
                setTypeFilter((prev) => ({
                  ...prev,
                  [key]: !prev[key],
                }))
              }
            />
            <span className="pws-filter-label">{label}</span>
            <span className="pws-filter-count">{count}</span>
          </label>
        ))}
      </div>
      <div className="pws-filter-head">{t("pws.sort")}</div>
      <div
        className="pws-sort-grid"
        role="group"
        aria-label={t("pws.sortProvidersAria")}
      >
        {SORT_DEFS.map((opt) => (
          <button
            key={opt.id}
            type="button"
            className={`pws-sort-btn${sortMode === opt.id ? " pws-sort-btn--active" : ""}`}
            onClick={() => setSortMode(opt.id)}
            aria-pressed={sortMode === opt.id}
          >
            {t(opt.labelKey)}
          </button>
        ))}
      </div>
      <div className="pws-filter-footer">
        <button
          type="button"
          className="link-btn"
          onClick={onResetFilters}
          disabled={!isFilterActive}
        >
          {t("pws.resetAll")}
        </button>
      </div>
    </div>
  );
}
