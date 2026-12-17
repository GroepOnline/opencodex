export type Contrast = "system" | "standard" | "high";

export const CONTRAST_KEY = "ocx-contrast";

let bootstrapOverride: Contrast | null = null;
const attachedStorageWindows = new WeakSet<EventTarget>();
const contrastListeners = new Set<(next: Contrast) => void>();

function validContrast(value: string | null): value is Contrast {
  return value === "system" || value === "standard" || value === "high";
}

function renderContrast(next: Contrast): void {
  if (next === "system") {
    document.documentElement.removeAttribute("data-contrast");
  } else {
    document.documentElement.setAttribute("data-contrast", next);
  }
}

function persistContrast(next: Contrast): boolean {
  try {
    if (next === "system") localStorage.removeItem(CONTRAST_KEY);
    else localStorage.setItem(CONTRAST_KEY, next);
    return true;
  } catch {
    return false;
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== CONTRAST_KEY) return;
  bootstrapOverride = null;
  const next: Contrast =
    event.key === CONTRAST_KEY && validContrast(event.newValue)
      ? event.newValue
      : "system";
  renderContrast(next);
  for (const listener of contrastListeners) {
    listener(next);
  }
}

function ensureStorageSync(): void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return;
  }
  if (attachedStorageWindows.has(window)) return;
  attachedStorageWindows.add(window);
  window.addEventListener("storage", handleStorageEvent);
}

export function subscribeContrast(
  listener: (next: Contrast) => void,
): () => void {
  ensureStorageSync();
  contrastListeners.add(listener);
  return () => {
    contrastListeners.delete(listener);
  };
}

export function readStoredContrast(): Contrast {
  ensureStorageSync();
  if (bootstrapOverride !== null) return bootstrapOverride;
  try {
    const stored = localStorage.getItem(CONTRAST_KEY);
    if (stored === "standard" || stored === "high") return stored;
  } catch {
    /* ignore */
  }
  const attr = document.documentElement.getAttribute("data-contrast");
  if (attr === "standard" || attr === "high") return attr;
  return "system";
}

export function applyContrast(next: Contrast): boolean {
  ensureStorageSync();
  if (!persistContrast(next)) return false;
  bootstrapOverride = null;
  renderContrast(next);
  return true;
}

export function bootstrapContrast(search: string): void {
  ensureStorageSync();
  bootstrapOverride = null;
  try {
    const params = new URLSearchParams(search);
    const param = params.get("contrast");
    if (validContrast(param)) {
      bootstrapOverride = param;
      renderContrast(param);
      return;
    }
    const stored = localStorage.getItem(CONTRAST_KEY);
    const contrast = validContrast(stored) ? stored : "system";
    renderContrast(contrast);
  } catch {
    /* ignore */
  }
}
