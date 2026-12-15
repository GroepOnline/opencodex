/**
 * ProviderJsonEditor — read-only sanitized JSON config viewer and export pane for the workspace (WP091).
 */
import { useRef, useEffect } from "react";
import { useT } from "../../i18n/shared";

export interface JsonEditorState {
  open: boolean;
  draft: string;
  onCopy: () => void | Promise<boolean>;
  onDownload: () => void;
  onClose: () => void;
}

export default function ProviderJsonEditor({
  editor,
  providerName,
  message,
}: {
  editor: JsonEditorState;
  providerName: string;
  message?: { ok: boolean; text: string } | null;
}) {
  const t = useT();
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editor.open) textareaRef.current?.focus();
  }, [editor.open]);

  if (!editor.open) return null;

  return (
    <div className="pwi-json-panel">
      <div className="pwi-json-panel-header">
        <span className="pwi-json-panel-title">
          {t("pws.jsonEditorTitle", { name: providerName })}
        </span>
        <div className="pwi-json-panel-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              void editor.onCopy();
            }}
            disabled={!editor.draft}
          >
            {t("pws.jsonCopy")}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={editor.onDownload}
            disabled={!editor.draft}
          >
            {t("pws.jsonDownload")}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={editor.onClose}
          >
            {t("common.close")}
          </button>
        </div>
      </div>
      <p className="pwi-json-panel-desc muted">{t("pws.jsonEditorDesc")}</p>
      <textarea
        ref={textareaRef}
        className="input pwi-json-textarea"
        value={editor.draft}
        readOnly
        spellCheck={false}
        rows={20}
        aria-label={t("pws.jsonEditorDesc")}
      />
      {message && (
        <div
          className={
            message.ok
              ? "pwi-settings-msg pwi-settings-msg--ok"
              : "pwi-settings-msg pwi-settings-msg--err"
          }
        >
          {message.text}
        </div>
      )}
    </div>
  );
}
