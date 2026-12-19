import type { TFn } from "../../i18n/shared";
import type { refreshProviderModels } from "../../provider-workspace/refresh-models";

type RefreshModelsResult = Awaited<ReturnType<typeof refreshProviderModels>>;

export function providerFetchModelsNotice(
  t: TFn,
  provider: string,
  result: RefreshModelsResult,
): { provider: string; ok: boolean; text: string } {
  if (!result.ok) {
    return {
      provider,
      ok: false,
      text: t("pws.fetchModelsFailed", { error: result.error }),
    };
  }
  if (result.source === "static") {
    return {
      provider,
      ok: true,
      text: t("pws.fetchModelsStatic", { count: result.count }),
    };
  }
  if (result.source === "passthrough") {
    return { provider, ok: true, text: t("pws.fetchModelsPassthrough") };
  }
  return {
    provider,
    ok: true,
    text: t("pws.fetchModelsOk", { count: result.count, provider }),
  };
}
