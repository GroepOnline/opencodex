import type { ReactNode } from "react";
import { useT } from "../../i18n/shared";

export default function ProviderModelsToolbar({
  query,
  bulkActions,
  onQueryChange,
}: {
  query: string;
  bulkActions?: ReactNode;
  onQueryChange: (query: string) => void;
}) {
  const t = useT();
  return (
    <div className="pws-models-toolbar">
      <input
        type="search"
        className="input pws-model-search"
        placeholder={t("pws.modelSearchPlaceholder")}
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        aria-label={t("pws.modelSearchPlaceholder")}
      />
      {bulkActions}
    </div>
  );
}
