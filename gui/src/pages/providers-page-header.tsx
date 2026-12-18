import { useT } from "../i18n/shared";
import { IconPlus } from "../icons";
import { roleSatisfies, useManagementRole } from "../management-role";

export function AddProviderButton({ onClick }: { onClick: () => void }) {
  const t = useT();
  const { role } = useManagementRole();
  const canManage = roleSatisfies(role, "owner");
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
