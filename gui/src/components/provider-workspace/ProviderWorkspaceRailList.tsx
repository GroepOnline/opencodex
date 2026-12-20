import { useT } from "../../i18n/shared";
import { IconSearch, IconTrash } from "../../icons";
import { formatProviderDisplayName } from "../../provider-icons";
import type {
  WorkspaceItem,
  WorkspaceSections,
} from "../../provider-workspace/catalog";
import type { ProviderModelCounts } from "../../provider-workspace/usage";
import type { ProviderCapCooldown } from "../../pages/providers-shared";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../primitives/empty";
import { RailRow } from "./ProviderRail";

export default function ProviderWorkspaceRailList({
  filteredSections,
  allItems,
  search,
  isFilterActive,
  selectedName,
  railFocusName,
  onRailFocus,
  onSelect,
  onRemoveProvider,
  modelCounts,
  defaultProvider,
  providerCooldowns,
}: {
  filteredSections: WorkspaceSections;
  allItems: WorkspaceItem[];
  search: string;
  isFilterActive: boolean;
  selectedName: string | null;
  railFocusName: string | null;
  onRailFocus: (name: string) => void;
  onSelect: (name: string) => void;
  onRemoveProvider?: (name: string) => void;
  modelCounts: ProviderModelCounts;
  defaultProvider: string;
  providerCooldowns?: Record<string, ProviderCapCooldown>;
}) {
  const t = useT();
  const railGroups = [
    {
      id: "ready",
      label: t("pws.status.ready"),
      count: filteredSections.ready.length,
      ariaLabel: t("pws.groupReady", { count: filteredSections.ready.length }),
      items: filteredSections.ready,
    },
    {
      id: "needs-setup",
      label: t("pws.status.needsSetup"),
      count: filteredSections.needsSetup.length,
      ariaLabel: t("pws.groupNeedsSetup", {
        count: filteredSections.needsSetup.length,
      }),
      items: filteredSections.needsSetup,
    },
    {
      id: "disabled",
      label: t("prov.disabledBadge"),
      count: filteredSections.disabled.length,
      ariaLabel: t("pws.groupDisabled", {
        count: filteredSections.disabled.length,
      }),
      items: filteredSections.disabled,
    },
  ];
  const visibleRailNames = railGroups.flatMap((group) =>
    group.items.map((item) => item.name),
  );
  const railTabbableName =
    railFocusName && visibleRailNames.includes(railFocusName)
      ? railFocusName
      : selectedName && visibleRailNames.includes(selectedName)
        ? selectedName
        : (visibleRailNames[0] ?? null);
  const duplicateDisplayNames = (() => {
    const counts = new Map<string, number>();
    for (const item of allItems) {
      const label = formatProviderDisplayName(item.name);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const duplicates = new Set<string>();
    for (const [label, count] of counts.entries()) {
      if (count > 1) duplicates.add(label);
    }
    return duplicates;
  })();

  return (
    <div
      className="pws-rail-list ocx-reveal-list"
      role="listbox"
      aria-label={t("pws.providersAria")}
      onKeyDown={(event) => {
        const options = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'),
        );
        if (options.length === 0) return;
        const active = document.activeElement as HTMLElement | null;
        const index = options.findIndex(
          (element) => element === active || element.contains(active),
        );
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const delta = event.key === "ArrowDown" ? 1 : -1;
          const next =
            index < 0
              ? delta > 0
                ? 0
                : options.length - 1
              : (index + delta + options.length) % options.length;
          options[next]?.focus();
          return;
        }
        if (event.key === "Home") {
          event.preventDefault();
          options[0]?.focus();
          return;
        }
        if (event.key === "End") {
          event.preventDefault();
          options[options.length - 1]?.focus();
        }
      }}
    >
      {Object.values(filteredSections).every((items) => items.length === 0) && (
        <Empty className="pws-rail-empty-state" role="status">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <IconSearch aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>
              {search
                ? t("pws.noSearchResults")
                : isFilterActive
                  ? t("pws.noMatchFilters")
                  : t("pws.noProvidersConfigured")}
            </EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
      {railGroups.map(({ id, label, count, ariaLabel, items }) => {
        if (items.length === 0) return null;
        return (
          <div
            key={id}
            className="pws-rail-group"
            role="group"
            aria-label={ariaLabel}
          >
            <div className="pws-rail-group-head caps" aria-hidden="true">
              <span className="pws-rail-group-label">{label}</span>
              <span className="pws-rail-group-count">{count}</span>
            </div>
            {items.map((item) => (
              // The wrapper exists so the delete control can be a SIBLING of the row.
              // The row is a <button role="option">, so nesting an interactive child
              // inside it would be invalid HTML, break listbox focus tracking
              // (el.contains(active) would treat the trash button as the option), and
              // let one click both select and delete.
              <div key={item.name} className="pws-rail-row-wrap">
                <RailRow
                  item={item}
                  selected={selectedName === item.name}
                  tabbable={railTabbableName === item.name}
                  modelCount={modelCounts[item.name]}
                  isDefault={defaultProvider === item.name}
                  capped={Boolean(providerCooldowns?.[item.name])}
                  showConfigId={duplicateDisplayNames.has(
                    formatProviderDisplayName(item.name),
                  )}
                  onClick={() => onSelect(item.name)}
                  onFocus={() => onRailFocus(item.name)}
                />
                {onRemoveProvider && (
                  <button
                    type="button"
                    className="pws-rail-row-remove"
                    // Mouse accelerator only. Keyboard and screen-reader users already
                    // have the labelled delete control in the provider detail header,
                    // and adding this to the tab order would disturb option roving.
                    tabIndex={-1}
                    aria-hidden="true"
                    onMouseDown={(event) => {
                      // Prevent mouse clicks from moving focus onto an aria-hidden control.
                      event.preventDefault();
                    }}
                    onClick={(event) => {
                      // Defensive only: as a sibling this never reaches the row's
                      // handler, but it keeps the intent explicit if the wrapper ever
                      // gains a click handler of its own.
                      event.stopPropagation();
                      onRemoveProvider(item.name);
                    }}
                    title={t("pws.removeConfirmTitle")}
                  >
                    <IconTrash width={15} height={15} />
                  </button>
                )}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}
