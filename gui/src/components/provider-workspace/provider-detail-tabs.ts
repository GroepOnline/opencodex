import type { TFn } from "../../i18n/shared";
import type { ProviderAuthSurface } from "../../provider-workspace/auth";

export type ProviderDetailTabId =
  "overview" | "models" | "usage" | "accounts" | "settings";

export function buildProviderDetailTabs(
  t: TFn,
  authSurface: ProviderAuthSurface,
): { id: ProviderDetailTabId; label: string }[] {
  return [
    { id: "overview", label: t("pws.tab.overview") },
    { id: "models", label: t("pws.tab.models") },
    { id: "usage", label: t("pws.tab.usage") },
    ...(authSurface
      ? [
          {
            id: "accounts" as const,
            label:
              authSurface === "api-keys"
                ? t("pws.apiKeys")
                : t("pws.tab.accounts"),
          },
        ]
      : []),
    { id: "settings", label: t("pws.tab.settings") },
  ];
}
