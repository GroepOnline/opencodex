import { useCallback, useEffect, useMemo, useState } from "react";
import {
  type ComboItem,
  comboModelId,
  comboPublicModelId,
  draftEquals,
  intersectComboEfforts,
  validateComboDraft,
} from "../combo-workspace-data";
import { IconChevron, IconTrash } from "../icons";
import { useT } from "../i18n/shared";
import { useRoleGate } from "../role-context";
import { PageTab, PageTabPanel, PageTabs } from "./primitives/page-tabs";
import { Notice } from "../ui";
import type { ModelOption, ProviderOption } from "./combo-workspace-types";
import {
  EffortSelect,
  StrategySeg,
  TargetEditor,
} from "./combo-workspace-controls";
import { clampedNumberInput } from "./combo-workspace-utils";
import { useCopyFeedback } from "./use-copy-feedback";

type DetailTab = "config" | "about";

export function DetailPanel({
  baseline,
  isCreate = false,
  otherIds,
  otherAliases,
  providerMap,
  providers,
  models,
  onBack,
  onSaved,
  onRequestRemove,
  onSave,
  onDirtyChange,
}: {
  baseline: ComboItem;
  isCreate?: boolean;
  /** Ids of all OTHER combos — rename collisions validate against these. */
  otherIds: string[];
  /** Aliases of all OTHER combos — alias uniqueness validates against these. */
  otherAliases: string[];
  providerMap: Readonly<Record<string, { disabled?: boolean }>>;
  providers: ProviderOption[];
  models: ModelOption[];
  onBack?: () => void;
  onSaved: (item: ComboItem) => void;
  onRequestRemove?: () => void;
  onSave: (
    item: ComboItem,
    isCreate: boolean,
    renameFrom?: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const t = useT();
  const ownerGate = useRoleGate("owner");
  const [tab, setTab] = useState<DetailTab>("config");
  const [draft, setDraft] = useState<ComboItem>(baseline);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const copyScope = useMemo(
    () => ({ comboId: baseline.id, model: baseline.model }),
    [baseline.id, baseline.model],
  );
  const modelCopy = useCopyFeedback<typeof copyScope>();
  const copyOutcome = modelCopy.outcomeFor(copyScope);
  const dirty = !draftEquals(draft, baseline);
  const baselineSyncKey = `${baseline.id}:${baseline.alias ?? ""}:${baseline.strategy}:${baseline.stickyLimit}:${baseline.defaultEffort}:${baseline.targets.map((t) => `${t.provider}/${t.model}:${t.weight ?? 1}`).join(",")}`;
  const effortMap = useMemo(() => {
    const map = new Map<string, string[] | undefined>();
    for (const model of models) {
      map.set(`${model.provider}/${model.id}`, model.reasoningEfforts);
    }
    return map;
  }, [models]);
  const allowedEfforts = useMemo(
    () => intersectComboEfforts(draft.targets, effortMap),
    [draft.targets, effortMap],
  );

  const updateDraft = useCallback(
    (updater: (prev: ComboItem) => ComboItem) => {
      const next = updater(draft);
      setDraft(next);
      onDirtyChange(!draftEquals(next, baseline));
    },
    [draft, baseline, onDirtyChange],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDraft(baseline);
      setMsg(null);
      setTab("config");
      onDirtyChange(false);
    }, 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional: key captures baseline payload
  }, [baselineSyncKey]);

  const save = async () => {
    const code = validateComboDraft(draft, {
      existingIds: otherIds,
      existingAliases: otherAliases,
      isCreate,
      providers: providerMap,
    });
    if (code) {
      setMsg({ ok: false, text: t(`cws.err.${code}`) });
      return;
    }
    setBusy(true);
    const trimmedId = draft.id.trim();
    const alias = draft.alias?.trim() || null;
    const item = {
      ...draft,
      id: trimmedId,
      alias,
      model: comboPublicModelId(trimmedId, alias),
    };
    const renameFrom =
      !isCreate && trimmedId !== baseline.id ? baseline.id : undefined;
    try {
      const res = await onSave(item, isCreate, renameFrom);
      if (!res.ok) {
        setMsg({ ok: false, text: res.error || t("cws.saveFailed") });
        return;
      }
      setMsg({
        ok: true,
        text: isCreate
          ? t("cws.created", { model: item.model })
          : t("cws.saved"),
      });
      onSaved(item);
    } finally {
      setBusy(false);
    }
  };

  const headerModel = isCreate
    ? draft.id.trim()
      ? comboPublicModelId(draft.id, draft.alias)
      : null
    : baseline.model;

  const headerTitle = isCreate ? t("cws.addTitle") : t("cws.detailTitle");

  return (
    <div className="combos-workspace-detail">
      <div className="combos-workspace-detail-head">
        {onBack && (
          <button
            type="button"
            className="btn btn-ghost btn-sm pwi-back-overview"
            onClick={onBack}
            aria-label={t("cws.backToAll")}
          >
            <IconChevron
              style={{ width: 14, height: 14, transform: "rotate(180deg)" }}
              aria-hidden="true"
            />
            {t("cws.allCombos")}
          </button>
        )}
        <div className="combos-workspace-detail-title-wrap">
          <h2 className="combos-workspace-detail-title">{headerTitle}</h2>
          {headerModel ? (
            <code className="combo-detail-id">{headerModel}</code>
          ) : null}
        </div>
        {!isCreate && (
          <button
            type="button"
            className="chip cwi-copy-chip"
            onClick={() => modelCopy.copy(baseline.model, copyScope)}
            title={t("cws.copyModel")}
          >
            <span aria-live="polite">
              {copyOutcome === "copied"
                ? t("cws.copied")
                : copyOutcome === "unavailable"
                  ? t("models.workspace.copyUnavailable")
                  : t("cws.copyModel")}
            </span>
          </button>
        )}
        <div className="combos-workspace-detail-actions">
          {!isCreate && onRequestRemove && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={ownerGate.disabled}
              title={ownerGate.reason}
              onClick={onRequestRemove}
            >
              <IconTrash width={15} height={15} /> {t("common.remove")}
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={(!isCreate && !dirty) || busy || ownerGate.disabled}
            title={ownerGate.reason}
            onClick={() => {
              void save();
            }}
          >
            {busy
              ? t("common.saving")
              : t(isCreate ? "cws.create" : "common.save")}
          </button>
        </div>
      </div>
      {!ownerGate.allowed && ownerGate.reason && (
        <p className="role-gate-hint">{ownerGate.reason}</p>
      )}

      {msg && <Notice tone={msg.ok ? "ok" : "err"}>{msg.text}</Notice>}

      <PageTabs label={t("nav.combos")} className="combos-workspace-tabs">
        <PageTab
          id="cws-tab-config"
          controls="cws-panel-config"
          selected={tab === "config"}
          className={`combos-workspace-tab${tab === "config" ? " combos-workspace-tab--active" : ""}`}
          onClick={() => setTab("config")}
        >
          {t("cws.tab.config")}
        </PageTab>
        <PageTab
          id="cws-tab-about"
          controls="cws-panel-about"
          selected={tab === "about"}
          className={`combos-workspace-tab${tab === "about" ? " combos-workspace-tab--active" : ""}`}
          onClick={() => setTab("about")}
        >
          {t("cws.tab.about")}
        </PageTab>
      </PageTabs>

      {/* Every tab has a control target; only the active editor is mounted. */}
      {(["config", "about"] as const)
        .filter((candidate) => candidate !== tab)
        .map((candidate) => (
          <PageTabPanel
            key={candidate}
            id={`cws-panel-${candidate}`}
            labelledBy={`cws-tab-${candidate}`}
            hidden
          >
            {null}
          </PageTabPanel>
        ))}
      <PageTabPanel
        id={`cws-panel-${tab}`}
        labelledBy={`cws-tab-${tab}`}
        className="combos-workspace-tab-content"
      >
        {tab === "config" ? (
          <div className="cwi-form-grid">
            <div className="cwi-field">
              <label htmlFor="cwi-edit-id">{t("cws.field.id")}</label>
              <input
                id="cwi-edit-id"
                className="input mono"
                value={draft.id}
                disabled={busy}
                onChange={(e) =>
                  updateDraft((d) => ({
                    ...d,
                    id: e.target.value,
                    model: comboPublicModelId(e.target.value, d.alias),
                  }))
                }
              />
              <p
                className="muted"
                style={{ fontSize: "var(--text-label)", margin: "4px 0 0" }}
              >
                {isCreate
                  ? t("cws.field.idInternalHint")
                  : t("cws.field.idHintEdit", {
                      model: comboPublicModelId(draft.id, draft.alias),
                    })}
              </p>
            </div>
            <div className="cwi-field">
              <label htmlFor="cwi-edit-alias">{t("cws.field.alias")}</label>
              <input
                id="cwi-edit-alias"
                className="input mono"
                value={draft.alias ?? ""}
                placeholder={comboModelId(draft.id.trim() || "…")}
                disabled={busy}
                onChange={(e) =>
                  updateDraft((d) => ({
                    ...d,
                    alias: e.target.value.trim() ? e.target.value : null,
                    model: comboPublicModelId(d.id, e.target.value),
                  }))
                }
              />
              <p
                className="muted"
                style={{ fontSize: "var(--text-label)", margin: "4px 0 0" }}
              >
                {t("cws.field.aliasHint")}
              </p>
            </div>
            <div className="cwi-field">
              <span className="field-label">{t("cws.strategy")}</span>
              <StrategySeg
                value={draft.strategy}
                disabled={busy}
                onChange={(strategy) =>
                  updateDraft((d) => ({ ...d, strategy }))
                }
              />
              <p
                className="muted"
                style={{ fontSize: "var(--text-label)", margin: "6px 0 0" }}
              >
                {draft.strategy === "failover"
                  ? t("cws.strategy.failoverHint")
                  : t("cws.strategy.roundRobinHint")}
              </p>
            </div>
            <div className="cwi-field">
              <label htmlFor="cwi-effort">{t("cws.field.defaultEffort")}</label>
              <EffortSelect
                id="cwi-effort"
                value={draft.defaultEffort}
                disabled={busy}
                allowedEfforts={allowedEfforts}
                onChange={(defaultEffort) =>
                  updateDraft((d) => ({ ...d, defaultEffort }))
                }
              />
              <p
                className="muted"
                style={{ fontSize: "var(--text-label)", margin: "4px 0 0" }}
              >
                {t("cws.field.defaultEffortHint")}
              </p>
            </div>
            {draft.strategy === "round-robin" && (
              <div className="cwi-field">
                <label htmlFor="cwi-sticky">{t("cws.field.stickyLimit")}</label>
                <input
                  id="cwi-sticky"
                  className="input mono"
                  type="number"
                  min={1}
                  max={100}
                  value={draft.stickyLimit}
                  disabled={busy}
                  onChange={(e) => {
                    const stickyLimit = clampedNumberInput(
                      e.target.value,
                      1,
                      100,
                    );
                    if (stickyLimit === undefined) return;
                    updateDraft((d) => ({ ...d, stickyLimit }));
                  }}
                />
              </div>
            )}
            <div className="cwi-field">
              <span className="field-label">{t("cws.targets")}</span>
              <p
                className="muted"
                style={{ fontSize: "var(--text-label)", margin: "0 0 8px" }}
              >
                {draft.strategy === "failover"
                  ? t("cws.targets.failoverHint")
                  : t("cws.targets.roundRobinHint")}
              </p>
              <TargetEditor
                targets={draft.targets}
                strategy={draft.strategy}
                providers={providers}
                models={models}
                onChange={(targets) => updateDraft((d) => ({ ...d, targets }))}
              />
            </div>
          </div>
        ) : (
          <section className="pwi-section">
            <h3 className="pwi-section-title">{t("cws.aboutTitle")}</h3>
            <p className="muted" style={{ margin: 0 }}>
              {t("cws.aboutBody")}
            </p>
          </section>
        )}
      </PageTabPanel>
    </div>
  );
}
