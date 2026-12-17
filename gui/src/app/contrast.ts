export type Contrast = "system" | "standard" | "high";

export const CONTRAST_KEY = "ocx-contrast";

let bootstrapOverride: Contrast | null = null;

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

export function readStoredContrast(): Contrast {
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
  bootstrapOverride = next;
  renderContrast(next);
  return persistContrast(next);
}

export function bootstrapContrast(search: string): void {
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
