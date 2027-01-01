import type { OcxParsedRequest, OcxProviderConfig } from "../types";
import {
  isAllowedToolChoice,
  namespacedToolName,
  resolveToolChoiceWireName,
  toolAllowedByChoice,
} from "../types";
import { resolveProviderCompat } from "../providers/compat";

const ZEN_SCHEMA_MAP_KEYS = new Set(["properties", "$defs", "definitions"]);
const ZEN_DROPPED_SCHEMA_KEYS = new Set(["encrypted"]);

function sanitizeZenSchemaMap(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return sanitizeZenToolParameters(value);
  const out: Record<string, unknown> = {};
  for (const [name, child] of Object.entries(
    value as Record<string, unknown>,
  )) {
    out[name] = sanitizeZenToolParameters(child);
  }
  return out;
}

function sanitizeZenToolParameters(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeZenToolParameters);
  if (!value || typeof value !== "object") return value;
  const input = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(input)) {
    if (ZEN_DROPPED_SCHEMA_KEYS.has(key)) continue;
    if (key === "required" && Array.isArray(child) && child.length === 0)
      continue;
    if (key === "type" && Array.isArray(child)) {
      const nonNull = child.filter((entry) => entry !== "null");
      if (child.includes("null")) out.nullable = true;
      if (nonNull.length > 0) out.type = nonNull[0];
      continue;
    }
    out[key] = ZEN_SCHEMA_MAP_KEYS.has(key)
      ? sanitizeZenSchemaMap(child)
      : sanitizeZenToolParameters(child);
  }
  return out;
}

function ensureZenRootObjectSchema(schema: unknown): Record<string, unknown> {
  const obj =
    schema && typeof schema === "object" && !Array.isArray(schema)
      ? (schema as Record<string, unknown>)
      : {};
  const compositionKeys = ["oneOf", "anyOf", "allOf"] as const;
  const hasComposition = compositionKeys.some((key) => Array.isArray(obj[key]));
  const rootType = obj.type;
  const rootObjectType =
    rootType === "object" ||
    (Array.isArray(rootType) && rootType.includes("object"));
  if (!hasComposition) {
    const base = sanitizeZenToolParameters(obj) as Record<string, unknown>;
    return rootObjectType && base.type === "object"
      ? base
      : { ...base, type: "object" };
  }

  const props: Record<string, unknown> = {};
  const required = new Set<string>();
  if (obj.properties && typeof obj.properties === "object") {
    Object.assign(
      props,
      sanitizeZenSchemaMap(obj.properties) as Record<string, unknown>,
    );
  }
  if (Array.isArray(obj.required)) {
    for (const entry of obj.required)
      if (typeof entry === "string") required.add(entry);
  }
  for (const key of compositionKeys) {
    const variants = obj[key];
    if (!Array.isArray(variants)) continue;
    const mergeRequired = key === "allOf";
    for (const variant of variants) {
      if (!variant || typeof variant !== "object" || Array.isArray(variant))
        continue;
      const rec = variant as Record<string, unknown>;
      if (rec.properties && typeof rec.properties === "object") {
        Object.assign(
          props,
          sanitizeZenSchemaMap(rec.properties) as Record<string, unknown>,
        );
      }
      if (mergeRequired && Array.isArray(rec.required)) {
        for (const entry of rec.required)
          if (typeof entry === "string") required.add(entry);
      }
    }
  }

  const merged = sanitizeZenToolParameters(obj) as Record<string, unknown>;
  delete merged.oneOf;
  delete merged.anyOf;
  delete merged.allOf;
  merged.type = "object";
  if (Object.keys(props).length > 0) merged.properties = props;
  if (required.size > 0) merged.required = [...required];
  return merged;
}

function shouldSanitizeZenToolParameters(provider: OcxProviderConfig): boolean {
  const base = provider.baseUrl;
  let end = base.length;
  while (end > 0 && base[end - 1] === "/") end--; // linear trailing-slash strip (CodeQL redos)
  const baseUrl = base.slice(0, end);
  return (
    baseUrl === "https://opencode.ai/zen/v1" ||
    baseUrl === "https://opencode.ai/zen/go/v1"
  );
}

const XAI_SCHEMA_BASE_URLS = new Set(["api.x.ai", "cli-chat-proxy.grok.com"]);

function isXaiSchemaTarget(provider: OcxProviderConfig): boolean {
  try {
    return XAI_SCHEMA_BASE_URLS.has(new URL(provider.baseUrl).hostname);
  } catch {
    return false;
  }
}

function isKimiSchemaTarget(provider: OcxProviderConfig): boolean {
  try {
    return new URL(provider.baseUrl).hostname === "api.kimi.com";
  } catch {
    return false;
  }
}

/**
 * Kimi requires function.parameters.type to be exactly "object" at the root.
 * Codex tools with oneOf/anyOf schemas omit the root type, causing 400 errors.
 * Add type: "object" at the root while preserving oneOf, $defs, and other schema keys.
 */
function ensureKimiRootObjectType(
  parameters: unknown,
): Record<string, unknown> {
  if (
    !parameters ||
    typeof parameters !== "object" ||
    Array.isArray(parameters)
  ) {
    return { type: "object", properties: {} };
  }
  const obj = parameters as Record<string, unknown>;
  if (obj.type === "object") return obj;
  return { ...obj, type: "object" };
}

