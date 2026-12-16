export type Contrast = "system" | "standard" | "high";

export const CONTRAST_KEY = "ocx-contrast";

export function readStoredContrast(): Contrast {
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

export function applyContrast(next: Contrast): void {
  if (next === "system") {
    document.documentElement.removeAttribute("data-contrast");
  } else {
    document.documentElement.setAttribute("data-contrast", next);
  }
  try {
    if (next === "system") localStorage.removeItem(CONTRAST_KEY);
    else localStorage.setItem(CONTRAST_KEY, next);
  } catch {
    /* ignore */
  }
}

export function bootstrapContrast(search: string): void {
  try {
    const params = new URLSearchParams(search);
    const param = params.get("contrast");
    const contrast =
      param === "standard" || param === "high" || param === "system"
        ? param
        : localStorage.getItem(CONTRAST_KEY);
    if (contrast === "standard" || contrast === "high") {
      document.documentElement.setAttribute("data-contrast", contrast);
      localStorage.setItem(CONTRAST_KEY, contrast);
    } else if (param === "system") {
      document.documentElement.removeAttribute("data-contrast");
      localStorage.removeItem(CONTRAST_KEY);
    }
  } catch {
    /* ignore */
  }
}
