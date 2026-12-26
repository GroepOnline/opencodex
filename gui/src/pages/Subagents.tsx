import { useCallback, useEffect, useRef, useState } from "react";
import { extractErrorMessage, readJsonOrThrow } from "../fetch-json";
import { Notice } from "../ui";
import { useT } from "../i18n/shared";
import { PageHeader } from "../components/primitives/page-header";
import { LoadErrorState } from "../components/primitives/load-error-state";
import { Spinner } from "../components/primitives/spinner";
import SubagentsWorkspace, {
  FEATURED_MAX,
} from "../components/subagents-workspace/SubagentsWorkspace";
import {
  readSessionListCache,
  writeSessionListCache,
} from "../session-list-cache";

type CachedSubagents = { available: string[]; chosen: string[] };

function seedSubagents(cacheKey: string): CachedSubagents | null {
  return readSessionListCache<CachedSubagents>(cacheKey);
}

export default function Subagents({ apiBase }: { apiBase: string }) {
  const t = useT();
  const cacheKey = `ocx.subagents.v1:${apiBase}`;
  const [available, setAvailable] = useState<string[]>(
    () => seedSubagents(cacheKey)?.available ?? [],
  );
  const [chosen, setChosen] = useState<string[]>(
    () => seedSubagents(cacheKey)?.chosen ?? [],
  );
  const [status, setStatus] = useState("");
  const [ok, setOk] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(() => Boolean(seedSubagents(cacheKey)));
  const [loading, setLoading] = useState(() => !seedSubagents(cacheKey));
  const [fetching, setFetching] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Sync guard: state-only `busy` can miss clicks before the disabled re-render commits. */
  const saveInFlight = useRef(false);
  const hasCacheRef = useRef(Boolean(seedSubagents(cacheKey)));
  const hasFailedRef = useRef(false);
  const loadGenerationRef = useRef(0);
  const lastAppliedSuccessRef = useRef(0);
  const inFlightRef = useRef(0);

  const load = useCallback(async () => {
    const generation = ++loadGenerationRef.current;
    inFlightRef.current += 1;
    setFetching(true);
    if (!hasCacheRef.current && !hasFailedRef.current) setLoading(true);
    try {
      const res = await fetch(`${apiBase}/api/subagent-models`);
      const r = await readJsonOrThrow<{
        available?: string[];
        chosen?: string[];
      }>(res);
      if (generation < lastAppliedSuccessRef.current) return;
      if (!r) {
        if (generation === loadGenerationRef.current) {
          throw new Error(t("sub.loadFail"));
        }
        return;
      }
      const avail: string[] = r.available ?? [];
      const availSet = new Set(avail);
      const nextChosen = (r.chosen ?? []).filter((m: string) =>
        availSet.has(m),
      );
      lastAppliedSuccessRef.current = generation;
      setAvailable(avail);
      setChosen(nextChosen);
      setLoadError(null);
      setLoaded(true);
      hasFailedRef.current = false;
      hasCacheRef.current = true;
      writeSessionListCache(cacheKey, { available: avail, chosen: nextChosen });
    } catch (error) {
      if (generation !== loadGenerationRef.current) return;
      hasFailedRef.current = true;
      setLoadError(extractErrorMessage(error, t("sub.loadFail")));
    } finally {
      inFlightRef.current = Math.max(0, inFlightRef.current - 1);
      if (generation === loadGenerationRef.current) {
        inFlightRef.current = 0;
        setLoading(false);
        setFetching(false);
      }
    }
  }, [apiBase, cacheKey, t]);
  useEffect(() => {
    const timeout = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timeout);
  }, [load]);

  const toggle = (m: string) => {
    if (busy) return;
    setStatus("");
    setChosen((prev) =>
      prev.includes(m)
        ? prev.filter((x) => x !== m)
        : prev.length >= FEATURED_MAX
          ? prev
          : [...prev, m],
    );
  };
  const move = (i: number, dir: -1 | 1) => {
    if (busy) return;
    setChosen((prev) => {
      const next = [...prev];
      const j = i + dir;
      if (j < 0 || j >= next.length) return prev;
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  };

  const save = async () => {
    if (busy || saveInFlight.current) return;
    saveInFlight.current = true;
    setBusy(true);
    setStatus("");
    try {
      const r = await fetch(`${apiBase}/api/subagent-models`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ models: chosen }),
      });
      const d = await readJsonOrThrow<{ applied?: string[] }>(r);
      const applied = d?.applied ?? chosen;
      if (d?.applied) setChosen(d.applied);
      writeSessionListCache(cacheKey, { available, chosen: applied });
      setOk(true);
      setStatus(t("sub.saved", { n: applied.length, cmd: "ocx sync" }));
    } catch (error) {
      setOk(false);
      setStatus(extractErrorMessage(error, t("sub.networkError")));
    } finally {
      saveInFlight.current = false;
      setBusy(false);
    }
  };

  if (loading)
    return (
      <div
        className="ocx-page-root"
        role="status"
        style={{ display: "flex", alignItems: "center", gap: 10, padding: 8 }}
      >
        <Spinner />
        {t("sub.loading")}
      </div>
    );

  const coldLoadFailed = Boolean(loadError) && !loaded;

  return (
    <div className="ocx-page-root">
      <PageHeader title={t("nav.subagents")} />
      {coldLoadFailed ? (
        <LoadErrorState
          title={t("sub.loadFail")}
          detail={loadError}
          isRetrying={fetching}
          onRetry={() => {
            void load();
          }}
        />
      ) : (
        <>
          {loadError && (
            <LoadErrorState
              variant="inline"
              title={t("sub.loadFail")}
              detail={loadError}
              isRetrying={fetching}
              onRetry={() => {
                void load();
              }}
            />
          )}
          {status &&
            (ok ? (
              <Notice tone="ok">{status}</Notice>
            ) : (
              <LoadErrorState
                variant="inline"
                title={t("sub.saveFailed")}
                detail={status}
              />
            ))}
          <SubagentsWorkspace
            available={available}
            chosen={chosen}
            busy={busy}
            onToggle={toggle}
            onMove={move}
            onSave={() => {
              void save();
            }}
          />
        </>
      )}
    </div>
  );
}
