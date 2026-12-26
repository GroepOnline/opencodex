import type { ReactNode } from "react";
import { useT } from "../i18n/shared";
import { LoadErrorState } from "../components/primitives/load-error-state";
import { Spinner } from "../components/primitives/spinner";
import { Notice } from "../ui";

export function ProvidersStatusBanner({
  configError,
  isConfigFetching,
  onRetry,
  status,
  isStatusOk,
}: {
  configError: string | null;
  isConfigFetching: boolean;
  onRetry: () => void;
  status: string;
  isStatusOk: boolean;
}) {
  const t = useT();
  if (configError) {
    return (
      <LoadErrorState
        variant="inline"
        title={t("prov.loadConfigFail")}
        detail={configError}
        isRetrying={isConfigFetching}
        onRetry={onRetry}
      />
    );
  }
  return status ? (
    <Notice tone={isStatusOk ? "ok" : "err"}>{status}</Notice>
  ) : null;
}

export function ProvidersBootFallback({
  header,
  errorDetail,
  isRetrying,
  onRetry,
}: {
  header: ReactNode;
  errorDetail?: string | null;
  isRetrying: boolean;
  onRetry: () => void;
}) {
  const t = useT();
  return (
    <div className="providers-page ocx-page-root">
      {header}
      {errorDetail ? (
        <LoadErrorState
          title={t("prov.loadConfigFail")}
          detail={errorDetail}
          isRetrying={isRetrying}
          onRetry={onRetry}
        />
      ) : (
        <div
          className="providers-workspace providers-workspace--boot"
          aria-busy="true"
        >
          <div
            className="providers-workspace-rail providers-workspace-rail--boot"
            aria-hidden="true"
          />
          <div className="providers-workspace-main">
            <p className="muted">
              <Spinner /> {t("prov.loadingConfig")}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
