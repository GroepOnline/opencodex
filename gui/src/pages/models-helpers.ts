import { modelVisible, type ProviderModelMap } from "../model-visibility";
import type { ConfiguredProviderSummary } from "../models-groups";
import type { ModelRow, ProviderContextCapsResponse } from "./models-shared";

export type CachedModelsPage = {
  models: ModelRow[];
  providers: ConfiguredProviderSummary[];
  selectedModels: ProviderModelMap;
  disabled: string[];
  contextCaps: Record<string, number>;
  contextCapValue: number;
};

export function assertCatalogPayload<T>(
  payload: T | undefined,
): asserts payload is T {
  if (payload === undefined) throw new Error("models payload missing");
}

export function configuredContextCapValue(
  capsData: ProviderContextCapsResponse,
): number | undefined {
  return typeof capsData.value === "number" &&
    Number.isFinite(capsData.value) &&
    capsData.value > 0
    ? capsData.value
    : typeof capsData.cap === "number" &&
        Number.isFinite(capsData.cap) &&
        capsData.cap > 0
      ? capsData.cap
      : undefined;
}

export function selectedModelIsVisible(
  model: ModelRow | undefined,
  selectedModels: ProviderModelMap,
  disabled: Set<string>,
): boolean {
  return model
    ? modelVisible(
        selectedModels,
        model.provider,
        model.id,
        model.native === true,
        disabled.has(model.namespaced),
      )
    : false;
}
