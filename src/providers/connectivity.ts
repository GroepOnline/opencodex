import {
  ProviderOutboundPolicyError,
  providerOutboundGet,
  providerRedirectError,
} from "../lib/provider-outbound";
import {
  extractModelEnvelopeRows,
  extractProviderModelItems,
  readBoundedDiscoveryJson,
  resolveProviderModelDiscovery,
} from "./model-discovery";
import type { OcxProviderConfig } from "../types";

export interface ProviderConnectivityResult {
  ok: boolean;
  latencyMs: number;
  models?: number;
  message?: string;
  error?: string;
}

export interface ProbeProviderConnectivityOptions {
  timeoutMs?: number;
}

/**
 * Lightweight connectivity probe: perform the provider's live /models fetch DIRECTLY and
 * report only real upstream evidence. The catalog aggregate (fetchAllModels) deliberately
 * hides fetch failures behind stale/static fallbacks, so a catalog-presence check would
 * let a static-catalog provider with a fake key "pass" — this helper never uses it.
 */
export async function probeProviderConnectivity(
  name: string,
  prov: OcxProviderConfig,
  options: ProbeProviderConnectivityOptions = {},
): Promise<ProviderConnectivityResult> {
  if (prov.disabled) {
    return {
      ok: false,
      error: "Provider is disabled",
      latencyMs: 0,
    };
  }
  if (prov.authMode === "forward") {
    return {
      ok: true,
      latencyMs: 0,
      message:
        "Passthrough provider is configured (forwards your Codex login; no upstream /models).",
    };
  }
  if (prov.liveModels === false) {
    return {
      ok: false,
      latencyMs: 0,
      error: "static catalog only — upstream not verified",
    };
  }
  const timeoutMs = options.timeoutMs ?? 8000;
  const started = Date.now();
  try {
    const { resolveModelsAuthToken, buildModelsRequest } =
      await import("../oauth");
    const apiKey = await resolveModelsAuthToken(name, prov);
    if (prov.authMode === "oauth" && !apiKey) {
      return {
        ok: false,
        latencyMs: 0,
        error: "static catalog only — upstream not verified (not logged in)",
      };
    }
    const { url: modelsUrl, headers } = buildModelsRequest(prov, apiKey, name);
    const discovery = resolveProviderModelDiscovery(name, prov);
    const res = await providerOutboundGet(name, prov, modelsUrl, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - started;
    const redirectError = await providerRedirectError(res, modelsUrl);
    if (redirectError) {
      return {
        ok: false,
        latencyMs,
        error: redirectError,
      };
    }
    if (!res.ok) {
      try {
        void res.body?.cancel().catch(() => undefined);
      } catch {
        // Best-effort release for non-conforming response streams.
      }
      return {
        ok: false,
        latencyMs,
        error: `upstream /models returned ${res.status}`,
      };
    }
    const bounded = await readBoundedDiscoveryJson(
      res,
      discovery.maxResponseBytes,
    );
    if (!bounded.ok) {
      return {
        ok: false,
        latencyMs,
        error:
          bounded.reason === "response_too_large"
            ? `upstream /models exceeded the ${discovery.maxResponseBytes}-byte response limit`
            : "upstream /models returned invalid JSON",
      };
    }
    // OpenAI-style lists (and Together top-level arrays) use the same validation/dedupe/filter
    // as catalog discovery. Google's /v1beta/models uses `models[].name` and remains a
    // connectivity-only count because it is not an authoritative catalog source.
    const record =
      bounded.value !== null &&
      typeof bounded.value === "object" &&
      !Array.isArray(bounded.value)
        ? (bounded.value as Record<string, unknown>)
        : undefined;
    const extracted =
      Array.isArray(bounded.value) || Array.isArray(record?.data)
        ? extractProviderModelItems(bounded.value, discovery)
        : extractModelEnvelopeRows(bounded.value, discovery.maxModels, [
            "models",
          ]);
    if (!extracted.ok) {
      return {
        ok: false,
        latencyMs,
        error:
          extracted.reason === "too_many_models"
            ? `upstream /models exceeded the ${discovery.maxModels}-row model limit`
            : "upstream /models returned an unexpected shape",
      };
    }
    const models =
      "items" in extracted ? extracted.items.length : extracted.rows.length;
    return {
      ok: true,
      latencyMs,
      models,
      message: `Connected — ${models} model${models === 1 ? "" : "s"} available.`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error:
        err instanceof ProviderOutboundPolicyError
          ? `upstream /models blocked by destination policy: ${err.message}`
          : err instanceof Error
            ? err.message
            : "Connection test failed",
    };
  }
}
