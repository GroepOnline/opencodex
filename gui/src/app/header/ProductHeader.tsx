import type { Ref } from "react";
import type { Route, View } from "../../app-routing";
import type {
  ManagementRole,
  SessionIdentitySource,
} from "../../session-identity";
import WorkspaceNavigation from "../../components/WorkspaceNavigation";
import { VIEW_TABS } from "../navigation";
import Brand from "./Brand";
import SessionIdentity from "./SessionIdentity";
import ProxyStatus from "./ProxyStatus";
import SettingsTrigger from "./SettingsTrigger";

/** Signaal's compact chrome; no data fetching or implicit auth inference. */
export default function ProductHeader({
  activeView,
  navigateTo,
  version,
  proxyOnline,
  identityEmail,
  identitySource,
  identityRole = null,
  sessionExpired = false,
  signInHref,
  settingsTriggerRef,
  onOpenSettings,
}: {
  activeView: View;
  navigateTo: (next: Route) => void;
  version: string;
  proxyOnline: boolean | null;
  identityEmail: string | null;
  identitySource?: SessionIdentitySource;
  identityRole?: ManagementRole | null;
  sessionExpired?: boolean;
  signInHref?: string;
  settingsTriggerRef: Ref<HTMLButtonElement>;
  onOpenSettings: (instant: boolean) => void;
}) {
  return (
    <header className="topbar">
      <Brand version={version} />
      <WorkspaceNavigation
        destinations={VIEW_TABS}
        active={activeView}
        onNavigate={(view) => navigateTo({ view, sub: null })}
      />
      <div className="topbar-right">
        <SessionIdentity
          email={identityEmail}
          source={identitySource}
          role={identityRole}
          expired={sessionExpired}
          signInHref={signInHref}
        />
        <ProxyStatus online={proxyOnline} />
        <SettingsTrigger
          buttonRef={settingsTriggerRef}
          onOpen={onOpenSettings}
        />
      </div>
    </header>
  );
}
