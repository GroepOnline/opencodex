import type { TFn } from "../../i18n/shared";

export function endpointChoiceLabel(
  t: TFn,
  id: string,
  fallbackLabel: string,
): string {
  switch (id) {
    case "token-plan":
      return t("modal.endpoint.tokenPlan");
    case "payg":
      return t("modal.endpoint.payAsYouGo");
    case "custom":
      return t("modal.endpoint.custom");
    default:
      return fallbackLabel;
  }
}
