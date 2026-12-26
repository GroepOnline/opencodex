import { IconAlert } from "../../icons";
import { useT } from "../../i18n/shared";
import { Notice } from "../../ui";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "./empty";

export interface LoadErrorStateProps {
  title: string;
  detail?: string | null;
  variant?: "panel" | "inline";
  onRetry?: () => void;
  isRetrying?: boolean;
  retryLabel?: string;
  className?: string;
}

function normalizeDetail(title: string, detail?: string | null): string | null {
  if (!detail) return null;
  const trimmed = detail.trim();
  if (!trimmed || trimmed === title.trim()) return null;
  return trimmed;
}

export function LoadErrorState({
  title,
  detail,
  variant = "panel",
  onRetry,
  isRetrying = false,
  retryLabel,
  className,
}: LoadErrorStateProps) {
  const t = useT();
  const normalizedDetail = normalizeDetail(title, detail);
  const resolvedRetryLabel = retryLabel ?? t("common.retry");

  if (variant === "inline") {
    return (
      <Notice
        tone="err"
        role="alert"
        className={
          className ? `load-error-inline ${className}` : "load-error-inline"
        }
      >
        <span className="load-error-inline__content">
          <span className="load-error-inline__copy">
            <span className="load-error-inline__title">{title}</span>
            {normalizedDetail && (
              <span className="load-error-inline__detail">
                {normalizedDetail}
              </span>
            )}
          </span>
          {onRetry && (
            <button
              type="button"
              className="btn btn-ghost btn-sm load-error-inline__retry"
              disabled={isRetrying}
              onClick={onRetry}
            >
              {resolvedRetryLabel}
            </button>
          )}
        </span>
      </Notice>
    );
  }

  return (
    <Empty role="alert" className={className}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <IconAlert aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        {normalizedDetail && (
          <EmptyDescription>{normalizedDetail}</EmptyDescription>
        )}
      </EmptyHeader>
      {onRetry && (
        <EmptyContent>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={isRetrying}
            onClick={onRetry}
          >
            {resolvedRetryLabel}
          </button>
        </EmptyContent>
      )}
    </Empty>
  );
}
