/**
 * ProviderJsonEditor — read-only redacted JSON config viewer for the workspace.
 */
import { useRef, useEffect } from "react";
import { useT } from "../../i18n/shared";
import {
  IconAlert,
  IconCheck,
  IconCopy,
  IconDownload,
  IconX,
} from "../../icons";

export interface JsonEditorState {
  open: boolean;
  json: string;
  message?: { ok: boolean; text: string } | null;
  onCopy: () => Promise<boolean> | void;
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
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (editor.open) headingRef.current?.focus();
  }, [editor.open]);

  if (!editor.open) return null;

  const activeMessage = message ?? editor.message ?? null;

  return (
    <section className="pwi-json-panel" aria-labelledby="pwi-json-panel-title">
      <div className="pwi-json-panel-header">
        <h2
          id="pwi-json-panel-title"
          ref={headingRef}
          tabIndex={-1}
          className="pwi-json-panel-title"
        >
          {t("pws.jsonEditorTitle", { name: providerName })}
        </h2>
        <div className="pwi-json-panel-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm pwi-json-action-btn"
            onClick={() => {
              void editor.onCopy();
            }}
            disabled={!editor.json}
          >
            <IconCopy size={15} aria-hidden="true" />
            <span>{t("pws.jsonCopy")}</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm pwi-json-action-btn"
            onClick={editor.onDownload}
            disabled={!editor.json}
          >
            <IconDownload size={15} aria-hidden="true" />
            <span>{t("pws.jsonDownload")}</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={editor.onClose}
          >
            <IconX size={15} aria-hidden="true" />
            <span>{t("common.close")}</span>
          </button>
        </div>
      </div>
      <p className="pwi-json-panel-desc muted">{t("pws.jsonEditorDesc")}</p>
      <div className="pwi-json-viewer">
        <pre
          className="pwi-json-code"
          tabIndex={0}
          aria-label={t("pws.jsonCodeAria")}
        >
          {editor.json}
        </pre>
      </div>
      {activeMessage && (
        <div
          role={activeMessage.ok ? "status" : "alert"}
          aria-live="polite"
          className={
            activeMessage.ok
              ? "pwi-settings-msg pwi-settings-msg--ok pwi-json-msg"
              : "pwi-settings-msg pwi-settings-msg--err pwi-json-msg"
          }
        >
          {activeMessage.ok ? (
            <IconCheck size={15} aria-hidden="true" />
          ) : (
            <IconAlert size={15} aria-hidden="true" />
          )}
          <span>{activeMessage.text}</span>
        </div>
      )}
    </section>
  );
}
