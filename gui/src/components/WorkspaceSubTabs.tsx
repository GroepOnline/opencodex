import { LayoutGroup, m, useReducedMotion } from "motion/react";
import { useId, useState } from "react";
import { useT } from "../i18n/shared";
import type { WorkspaceSubTab } from "../app/navigation-contracts";
export type { WorkspaceSubTab } from "../app/navigation-contracts";
import { selectionTransition } from "../shared/motion/selection-transition";

/** Second-level navigation under the topbar: a segmented rail whose selection
 *  pill travels between destinations with a shared-layout spring. Pointer
 *  navigation animates; keyboard and reduced motion switch instantly. */
export default function WorkspaceSubTabs({
  tabs,
  active,
  label,
  onNavigate,
}: {
  tabs: readonly WorkspaceSubTab[];
  active: string | null;
  label: string;
  onNavigate: (sub: string | null) => void;
}) {
  const t = useT();
  const reduceMotion = useReducedMotion();
  const groupId = useId();
  const [keyboardNavigation, setKeyboardNavigation] = useState(false);
  return (
    <nav className="sub-tabs" aria-label={label}>
      <LayoutGroup id={groupId}>
        {tabs.map(({ sub, tkey }) => {
          const selected = active === sub;
          return (
            <button
              key={sub ?? "home"}
              type="button"
              className={`sub-tab${selected ? " active" : ""}`}
              onClick={(event) => {
                setKeyboardNavigation(event.detail === 0);
                onNavigate(sub);
              }}
              aria-current={selected ? "page" : undefined}
            >
              {selected && (
                <m.span
                  className="sub-tab-indicator"
                  layoutId="sub-tab-selection"
                  transition={selectionTransition(
                    reduceMotion,
                    keyboardNavigation,
                    0.22,
                  )}
                  aria-hidden
                />
              )}
              <span className="sub-tab-label">{t(tkey)}</span>
            </button>
          );
        })}
      </LayoutGroup>
    </nav>
  );
}
