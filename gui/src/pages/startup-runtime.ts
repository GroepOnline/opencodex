import type { TFn } from "../i18n/shared";
import {
  isTrayStatusData,
  type StartupHealthData,
  type TrayStatusData,
} from "./startup-shared";

export type CodexRuntimeSettings = {
  version?: string | null;
  newerAvailable?: { path?: string; version?: string | null } | null;
  catalogClamp?: {
    active?: boolean;
    removedEfforts?: string[];
    runtimeVersion?: string | null;
  };
};

export type StartupPageCache = {
  data: StartupHealthData;
  warning: string | null;
  fix: string | null;
  tray: TrayStatusData | null;
};

export const STARTUP_PAGE_CACHE_PREFIX = "ocx.startup.page.v1:";

function shellChain(commands: string[], platform: string | undefined): string {
  // Windows PowerShell 5.x rejects bash `&&`; `;` works in PowerShell and cmd.
  const sep = platform === "win32" ? "; " : " && ";
  return commands.join(sep);
}

export function deriveCodexRuntimeNotice(
  runtime: CodexRuntimeSettings | undefined,
  t: TFn,
  platform?: string,
): { warning: string | null; fix: string | null } {
  if (!runtime) return { warning: null, fix: null };
  const clampActive = Boolean(runtime.catalogClamp?.active);
  const newer = Boolean(runtime.newerAvailable);
  const version =
    (clampActive ? runtime.catalogClamp?.runtimeVersion : runtime.version) ??
    runtime.version ??
    "unknown";
  const efforts = (runtime.catalogClamp?.removedEfforts ?? []).join(", ");
  const doctorSync = shellChain(
    ["ocx doctor --fix-codex-runtime", "ocx sync"],
    platform,
  );
  if (clampActive) {
    return {
      warning: efforts
        ? t("startup.codexRuntime.clampHiddenWithEfforts", { version, efforts })
        : t("startup.codexRuntime.clampHidden", { version }),
      fix: newer ? doctorSync : "ocx sync",
    };
  }
  if (newer) {
    return {
      warning: t("startup.codexRuntime.olderBinary", { version }),
      fix: doctorSync,
    };
  }
  return { warning: null, fix: null };
}

export async function loadStartupTray(
  apiBase: string,
  platform: string,
  signal?: AbortSignal,
) {
  if (platform !== "win32") return { tray: null, error: false };
  try {
    const response = await fetch(`${apiBase}/api/windows-tray`, { signal });
    if (!response.ok) throw new Error("tray status failed");
    const tray: unknown = await response.json();
    if (!isTrayStatusData(tray)) throw new Error("invalid tray status");
    return { tray, error: false };
  } catch {
    return { tray: null, error: true };
  }
}
