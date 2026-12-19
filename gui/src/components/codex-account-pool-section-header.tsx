import type { TFn } from "../i18n/shared";
import { useRoleGate } from "../role-context";
import { IconPlus } from "../icons";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "./primitives/empty";

export function CodexAccountPoolSectionHeader({
  t,
  onAdd,
}: {
  t: TFn;
  onAdd: () => void;
}) {
  const ownerGate = useRoleGate("owner");
  return (
    <div className="section-sep">
      <span className="section-label">{t("codexAuth.accountPool")}</span>
      <div className="sep-line" />
      <button
        type="button"
        className="btn btn-sm btn-ghost"
        disabled={ownerGate.disabled}
        title={ownerGate.reason}
        onClick={onAdd}
      >
        <IconPlus width={15} /> {t("codexAuth.add")}
      </button>
    </div>
  );
}

export function CodexAccountPoolEmpty({ t }: { t: TFn }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <IconPlus aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle>{t("codexAuth.noPool")}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );
}
