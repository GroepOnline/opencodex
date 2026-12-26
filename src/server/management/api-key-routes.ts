import { saveConfigPreservingClaudeCode } from "../../config";
import { readJsonBodyCapped } from "../../lib/request-body";
import type { OcxApiKeyEntry } from "../../api-key-types";
import type { OcxConfig } from "../../types";
import { getBudgetTracker } from "../../usage/budgets";
import {
  applyApiKeyPolicyPatch,
  validateApiKeyPolicyInput,
} from "../api-key-policy";
import { jsonResponse } from "../auth-cors";
import { buildApiAccessEndpoints } from "./api-access";

function serializeApiKeyMetadata(k: OcxApiKeyEntry, spentUsd: number) {
  return {
    id: k.id,
    name: k.name,
    prefix: k.key.slice(0, k.key.startsWith("ocx_data_") ? 15 : 8) + "...",
    createdAt: k.createdAt,
    ...(k.allowedModels ? { allowedModels: k.allowedModels } : {}),
    ...(k.expiresAt ? { expiresAt: k.expiresAt } : {}),
    ...(k.budgetUsd !== undefined ? { budgetUsd: k.budgetUsd } : {}),
    ...(k.rpmLimit !== undefined ? { rpmLimit: k.rpmLimit } : {}),
    spentUsd: Number(spentUsd.toFixed(6)),
  };
}

export async function handleApiKeyRoutes(
  req: Request,
  url: URL,
  config: OcxConfig,
): Promise<Response | null> {
  if (url.pathname === "/api/keys" && req.method === "GET") {
    const keys = config.apiKeys ?? [];
    const tracker = getBudgetTracker(config.budgets);
    const endpoints = buildApiAccessEndpoints(config, {
      requestUrl: req.url,
      requestHost: req.headers.get("host"),
      requestOrigin: req.headers.get("origin"),
    });
    return jsonResponse(
      {
        keys: keys.map((k) =>
          serializeApiKeyMetadata(k, tracker.getApiKeySpendUsd(k.id)),
        ),
        ...endpoints,
      },
      200,
      req,
      config,
    );
  }

  if (url.pathname === "/api/keys" && req.method === "POST") {
    const body = (await readJsonBodyCapped(req)) as Record<string, unknown>;
    const name =
      (typeof body.name === "string" ? body.name : "").trim() || "default";
    const validated = validateApiKeyPolicyInput(body, {
      allowNullClear: false,
    });
    if (!validated.ok) {
      return jsonResponse({ error: validated.error }, 400, req, config);
    }
    const providerKeys = Object.values(config.providers)
      .map((p) => p.apiKey ?? "")
      .filter(Boolean)
      .join("|");
    const salt = crypto.randomUUID();
    const hashInput = `${providerKeys}|${salt}|${Date.now()}`;
    const hashBuf = new Bun.CryptoHasher("sha256").update(hashInput).digest();
    const key = "ocx_data_" + Buffer.from(hashBuf).toString("hex").slice(0, 40);
    const entry = applyApiKeyPolicyPatch(
      {
        id: crypto.randomUUID(),
        name,
        key,
        createdAt: new Date().toISOString(),
      },
      validated.patch,
    );
    config.apiKeys = [...(config.apiKeys ?? []), entry];
    saveConfigPreservingClaudeCode(config);
    return jsonResponse(
      {
        id: entry.id,
        name: entry.name,
        key: entry.key,
        createdAt: entry.createdAt,
        ...(entry.allowedModels ? { allowedModels: entry.allowedModels } : {}),
        ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
        ...(entry.budgetUsd !== undefined
          ? { budgetUsd: entry.budgetUsd }
          : {}),
        ...(entry.rpmLimit !== undefined ? { rpmLimit: entry.rpmLimit } : {}),
        spentUsd: 0,
      },
      201,
      req,
      config,
    );
  }

  if (url.pathname.startsWith("/api/keys/") && req.method === "PATCH") {
    const rawId = url.pathname.slice("/api/keys/".length);
    let id = "";
    try {
      id = rawId ? decodeURIComponent(rawId) : "";
    } catch {
      return jsonResponse({ error: "Invalid API key id" }, 400, req, config);
    }
    if (!id || id.includes("/")) {
      return jsonResponse({ error: "API key not found" }, 404, req, config);
    }
    const body = (await readJsonBodyCapped(req)) as Record<string, unknown>;
    const keys = config.apiKeys ?? [];
    const index = keys.findIndex((k) => k.id === id);
    if (index < 0) {
      return jsonResponse({ error: "API key not found" }, 404, req, config);
    }
    const validated = validateApiKeyPolicyInput(body, { allowNullClear: true });
    if (!validated.ok) {
      return jsonResponse({ error: validated.error }, 400, req, config);
    }
    let nextName = keys[index]!.name;
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || !body.name.trim()) {
        return jsonResponse(
          { error: "name must be a non-empty string" },
          400,
          req,
          config,
        );
      }
      nextName = body.name.trim();
    }
    const updated = applyApiKeyPolicyPatch(
      { ...keys[index]!, name: nextName },
      validated.patch,
    );
    const nextKeys = [...keys];
    nextKeys[index] = updated;
    config.apiKeys = nextKeys;
    saveConfigPreservingClaudeCode(config);
    const tracker = getBudgetTracker(config.budgets);
    return jsonResponse(
      serializeApiKeyMetadata(updated, tracker.getApiKeySpendUsd(updated.id)),
      200,
      req,
      config,
    );
  }

  if (url.pathname === "/api/keys" && req.method === "DELETE") {
    const body = (await readJsonBodyCapped(req)) as { id?: string };
    if (!body.id) {
      return jsonResponse({ error: "id required" }, 400, req, config);
    }
    const existingKeys = config.apiKeys ?? [];
    const nextKeys = existingKeys.filter((k) => k.id !== body.id);
    if (nextKeys.length === existingKeys.length) {
      return jsonResponse({ error: "API key not found" }, 404, req, config);
    }
    config.apiKeys = nextKeys;
    saveConfigPreservingClaudeCode(config);
    return jsonResponse({ success: true }, 200, req, config);
  }

  return null;
}
