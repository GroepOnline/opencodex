import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { IconRefresh } from "../icons";
import {
  extractErrorMessage,
  formatInsufficientRoleMessage,
  parseInsufficientRoleBody,
  readJsonOrThrow,
} from "../fetch-json";
import { useI18n } from "../i18n/shared";
import {
  readSessionListCache,
  writeSessionListCache,
} from "../session-list-cache";
import MemoryObservabilityCard from "../components/MemoryObservabilityCard";
import { StartupHealthTable } from "./startup-health-table";
import { useKeyedClientResource } from "../client-resource";
import { PageHeader } from "../components/primitives/page-header";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../components/primitives/empty";
import { LoadErrorState } from "../components/primitives/load-error-state";
import { Spinner } from "../components/primitives/spinner";
import {
  StartupDetailsSection,
  StartupHeroSection,
  StartupRecoverySection,
  StartupTraySection,
} from "./startup-sections";
import {
  isTrayStatusData,
  type StartupHealthData,
  type StartupInstallAction,
  type TrayStatusData,
} from "./startup-shared";
import {
  deriveCodexRuntimeNotice,
  loadStartupTray,
  STARTUP_PAGE_CACHE_PREFIX,
  type CodexRuntimeSettings,
  type StartupPageCache,
} from "./startup-runtime";

