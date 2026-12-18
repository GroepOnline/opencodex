import { saveConfigPreservingClaudeCode } from "../config";
import {
  configuredKeyCount,
  listProviderApiKeys,
  type ProviderApiKeyInfo,
} from "../providers/api-keys";
import { activeProviderCooldowns } from "../providers/cap-cooldown";
import {
  clearKeyCooldowns,
  getKeyCooldownUntil,
} from "../providers/key-failover";
import { getProviderAccountOccupancy } from "../providers/account-runtime-state";
import type { OcxConfig } from "../types";

export type InspectedApiKey = ProviderApiKeyInfo & {
  cooldownUntil?: number;
  lastUsedAt?: number;
  inFlight?: number;
};

/** Management adapter: drop key-pool cooldowns after the operator edits keys. */
export function clearKeyPoolCooldowns(
  providerName?: string,
  config?: OcxConfig,
): void {
  if (clearKeyCooldowns(providerName, config) && config) {
    saveConfigPreservingClaudeCode(config);
  }
}

/** Live key-pool view: masked keys plus which ones Availability is currently cooling. */
export function inspectKeyPool(
  config: OcxConfig,
  name: string,
  now = Date.now(),
): { activeId: string | null; keys: InspectedApiKey[] } {
  const listed = listProviderApiKeys(config, name);
  return {
    activeId: listed.activeId,
    keys: listed.keys.map((key) => {
      const cooldownUntil = getKeyCooldownUntil(name, key.id, now);
      const occ = getProviderAccountOccupancy("key-pool", name, key.id);
      return {
        ...key,
        ...(cooldownUntil ? { cooldownUntil } : {}),
        ...(occ.lastUsedAt ? { lastUsedAt: occ.lastUsedAt } : {}),
        ...(occ.inFlight > 0 ? { inFlight: occ.inFlight } : {}),
      };
    }),
  };
}

/** Live routing read-model: pool size, first hop, cooling keys, cap window. No secrets. */
export type AvailabilityProviderView = {
  name: string;
  keyPoolCount: number;
  hopProvider?: string;
  hopModel?: string;
  coolingKeyCount: number;
  capUntil?: number;
  capDisabled?: boolean;
};

export function inspectAvailability(
  config: OcxConfig,
  now = Date.now(),
): { providers: AvailabilityProviderView[] } {
  const caps = activeProviderCooldowns(config, now);
  const providers: AvailabilityProviderView[] = [];
  for (const [name, provider] of Object.entries(config.providers)) {
    const keyPoolCount = configuredKeyCount(provider);
    const hop = provider.fallback?.[0];
    const coolingKeyCount =
      (provider.apiKeyPool?.length ?? 0) >= 2
        ? inspectKeyPool(config, name, now).keys.filter(
            (key) =>
              typeof key.cooldownUntil === "number" && key.cooldownUntil > now,
          ).length
        : 0;
    const cap = caps[name];
    providers.push({
      name,
      keyPoolCount,
      coolingKeyCount,
      ...(hop?.provider
        ? { hopProvider: hop.provider, hopModel: hop.model }
        : {}),
      ...(cap
        ? { capUntil: cap.until, capDisabled: cap.disabledProvider === true }
        : {}),
    });
  }
  return { providers };
}
