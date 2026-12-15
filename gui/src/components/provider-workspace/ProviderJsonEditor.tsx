/**
 * ProviderJsonEditor — raw JSON config editor pane for the workspace (WP091).
 * Dirty/leave/save guards are managed via the parent's jsonEditor prop contract.
 */
import { useEffect, useId, useRef } from "react";
import { IconAlert, IconCheck, IconInfo } from "../../icons";
import { useT } from "../../i18n/shared";

export interface JsonEditorState {
  open: boolean;
  draft: string;
  isDirty: boolean;
  message?: { ok: boolean; text: string } | null;
  onDraftChange: (value: string) => void;
  onSave: () => Promise<boolean>;
  onClose: () => void;
  onRestore?: () => void;
}

export default function ProviderJsonEditor({
  editor,
  providerName,
  saving,
  onSave,
  message,
}: {
  editor: JsonEditorState;
  providerName: string;
  saving: boolean;
  onSave: () => void;
  message?: { ok: boolean; text: string } | null;
}) {
  const t = useT();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const descriptionId = useId();

  useEffect(() => {
    if (editor.open) textareaRef.current?.focus();
  }, [editor.open]);

  if (!editor.open) return null;

  const activeMessage =
    message === undefined ? (editor.message ?? null) : message;

  return (
    <div className="pwi-json-panel">
      <div className="pwi-json-panel-header">
        <span className="pwi-json-panel-title">
          {t("pws.jsonEditorTitle", { name: providerName })}
        </span>
        <div className="pwi-json-panel-actions">
          {editor.onRestore && editor.isDirty && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={editor.onRestore}
            >
              {t("pws.jsonRestore")}
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={editor.onClose}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={onSave}
            disabled={saving || !editor.isDirty}
          >
            {saving ? t("pws.saving") : t("pws.jsonSave")}
          </button>
        </div>
      </div>
      <p id={descriptionId} className="pwi-json-panel-desc">
        {t("pws.jsonEditorDesc")}
      </p>
      <div className="pwi-json-scope-notice" role="note">
        <IconInfo
          size={15}
          aria-hidden="true"
          className="pwi-json-banner-icon"
        />
        <span>{t("pws.jsonScopeNotice")}</span>
      </div>
      <textarea
        ref={textareaRef}
        className="input pwi-json-textarea"
        value={editor.draft}
        onChange={(e) => editor.onDraftChange(e.target.value)}
        spellCheck={false}
        rows={20}
        aria-label={t("pws.jsonEditorTitle", { name: providerName })}
        aria-describedby={descriptionId}
      />
      {activeMessage && (
        <div
          className={
            activeMessage.ok
              ? "pwi-settings-msg pwi-settings-msg--ok pwi-json-msg"
              : "pwi-settings-msg pwi-settings-msg--err pwi-json-msg"
          }
          role={activeMessage.ok ? "status" : "alert"}
        >
          {activeMessage.ok ? (
            <IconCheck
              size={15}
              aria-hidden="true"
              className="pwi-json-banner-icon"
            />
          ) : (
            <IconAlert
              size={15}
              aria-hidden="true"
              className="pwi-json-banner-icon"
            />
          )}
          <span>{activeMessage.text}</span>
        </div>
      )}
    </div>
  );
}