export default function Startup({ apiBase }: { apiBase: string }) {
  const { t } = useI18n();
  const proxy = useKeyedClientResource<{ version: string; uptime: number }>(
    `startup-healthz:${apiBase}`,
    [],
    async (signal) => {
      const res = await fetch(`${apiBase}/healthz`, { signal });
      if (!res.ok) throw new Error(String(res.status));
      return res.json();
    },
    { pollMs: 15_000 },
  );
  const cacheKey = `${STARTUP_PAGE_CACHE_PREFIX}${apiBase}`;
  const cached = useMemo(
    () => readSessionListCache<StartupPageCache>(cacheKey),
    [cacheKey],
  );

  const [data, setData] = useState<StartupHealthData | null>(
    () => cached?.data ?? null,
  );
  const [loading, setLoading] = useState(() => !cached?.data);
  const [failed, setFailed] = useState(() =>
    Boolean(cached?.data?.diagnosticStale),
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [tray, setTray] = useState<TrayStatusData | null>(
    () => cached?.tray ?? null,
  );
  const [trayLoading, setTrayLoading] = useState(() => !cached?.data);
  const [trayBusy, setTrayBusy] = useState(false);
  const [trayError, setTrayError] = useState(false);
  const [installBusy, setInstallBusy] = useState<StartupInstallAction | null>(
    null,
  );
  const [installResult, setInstallResult] = useState<{
    kind: "success" | "error";
    action: StartupInstallAction;
    repair?: boolean;
    detail?: string;
  } | null>(null);
  const [codexRuntimeWarning, setCodexRuntimeWarning] = useState<string | null>(
    () => cached?.warning ?? null,
  );
  const [codexRuntimeFix, setCodexRuntimeFix] = useState<string | null>(
    () => cached?.fix ?? null,
  );
  /** True while settings (runtime notice) are still in flight — reserves notice slot height. */
  const [runtimeNoticePending, setRuntimeNoticePending] = useState(
    () => !cached?.data,
  );
  const loadGenerationRef = useRef(0);
  const paintedRef = useRef(Boolean(cached?.data));

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      const generation = ++loadGenerationRef.current;
      const keepSecondary = paintedRef.current;
      setLoading(true);
      // Keep prior notice/tray visible on revalidation; only reserve empty slots on first paint.
      if (!keepSecondary) {
        setTrayLoading(true);
        setRuntimeNoticePending(true);
      }
      try {
        // Kick settings off immediately so it overlaps the health round-trip.
        const settingsPromise = fetch(`${apiBase}/api/settings`, { signal })
          .then(async (settingsRes) => {
            if (!settingsRes.ok) return null;
            return (await settingsRes.json()) as {
              codexRuntime?: CodexRuntimeSettings;
            };
          })
          .catch(() => null);

        const res = await fetch(`${apiBase}/api/startup-health`, { signal });
        const next = await readJsonOrThrow<StartupHealthData>(res);
        if (!next) throw new Error(t("startup.error"));
        if (signal?.aborted || generation !== loadGenerationRef.current) return;

        // Paint hero/details/recovery as soon as health arrives.
        setData(next);
        paintedRef.current = true;
        setFailed(next.diagnosticStale);
        setLoadError(null);
        setLoading(false);

        const trayPromise = loadStartupTray(apiBase, next.platform, signal);

        const [settings, trayResult] = await Promise.all([
          settingsPromise,
          trayPromise,
        ]);
        if (signal?.aborted || generation !== loadGenerationRef.current) return;

        const nextTray = next.platform === "win32" ? trayResult.tray : null;
        if (next.platform === "win32") {
          setTray(nextTray);
          setTrayError(trayResult.error);
        } else {
          setTray(null);
          setTrayError(false);
        }
        setTrayLoading(false);
        setRuntimeNoticePending(false);

        if (settings) {
          const notice = deriveCodexRuntimeNotice(
            settings.codexRuntime,
            t,
            next.platform,
          );
          setCodexRuntimeWarning(notice.warning);
          setCodexRuntimeFix(notice.fix);
          writeSessionListCache(cacheKey, {
            data: next,
            warning: notice.warning,
            fix: notice.fix,
            tray: nextTray,
          } satisfies StartupPageCache);
        } else {
          // Settings fetch failure: keep the last-good runtime notice in UI + cache.
          const prev = readSessionListCache<StartupPageCache>(cacheKey);
          writeSessionListCache(cacheKey, {
            data: next,
            warning: prev?.warning ?? null,
            fix: prev?.fix ?? null,
            tray: nextTray,
          } satisfies StartupPageCache);
        }
      } catch (error) {
        if (signal?.aborted || generation !== loadGenerationRef.current) return;
        setFailed(true);
        setLoadError(extractErrorMessage(error, t("startup.error")));
        if (!keepSecondary) {
          setTray(null);
          setTrayError(true);
          setCodexRuntimeWarning(null);
          setCodexRuntimeFix(null);
        }
        setRuntimeNoticePending(false);
        setTrayLoading(false);
        setLoading(false);
      }
    },
    [apiBase, cacheKey, t],
  );

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void refresh(controller.signal);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      // Invalidate before abort so a superseded request's finally cannot clear
      // loading in the gap before the deferred replacement increments generation.
      loadGenerationRef.current += 1;
      controller.abort();
    };
  }, [refresh]);

  useEffect(() => {
    if (!data?.diagnosticStale) return;
    const timer = window.setTimeout(() => {
      void refresh();
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [data, refresh]);

  const copyCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(command);
      window.setTimeout(
        () => setCopied((current) => (current === command ? null : current)),
        1600,
      );
    } catch {
      setCopied(null);
    }
  };

  const runTrayAction = async (
    action: "install" | "start" | "stop" | "uninstall",
  ) => {
    setTrayBusy(true);
    setTrayError(false);
    try {
      const res = await fetch(`${apiBase}/api/windows-tray`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const body = await readJsonOrThrow<{ status: TrayStatusData }>(
        res,
        "tray action failed",
      );
      if (!body || !isTrayStatusData(body.status))
        throw new Error("invalid tray action status");
      setTray(body.status);
      setTrayError(false);
    } catch {
      setTray(null);
      setTrayError(true);
    } finally {
      setTrayBusy(false);
    }
  };

  const runInstallAction = async (
    action: StartupInstallAction,
    opts?: { repair?: boolean },
  ) => {
    setInstallBusy(action);
    setInstallResult(null);
    try {
      const res = await fetch(`${apiBase}/api/startup-action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, repair: opts?.repair === true }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: unknown;
        } | null;
        const roleErr = parseInsufficientRoleBody(res.status, body);
        if (roleErr) {
          throw new Error(
            formatInsufficientRoleMessage(
              roleErr.requiredRole,
              roleErr.role,
              t,
            ),
          );
        }
        throw new Error(
          typeof body?.error === "string"
            ? body.error
            : t("startup.installationFailed"),
        );
      }
      setInstallResult({
        kind: "success",
        action,
        repair: opts?.repair === true,
      });
      await refresh();
    } catch (error) {
      setInstallResult({
        kind: "error",
        action,
        repair: opts?.repair === true,
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setInstallBusy(null);
    }
  };

  const runtimeNoticeDistinct =
    Boolean(codexRuntimeWarning) &&
    !(failed && codexRuntimeWarning === t("startup.staleData"));

  return (
    <div className="startup-page ocx-page-root">
      <PageHeader
        titleId="startup-page-title"
        title={t("startup.title")}
        description={t("startup.subtitle")}
        descriptionClassName="page-sub startup-page-sub"
        actionsClassName="startup-page-head-actions"
        actions={
          <>
            <a className="btn btn-ghost btn-sm" href="#dashboard">
              {t("startup.backToDashboard")}
            </a>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void refresh()}
              disabled={loading}
            >
              <IconRefresh /> {t("startup.refresh")}
            </button>
          </>
        }
      />

      {loading && !data && !failed ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Spinner />
            </EmptyMedia>
            <EmptyTitle>{t("startup.loading")}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : failed && !data ? (
        <LoadErrorState
          title={t("startup.error")}
          detail={loadError}
          isRetrying={loading}
          onRetry={() => {
            void refresh();
          }}
        />
      ) : data ? (
        <>
          {failed && loadError && (
            <LoadErrorState
              variant="inline"
              title={t("startup.error")}
              detail={loadError}
              isRetrying={loading}
              onRetry={() => {
                void refresh();
              }}
            />
          )}
          {(runtimeNoticePending || runtimeNoticeDistinct) && (
            <div
              className={`startup-runtime-notice-slot${runtimeNoticePending && !runtimeNoticeDistinct ? " startup-runtime-notice-slot--pending" : ""}`}
              aria-hidden={
                runtimeNoticePending && !runtimeNoticeDistinct
                  ? true
                  : undefined
              }
            >
              {runtimeNoticeDistinct && (
                <div
                  className="notice notice-warn startup-page-notice startup-runtime-notice"
                  role="status"
                >
                  <p className="startup-runtime-notice__text">
                    {codexRuntimeWarning}
                  </p>
                  {codexRuntimeFix && (
                    <div className="startup-runtime-notice__fix">
                      <code>{codexRuntimeFix}</code>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => void copyCommand(codexRuntimeFix)}
                      >
                        {copied === codexRuntimeFix
                          ? t("startup.copied")
                          : t("startup.copy")}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          <StartupHeroSection failed={failed} data={data} />
          <StartupHealthTable
            data={data}
            failed={failed}
            proxyVersion={proxy.data?.version}
            proxyUptime={proxy.data?.uptime}
            proxyOnline={proxy.error ? false : proxy.data ? true : null}
            tray={tray}
            trayLoading={trayLoading}
            trayError={trayError}
          />
          <StartupDetailsSection
            data={data}
            failed={failed}
            loading={loading}
            installBusy={installBusy}
            installResult={installResult}
            onInstall={(action, opts) => {
              void runInstallAction(action, opts);
            }}
          />
          {data.platform === "win32" && (
            <StartupTraySection
              tray={tray}
              isTrayLoading={trayLoading}
              hasTrayError={trayError}
              isTrayBusy={trayBusy}
              onTrayAction={(action) => {
                void runTrayAction(action);
              }}
            />
          )}
          <StartupRecoverySection
            data={data}
            copied={copied}
            onCopy={(command) => {
              void copyCommand(command);
            }}
          />
          <MemoryObservabilityCard apiBase={apiBase} />
        </>
      ) : null}
    </div>
  );
}
