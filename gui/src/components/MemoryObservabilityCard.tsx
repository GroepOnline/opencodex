import { useEffect, useState } from "react";
import { readJsonOrThrow, resolveMutationErrorMessage } from "../fetch-json";
import { IconActivity, IconChevron } from "../icons";
import { useI18n } from "../i18n/shared";
import { useRoleGate } from "../role-context";
import { createBoundedFetch, type BoundedFetch } from "../bounded-fetch";
import { Panel, PanelHeader } from "./primitives/panel";
import {
  formatAge,
  formatBytes,
  observedGrowthPerHour,
  observedMemory,
  observedMetric,
  plainNumberFormat,
  type RestartPhase,
  type SystemMemory,
} from "./memory-observability-helpers";

/** One labelled monospace metric cell inside a stat-row. */
function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <div className="label">{label}</div>
      <div className="value mono">{value}</div>
    </div>
  );
}

const DRAIN_TIMEOUT_S = 60;
const RECONNECT_POLL_MS = 1500;
const RECONNECT_GIVE_UP_MS = 120_000;

export default function MemoryObservabilityCard({
  apiBase,
}: {
  apiBase: string;
}) {
  const { locale, t } = useI18n();
  const restartGate = useRoleGate("owner");
  const [data, setData] = useState<SystemMemory | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [restartPhase, setRestartPhase] = useState<RestartPhase>("idle");
  const [restartError, setRestartError] = useState<string | null>(null);
  const [noSupervisor, setNoSupervisor] = useState(false);
  const [supportsRestart, setSupportsRestart] = useState(false);
  const [restartFromPid, setRestartFromPid] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`${apiBase}/api/startup-health`);
        if (!res.ok || cancelled) return;
        const json = (await res.json()) as { protection?: string };
        if (!cancelled) setNoSupervisor(json.protection === "none");
      } catch {
        /* older proxies / offline — leave warning off */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiBase]);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let active: BoundedFetch | null = null;
    const fetchMemory = async () => {
      // Serialize polls: a stalled request must not stack up or let an older
      // payload land after a newer one.
      if (inFlight) return;
      inFlight = true;
      // Bound each poll so a hung request cannot pin inFlight forever.
      const bounded = createBoundedFetch(10_000);
      active = bounded;
      try {
        const res = await fetch(`${apiBase}/api/system/memory`, {
          signal: bounded.signal,
        });
        if (!res.ok) throw new Error("memory unavailable");
        const json = (await res.json()) as SystemMemory;
        if (cancelled) return;
        setData(json);
        setUnavailable(false);
        setSupportsRestart(typeof json.activeTurnCount === "number");
        if (json.isDraining && restartPhase === "idle")
          setRestartPhase("draining");
        // Fast recycle can finish between polls with no observed outage — detect pid change.
        if (
          (restartPhase === "draining" || restartPhase === "reconnecting") &&
          restartFromPid != null &&
          typeof json.pid === "number" &&
          json.pid !== restartFromPid &&
          !json.isDraining
        ) {
          setRestartPhase("idle");
          setRestartFromPid(null);
          setRestartError(null);
        }
      } catch {
        // Old servers (pre-#314) 404 this route; degrade to a quiet unavailable note.
        // During drain/restart the proxy goes away — switch to reconnect polling.
        if (cancelled) return;
        if (restartPhase === "draining" || restartPhase === "reconnecting") {
          setRestartPhase("reconnecting");
        } else {
          setUnavailable(true);
        }
      } finally {
        bounded.clear();
        if (active === bounded) active = null;
        inFlight = false;
      }
    };
    void fetchMemory();
    const interval = setInterval(() => void fetchMemory(), 5000);
    return () => {
      cancelled = true;
      active?.controller.abort();
      active?.clear();
      clearInterval(interval);
    };
  }, [apiBase, restartPhase, restartFromPid]);

  useEffect(() => {
    if (restartPhase !== "reconnecting") return;
    let cancelled = false;
    let inFlight = false;
    let active: BoundedFetch | null = null;
    const started = Date.now();
    const tick = () => {
      if (inFlight || cancelled) return;
      inFlight = true;
      const bounded = createBoundedFetch(5_000);
      active = bounded;
      void fetch(`${apiBase}/healthz`, {
        cache: "no-store",
        signal: bounded.signal,
      })
        .then(async (res) => {
          if (cancelled) return;
          if (!res.ok) {
            if (Date.now() - started >= RECONNECT_GIVE_UP_MS) {
              setRestartPhase("error");
              setRestartError(t("dash.mem.restartFailed"));
            }
            return;
          }
          let replaced = restartFromPid == null;
          if (restartFromPid != null) {
            try {
              const health = (await res.json()) as { pid?: number };
              replaced =
                typeof health.pid === "number" && health.pid !== restartFromPid;
            } catch {
              replaced = true;
            }
          }
          if (cancelled) return;
          if (replaced) {
            setRestartPhase("idle");
            setRestartFromPid(null);
            setRestartError(null);
            return;
          }
          if (Date.now() - started >= RECONNECT_GIVE_UP_MS) {
            setRestartPhase("error");
            setRestartError(t("dash.mem.restartFailed"));
          }
        })
        .catch(() => {
          if (cancelled) return;
          if (Date.now() - started >= RECONNECT_GIVE_UP_MS) {
            setRestartPhase("error");
            setRestartError(t("dash.mem.restartFailed"));
          }
        })
        .finally(() => {
          bounded.clear();
          if (active === bounded) active = null;
          inFlight = false;
        });
    };
    tick();
    const interval = setInterval(tick, RECONNECT_POLL_MS);
    return () => {
      cancelled = true;
      active?.controller.abort();
      active?.clear();
      clearInterval(interval);
    };
  }, [apiBase, restartPhase, restartFromPid, t]);

  const confirmRestart = () => {
    const count = data?.activeTurnCount ?? 0;
    const lines = [
      t("dash.mem.restartConfirm", { count, seconds: DRAIN_TIMEOUT_S }),
    ];
    if (noSupervisor) lines.push(t("dash.mem.restartNoSupervisor"));
    if (!window.confirm(lines.join("\n\n"))) return;
    void (async () => {
      setRestartError(null);
      setRestartFromPid(typeof data?.pid === "number" ? data.pid : null);
      setRestartPhase("draining");
      try {
        const res = await fetch(`${apiBase}/api/system/restart`, {
          method: "POST",
        });
        await readJsonOrThrow(res, t("dash.mem.restartFailed"));
        // Proxy will drain then exit; memory poll will trip reconnecting or pid change.
      } catch (err) {
        setRestartPhase("error");
        setRestartFromPid(null);
        setRestartError(
          resolveMutationErrorMessage(err, t("dash.mem.restartFailed"), t),
        );
      }
    })();
  };

  if (unavailable && !data && restartPhase === "idle") {
    const titleId = "dash-mem-title";
    return (
      <Panel titleId={titleId} className="panel mem-card">
        <PanelHeader
          titleId={titleId}
          title={
            <>
              <IconActivity width={15} height={15} aria-hidden="true" />
              {t("dash.mem.title")}
            </>
          }
        />
        <div className="muted text-control">{t("dash.mem.unavailable")}</div>
      </Panel>
    );
  }

  const growth = data?.watchdog
    ? observedGrowthPerHour(data.watchdog.samples)
    : null;
  const observedBytes = data
    ? (data.observedBytes ??
      data.watchdog?.observedBytes ??
      observedMemory(data))
    : null;
  const observedBy = data ? observedMetric(data) : null;
  // Optional on purpose: a 200 from an older proxy may lack the responseState field.
  const responseState = data?.responseState;
  const activeTurns = data?.activeTurnCount;
  const busy = restartPhase === "draining" || restartPhase === "reconnecting";

  const titleId = "dash-mem-title";
  return (
    <Panel titleId={titleId} className="panel mem-card">
      <PanelHeader
        titleId={titleId}
        title={
          <>
            <IconActivity width={15} height={15} aria-hidden="true" />
            {t("dash.mem.title")}
          </>
        }
      />

      <div className="stat-row">
        <Stat
          label={t("dash.mem.rss")}
          value={data ? formatBytes(data.rss, locale) : "—"}
        />
        <Stat
          label={t("dash.mem.jsHeap")}
          value={
            data
              ? `${formatBytes(data.heapUsed, locale)} / ${formatBytes(data.heapTotal, locale)}`
              : "—"
          }
        />
        <Stat
          label={t("dash.mem.jscHeap")}
          value={
            data?.jscHeap ? formatBytes(data.jscHeap.heapSize, locale) : "—"
          }
        />
        <Stat
          label={t("dash.mem.growth")}
          value={
            growth === null
              ? "—"
              : `${growth >= 0 ? "+" : "-"}${formatBytes(Math.abs(growth), locale)}${t("dash.mem.perHour")}`
          }
        />
      </div>

      <details className="mem-card-details">
        <summary className="muted text-label">
          <IconChevron
            className="ocx-chevron"
            width={15}
            height={15}
            aria-hidden="true"
          />
          {t("dash.mem.details")}
        </summary>
        <div className="mem-card-details-body">
          <div className="muted text-control">{t("dash.mem.hint")}</div>

          <div className="muted text-label mem-card-subhead">
            {t("dash.mem.runtime")}
          </div>
          <div className="stat-row">
            <Stat
              label={t("dash.mem.observed")}
              value={
                observedBytes === null
                  ? "—"
                  : `${formatBytes(observedBytes, locale)} (${observedBy})`
              }
            />
            <Stat
              label={t("dash.mem.external")}
              value={
                data?.external === undefined
                  ? "—"
                  : formatBytes(data.external, locale)
              }
            />
            <Stat
              label={t("dash.mem.arrayBuffers")}
              value={
                data?.arrayBuffers === undefined
                  ? "—"
                  : formatBytes(data.arrayBuffers, locale)
              }
            />
          </div>

          <div className="muted text-label mem-card-subhead">
            {t("dash.mem.store")}
          </div>
          <div className="muted text-control">{t("dash.mem.storeHint")}</div>
          <div className="stat-row">
            <Stat
              label={t("dash.mem.storeEntries")}
              value={
                responseState
                  ? plainNumberFormat(locale).format(responseState.count)
                  : "—"
              }
            />
            <Stat
              label={t("dash.mem.storeTotal")}
              value={
                responseState
                  ? formatBytes(responseState.totalBytes, locale)
                  : "—"
              }
            />
            <Stat
              label={t("dash.mem.storeLargest")}
              value={
                responseState
                  ? formatBytes(responseState.largestBytes, locale)
                  : "—"
              }
            />
            <Stat
              label={t("dash.mem.storeOldest")}
              value={
                responseState
                  ? responseState.count === 0
                    ? "—"
                    : formatAge(responseState.oldestAgeMs, locale)
                  : "—"
              }
            />
          </div>

          {data?.watchdog && (
            <div className="stat-row mem-card-watchdog">
              <Stat
                label={t("dash.mem.threshold")}
                value={formatBytes(data.watchdog.warnThresholdBytes, locale)}
              />
              <Stat
                label={t("dash.mem.lastWarn")}
                value={
                  data.watchdog.lastWarnAt
                    ? new Date(data.watchdog.lastWarnAt).toLocaleString(locale)
                    : t("dash.mem.never")
                }
              />
            </div>
          )}
        </div>
      </details>

      {supportsRestart && (
        <div className="mem-card-restart" aria-live="polite">
          <Stat
            label={t("dash.mem.inFlight")}
            value={
              typeof activeTurns === "number"
                ? plainNumberFormat(locale).format(activeTurns)
                : "—"
            }
          />
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={busy || restartGate.disabled}
            title={restartGate.reason}
            onClick={confirmRestart}
          >
            {t("dash.mem.restart")}
          </button>
          {!restartGate.allowed && restartGate.reason && (
            <span className="role-gate-hint">{restartGate.reason}</span>
          )}
          {restartPhase === "draining" && (
            <span className="muted text-control">
              {t("dash.mem.draining", {
                count: typeof activeTurns === "number" ? activeTurns : 0,
              })}
            </span>
          )}
          {restartPhase === "reconnecting" && (
            <span className="muted text-control">
              {t("dash.mem.reconnecting")}
            </span>
          )}
          {restartPhase === "error" && restartError && (
            <span className="text-control mem-card-error">{restartError}</span>
          )}
          {noSupervisor && restartPhase === "idle" && (
            <span className="muted text-control">
              {t("dash.mem.restartNoSupervisor")}
            </span>
          )}
        </div>
      )}
    </Panel>
  );
}
