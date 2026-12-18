import { LayoutGroup, m, useReducedMotion } from "motion/react";
import { useId, useState } from "react";
import type { View } from "../app-routing";
import { useT } from "../i18n/shared";
import type { WorkspaceDestination } from "../app/navigation-contracts";
export type { WorkspaceDestination } from "../app/navigation-contracts";
import { Button } from "./primitives/button";
import { selectionTransition } from "../shared/motion/selection-transition";

export default function WorkspaceNavigation({
  destinations,
  active,
  onNavigate,
}: {
  destinations: readonly WorkspaceDestination[];
  active: View;
  onNavigate: (view: View) => void;
}) {
  const t = useT();
  const reduceMotion = useReducedMotion();
  const groupId = useId();
  const [keyboardNavigation, setKeyboardNavigation] = useState(false);
  return (
    <nav className="workspace-navigation view-tabs" aria-label={t("nav.views")}>
      <LayoutGroup id={groupId}>
        {destinations.map(({ view, tkey, icon: Icon }) => (
          <Button
            key={view}
            type="button"
            variant="ghost"
            className={`workspace-destination view-tab${active === view ? " active" : ""}`}
            aria-current={active === view ? "page" : undefined}
            onClick={(event) => {
              setKeyboardNavigation(event.detail === 0);
              onNavigate(view);
            }}
          >
            {active === view && (
              <m.span
                className="workspace-selection"
                layoutId="selection"
                transition={selectionTransition(
                  reduceMotion,
                  keyboardNavigation,
                  0.18,
                )}
                aria-hidden
              />
            )}
            <Icon size={18} aria-hidden />
            <span>{t(tkey)}</span>
          </Button>
        ))}
      </LayoutGroup>
    </nav>
  );
}
