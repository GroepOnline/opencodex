import type { ReactNode, RefObject } from "react";
import { Modal, ModalCard } from "../primitives/modal";

export function StorageConfirmDialog({
  labelledBy,
  onDismiss,
  initialFocusRef,
  children,
}: {
  labelledBy: string;
  onDismiss: () => void;
  initialFocusRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  return (
    <Modal
      aria-labelledby={labelledBy}
      onDismiss={onDismiss}
      initialFocusRef={initialFocusRef}
      onClick={onDismiss}
    >
      <ModalCard onClick={(e) => e.stopPropagation()}>{children}</ModalCard>
    </Modal>
  );
}

export function StorageConfirmActions({ children }: { children: ReactNode }) {
  return (
    <div className="dialog-actions" style={{ marginTop: 16 }}>
      {children}
    </div>
  );
}