function expandXaiRootObjectSchemas(
  schema: unknown,
): Record<string, unknown>[] | undefined {
  if (!schema || typeof schema !== "object" || Array.isArray(schema))
    return undefined;
  const obj = schema as Record<string, unknown>;
  const compositionKey = ["oneOf", "anyOf"].find((key) =>
    Array.isArray(obj[key]),
  );
  if (!compositionKey) {
    if (obj.type !== undefined && obj.type !== "object") return undefined;
    return [{ ...obj, type: "object" }];
  }

  const siblings = Object.fromEntries(
    Object.entries(obj).filter(([key]) => key !== compositionKey),
  );
  const branches = obj[compositionKey];
  if (!Array.isArray(branches)) return undefined;
  const expanded: Record<string, unknown>[] = [];
  for (const branch of branches) {
    const variants = expandXaiRootObjectSchemas(branch);
    if (!variants) return undefined;
    for (const variant of variants) expanded.push({ ...siblings, ...variant });
  }
  return expanded.length > 0 ? expanded : undefined;
}

function normalizeXaiToolParameters(
  parameters: unknown,
): Record<string, unknown> | undefined {
  const variants = expandXaiRootObjectSchemas(parameters);
  if (!variants) return undefined;
  if (variants.length === 1) return variants[0];
  const root =
    parameters && typeof parameters === "object" && !Array.isArray(parameters)
      ? (parameters as Record<string, unknown>)
      : {};
  const metadata = Object.fromEntries(
    Object.entries(root).filter(
      ([key]) => key !== "oneOf" && key !== "anyOf" && key !== "type",
    ),
  );
  return { ...metadata, oneOf: variants };
}

// Codex multi-agent v2 marks collaboration message parameters with `encrypted: true`.
// That marker is private to the native ChatGPT Responses backend. Routed OpenAI-chat
// providers may honor it with provider-scoped ciphertext that a different routed child
// cannot decrypt. Strip only the schema keyword; preserve fields literally named
// `encrypted` inside JSON Schema name bags and literal values.
const CHAT_SCHEMA_NAME_BAG_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependentRequired",
  "dependencies",
]);
const CHAT_SCHEMA_LITERAL_VALUE_KEYS = new Set([
  "const",
  "default",
  "enum",
  "examples",
]);

function stripPrivateEncryptedSchemaMarker(
  node: unknown,
  inNameBag = false,
): unknown {
  if (Array.isArray(node))
    return node.map((item) => stripPrivateEncryptedSchemaMarker(item));
  if (!node || typeof node !== "object") return node;

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (inNameBag) {
      out[key] = stripPrivateEncryptedSchemaMarker(value);
    } else if (key !== "encrypted") {
      out[key] = CHAT_SCHEMA_LITERAL_VALUE_KEYS.has(key)
        ? value
        : stripPrivateEncryptedSchemaMarker(
            value,
            CHAT_SCHEMA_NAME_BAG_KEYS.has(key),
          );
    }
  }
  return out;
}

function toolsToChatFormat(
  parsed: OcxParsedRequest,
  provider: OcxProviderConfig,
): unknown[] | undefined {
  if (!parsed.context.tools || parsed.context.tools.length === 0)
    return undefined;
  const allowed = isAllowedToolChoice(parsed.options.toolChoice)
    ? new Set(parsed.options.toolChoice.allowedTools)
    : undefined;
  const tools = allowed
    ? parsed.context.tools.filter((t) => toolAllowedByChoice(t, allowed))
    : parsed.context.tools;
  if (tools.length === 0) return undefined;
  const xaiTarget = isXaiSchemaTarget(provider);
  const kimiTarget = isKimiSchemaTarget(provider);
  const compat = resolveProviderCompat(provider.compat);
  const formatted = tools.flatMap((t) => {
    const plaintextParameters = stripPrivateEncryptedSchemaMarker(t.parameters);
    const parameters = xaiTarget
      ? normalizeXaiToolParameters(plaintextParameters)
      : kimiTarget
        ? ensureKimiRootObjectType(plaintextParameters)
        : plaintextParameters;
    if (parameters === undefined) return [];
    const strict =
      t.strict !== undefined
        ? t.strict
        : compat.supportsStrictMode
          ? true
          : undefined;
    return [
      {
        type: "function",
        function: {
          name: namespacedToolName(t.namespace, t.name),
          description: t.description,
          parameters,
          ...(strict !== undefined ? { strict } : {}),
        },
      },
    ];
  });
  return formatted.length > 0 ? formatted : undefined;
}

export function toolsToChatFormatForProvider(
  parsed: OcxParsedRequest,
  provider: OcxProviderConfig,
): unknown[] | undefined {
  const base = toolsToChatFormat(parsed, provider);
  if (!base || !shouldSanitizeZenToolParameters(provider)) return base;
  return base.map((tool) => {
    if (!tool || typeof tool !== "object") return tool;
    const functionDef = (tool as { function?: Record<string, unknown> })
      .function;
    if (!functionDef || typeof functionDef !== "object") return tool;
    return {
      ...tool,
      function: {
        ...functionDef,
        parameters: ensureZenRootObjectSchema(functionDef.parameters ?? {}),
      },
    };
  });
}

export function toolChoiceToChatFormat(
  tc: OcxParsedRequest["options"]["toolChoice"],
  tools: OcxParsedRequest["context"]["tools"],
): unknown {
  if (!tc) return undefined;
  if (isAllowedToolChoice(tc))
    return tc.mode === "required" ? "required" : "auto";
  if (tc === "auto" || tc === "none" || tc === "required") return tc;
  if ("name" in tc)
    return {
      type: "function",
      function: { name: resolveToolChoiceWireName(tools, tc.name) },
    };
  return undefined;
}
