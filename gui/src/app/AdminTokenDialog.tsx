import { useId, useState, type FormEvent } from "react";
import {
  WorkspaceDialog,
  WorkspaceDialogActions,
  WorkspaceDialogBackdrop,
  WorkspaceDialogBody,
  WorkspaceDialogTitle,
} from "../components/primitives/workspace-dialog";
import { IconEye, IconEyeOff } from "../icons";
import { useT } from "../i18n/shared";

export default function AdminTokenDialog({
  open,
  onSubmit,
  onCancel,
}: {
  open: boolean;
  onSubmit: (token: string) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const titleId = useId();
  const inputId = useId();
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [previousOpen, setPreviousOpen] = useState(open);

  if (open !== previousOpen) {
    setPreviousOpen(open);
    if (!open) {
      setToken("");
      setShowToken(false);
    }
  }

  if (!open) return null;

  const handleClose = () => {
    setToken("");
    setShowToken(false);
    onCancel();
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) return;
    setToken("");
    setShowToken(false);
    onSubmit(trimmed);
  };

  return (
    <WorkspaceDialogBackdrop onClick={handleClose}>
      <WorkspaceDialog
        role="dialog"
        aria-labelledby={titleId}
        className="dialog admin-token-dialog"
        onDismiss={handleClose}
      >
        <div className="admin-token-dialog-header">
          <WorkspaceDialogTitle
            id={titleId}
            className="admin-token-dialog-title"
          >
            {t("auth.adminDialogTitle")}
          </WorkspaceDialogTitle>
          <WorkspaceDialogBody className="admin-token-dialog-body">
            {t("auth.adminDialogBody")}
          </WorkspaceDialogBody>
        </div>

        <form className="admin-token-form" onSubmit={handleSubmit}>
          <label className="admin-token-label" htmlFor={inputId}>
            {t("auth.adminTokenLabel")}
          </label>
          <div className="admin-token-input-wrap">
            <input
              id={inputId}
              type={showToken ? "text" : "password"}
              autoComplete="off"
              spellCheck={false}
              className="admin-token-input"
              placeholder={t("auth.adminTokenPlaceholder")}
              value={token}
              onChange={(event) => setToken(event.target.value)}
            />
            <button
              type="button"
              className="admin-token-toggle"
              aria-label={showToken ? t("auth.hideToken") : t("auth.showToken")}
              aria-pressed={showToken}
              onClick={() => setShowToken((prev) => !prev)}
            >
              {showToken ? (
                <IconEyeOff size={15} aria-hidden />
              ) : (
                <IconEye size={15} aria-hidden />
              )}
            </button>
          </div>

          <WorkspaceDialogActions>
            <button type="button" className="btn" onClick={handleClose}>
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={token.trim().length === 0}
            >
              {t("auth.unlock")}
            </button>
          </WorkspaceDialogActions>
        </form>
      </WorkspaceDialog>
    </WorkspaceDialogBackdrop>
  );
}
