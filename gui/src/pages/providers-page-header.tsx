import type { ReactNode } from "react";
import { PageHeader } from "../components/primitives/page-header";
import { useT } from "../i18n/shared";
import { IconPlus } from "../icons";
import { roleSatisfies, useManagementRole } from "../management-role";

export function AddProviderButton({ onClick }: { onClick: () => void }) {
  const t = useT();
  const { role, source } = useManagementRole();
  const canManage = roleSatisfies(role, "owner", source);
  return (
    <button
      type="button"
      className="btn btn-primary"
      disabled={!canManage}
      title={
        !canManage
          ? t("role.requiresRole", { role: t("role.owner") })
          : undefined
      }
      onClick={onClick}
    >
      <IconPlus />
      {t("prov.add")}
    </button>
  );
}

export function ProvidersPageHeader({ actions }: { actions?: ReactNode }) {
  const t = useT();
  return (
    <PageHeader
      title={t("nav.providers")}
      description={t("prov.subtitle")}
      actions={actions}
      actionsClassName="row"
    />
  );
}
