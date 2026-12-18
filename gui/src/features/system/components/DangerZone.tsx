import { useRef, useState, type RefObject } from "react";
import { useT } from "../../../i18n/shared";
import { IconPower } from "../../../icons";
import { roleSatisfies, useManagementRole } from "../../../management-role";
import { requestProxyStop } from "../../../stop-proxy";
import { Notice } from "../../../ui";
import {
  Modal,
  ModalActions,
  ModalCard,
  ModalDesc,
  ModalHead,
} from "../../../components/primitives/modal";

const API_BASE = import.meta.env.VITE_API_BASE || "";

/** Danger zone (Systeem home): destructive actions live here — named, separated,
    and behind an explicit confirmation. Never in navigation. */
function StopProxyDialog({
  stopping,
  cancelRef,
  title,
  body,
  cancelLabel,
  stopLabel,
  stoppingLabel,
  onCancel,
  onConfirm,
}: {
  stopping: boolean;
  cancelRef: RefObject<HTMLButtonElement | null>;
  title: string;
  body: string;
  cancelLabel: string;
  stopLabel: string;
  stoppingLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      role="alertdialog"
      aria-labelledby="stop-proxy-title"
      aria-describedby="stop-proxy-desc"
      onDismiss={() => {
        if (!stopping) onCancel();
      }}
      initialFocusRef={cancelRef}
      onClick={(e) => {
        if (e.target === e.currentTarget && !stopping) onCancel();
      }}
    >
      <ModalCard className="modal-card modal-card--narrow">
        <ModalHead titleId="stop-proxy-title" title={title} />
        <ModalDesc id="stop-proxy-desc">{body}</ModalDesc>
        <ModalActions>
          <button
            ref={cancelRef}
            type="button"
            className="btn"
            onClick={onCancel}
            disabled={stopping}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={onConfirm}
            disabled={stopping}
          >
            <IconPower size={13} aria-hidden />{" "}
            {stopping ? stoppingLabel : stopLabel}
          </button>
        </ModalActions>
      </ModalCard>
    </Modal>
  );
}

export default function DangerZone() {
  const t = useT();
  const { role } = useManagementRole();
  const canStop = roleSatisfies(role, "owner");
  const stopTooltip = !canStop
    ? t("role.requiresRole", { role: t("role.owner") })
    : undefined;
  const [confirming, setConfirming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const handleStop = async () => {
    setStopping(true);
    setStopError(null);
    const outcome = await requestProxyStop(API_BASE, {
      formatFailure: (status) =>
        t("dash.stopFailed", { status: String(status) }),
    });
    // Refusals and restore failures return normally instead of dropping the connection.
    // In both cases the proxy did not reach a clean-stop result, so surface the server's
    // remediation inline instead of leaving "stopping…" stuck forever.
    if (!outcome.accepted) {
      setStopping(false);
      setConfirming(false);
      setStopError(outcome.message ?? t("dash.stopFailed", { status: "403" }));
    }
  };

  return (
    <section className="danger-zone" aria-labelledby="danger-zone-title">
      <h3 id="danger-zone-title" className="danger-title">
        {t("danger.title")}
      </h3>
      <div className="danger-row">
        <div className="danger-copy">
          <div className="danger-action">{t("danger.stopAction")}</div>
          <div className="muted">{t("danger.stopBody")}</div>
        </div>
        <button
          type="button"
          className="btn btn-danger"
          disabled={!canStop}
          title={stopTooltip}
          onClick={() => {
            setStopError(null);
            setConfirming(true);
          }}
        >
          <IconPower size={13} aria-hidden /> {t("dash.stop")}
        </button>
      </div>
      {stopError && <Notice tone="err">{stopError}</Notice>}

      {confirming && (
        <StopProxyDialog
          stopping={stopping}
          cancelRef={cancelRef}
          title={t("danger.stopTitle")}
          body={t("danger.stopBody")}
          cancelLabel={t("common.cancel")}
          stopLabel={t("danger.stopAction")}
          stoppingLabel={t("dash.stopping")}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void handleStop()}
        />
      )}
    </section>
  );
}
