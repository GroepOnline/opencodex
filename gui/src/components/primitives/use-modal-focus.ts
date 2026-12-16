import { useEffect, useEffectEvent, useRef, type RefObject } from "react";

export const MODAL_FOCUSABLE_SELECTOR =
  'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex], [contenteditable="true"]';

function available(element: HTMLElement): boolean {
  if (!element.isConnected || element.matches(":disabled")) return false;
  for (
    let parent: HTMLElement | null = element;
    parent;
    parent = parent.parentElement
  ) {
    if (
      parent.hidden ||
      parent.inert ||
      parent.getAttribute("aria-hidden") === "true"
    )
      return false;
    const style = element.ownerDocument.defaultView?.getComputedStyle(parent);
    if (style?.display === "none" || style?.visibility === "hidden")
      return false;
    if (
      parent.tagName === "DETAILS" &&
      !parent.hasAttribute("open") &&
      !parent.querySelector("summary")?.contains(element)
    )
      return false;
  }
  return true;
}

export function getModalFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR),
  ).filter((element) => element.tabIndex >= 0 && available(element));
}

function controlledPopups(dialog: HTMLElement, doc: Document): HTMLElement[] {
  return [...dialog.querySelectorAll('[aria-expanded="true"][aria-controls]')]
    .flatMap((trigger) =>
      (trigger.getAttribute("aria-controls") ?? "").split(/\s+/),
    )
    .map((id) => doc.getElementById(id))
    .filter((popup) => popup !== null);
}

function modalFocusContains(
  container: HTMLElement,
  dialog: HTMLElement,
  element: Element | null,
): boolean {
  return (
    element !== null &&
    (container.contains(element) ||
      controlledPopups(dialog, container.ownerDocument).some((popup) =>
        popup.contains(element),
      ))
  );
}

function focusInitialTarget(
  container: HTMLElement,
  preferred: HTMLElement | null,
) {
  if (
    preferred &&
    container.contains(preferred) &&
    available(preferred) &&
    (preferred.tabIndex >= 0 || preferred.hasAttribute("tabindex"))
  ) {
    preferred.focus();
    return;
  }
  (getModalFocusable(container)[0] ?? container).focus();
}

function hasBlockingNativeDialog(doc: Document): boolean {
  return [...doc.querySelectorAll("dialog[open]")].some((nativeDialog) => {
    if (nativeDialog.contains(doc.activeElement)) return true;
    try {
      return nativeDialog.matches(":modal");
    } catch {
      // Older DOM implementations cannot evaluate `:modal`; keep the prior
      // conservative behavior there rather than letting two traps compete.
      return true;
    }
  });
}

/** Focus ownership for non-native overlays; native dialogs and nested popups keep their own events. */
export function useModalFocus(
  containerRef: RefObject<HTMLElement | null>,
  options: {
    onClose?: () => void;
    isSuspended?: boolean;
    initialFocusRef?: RefObject<HTMLElement | null>;
  } = {},
) {
  const suspended = useEffectEvent(() => options.isSuspended);
  const initialFocus = useEffectEvent(
    () => options.initialFocusRef?.current ?? null,
  );
  const dismiss = useEffectEvent(() => {
    if (!options.onClose) return false;
    options.onClose();
    return true;
  });
  const wasSuspendedRef = useRef(Boolean(options.isSuspended));

  useEffect(() => {
    const isSuspended = Boolean(options.isSuspended);
    const wasSuspended = wasSuspendedRef.current;
    wasSuspendedRef.current = isSuspended;
    if (!wasSuspended || isSuspended) return;
    const container = containerRef.current;
    if (!container) return;
    const doc = container.ownerDocument;
    if (hasBlockingNativeDialog(doc)) return;
    const dialog =
      container.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]') ??
      container;
    const top = [...doc.querySelectorAll('[aria-modal="true"]')].at(-1);
    if (top && top !== dialog) return;
    if (
      doc.activeElement &&
      modalFocusContains(container, dialog, doc.activeElement)
    )
      return;
    focusInitialTarget(container, initialFocus());
  }, [containerRef, options.isSuspended]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const doc = container.ownerDocument;
    const dialog =
      container.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]') ??
      container;
    const previous =
      doc.defaultView &&
      doc.activeElement instanceof doc.defaultView.HTMLElement
        ? doc.activeElement
        : null;
    const parents: HTMLElement[] = [];
    for (
      let parent = previous?.parentElement;
      parent;
      parent = parent.parentElement
    )
      parents.push(parent);
    const ownsFocus = () => {
      if (suspended() || hasBlockingNativeDialog(doc)) return false;
      const top = [...doc.querySelectorAll('[aria-modal="true"]')].at(-1);
      return !top || top === dialog;
    };
    const contains = (element: Element | null) =>
      modalFocusContains(container, dialog, element);
    const focusInitial = () => focusInitialTarget(container, initialFocus());
    const onFocus = () => {
      if (ownsFocus() && !contains(doc.activeElement)) focusInitial();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !ownsFocus()) return;
      if (event.key === "Escape") {
        if (dismiss()) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (event.key !== "Tab") return;
      if (!container.contains(doc.activeElement) && contains(doc.activeElement))
        return;
      const list = getModalFocusable(container);
      if (list.length === 0) {
        event.preventDefault();
        container.focus();
        return;
      }
      const index = list.findIndex((element) => element === doc.activeElement);
      const next = event.shiftKey
        ? index <= 0
          ? list.length - 1
          : index - 1
        : index === list.length - 1 || index < 0
          ? 0
          : index + 1;
      event.preventDefault();
      list[next]?.focus();
    };
    if (ownsFocus()) focusInitial();
    doc.addEventListener("focusin", onFocus);
    doc.addEventListener("keydown", onKeyDown);
    return () => {
      doc.removeEventListener("focusin", onFocus);
      doc.removeEventListener("keydown", onKeyDown);
      if (previous && available(previous)) previous.focus();
      else {
        for (const parent of parents) {
          if (!parent.isConnected) continue;
          const fallback = getModalFocusable(parent).find(
            (element) => !container.contains(element),
          );
          if (fallback) {
            fallback.focus();
            break;
          }
        }
      }
    };
  }, [containerRef]);
}
