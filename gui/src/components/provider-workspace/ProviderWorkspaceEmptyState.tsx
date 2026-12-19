import { useT } from "../../i18n/shared";
import { IconBoxes, IconGlobe, IconKey, IconLock } from "../../icons";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../primitives/empty";
import type { AddProviderIntent } from "./types";

export default function ProviderWorkspaceEmptyState({
  onAddProvider,
}: {
  onAddProvider?: (intent?: AddProviderIntent) => void;
}) {
  const t = useT();
  return (
    <Empty className="pws-empty-root">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <IconBoxes aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle>
          <h2>{t("pws.connectFirst")}</h2>
        </EmptyTitle>
      </EmptyHeader>
      <EmptyContent>
        {onAddProvider && (
          <div className="pws-empty-tiles">
            <button
              type="button"
              className="pws-empty-tile"
              onClick={() => onAddProvider({ tier: "free" })}
            >
              <span aria-hidden="true">
                <IconGlobe width={18} height={18} />
              </span>
              <span className="pws-empty-tile-label">
                {t("pws.empty.browseFree")}
              </span>
              <EmptyDescription>
                {t("pws.empty.browseFreeDesc")}
              </EmptyDescription>
            </button>
            <button
              type="button"
              className="pws-empty-tile"
              onClick={() => onAddProvider({ tier: "accounts" })}
            >
              <span aria-hidden="true">
                <IconLock width={18} height={18} />
              </span>
              <span className="pws-empty-tile-label">
                {t("pws.empty.connectAccount")}
              </span>
              <EmptyDescription>
                {t("pws.empty.connectAccountDesc")}
              </EmptyDescription>
            </button>
            <button
              type="button"
              className="pws-empty-tile"
              onClick={() => onAddProvider({ custom: true })}
            >
              <span aria-hidden="true">
                <IconKey width={18} height={18} />
              </span>
              <span className="pws-empty-tile-label">
                {t("pws.empty.addEndpoint")}
              </span>
              <EmptyDescription>
                {t("pws.empty.addEndpointDesc")}
              </EmptyDescription>
            </button>
          </div>
        )}
      </EmptyContent>
    </Empty>
  );
}
