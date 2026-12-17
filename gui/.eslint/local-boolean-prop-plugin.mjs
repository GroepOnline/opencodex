/**
 * Lightweight local ESLint plugin enforcing boolean React prop naming
 * (parity with Datadog `typescript-best-practices/boolean-prop-naming` and
 * standard React boolean prop prefix conventions).
 *
 * Pre-existing legacy component prop names are scoped per-file in
 * `boolean-prop-legacy-allowlist.mjs` so existing public component APIs are
 * preserved while all new files and all new boolean props in existing files
 * are strictly enforced.
 */
import { LEGACY_BOOLEAN_PROP_ALLOWLIST } from "./boolean-prop-legacy-allowlist.mjs";

export const BOOLEAN_PROP_PREFIX_RE =
  /^[_$]*(?:(?:is|has|should|can|did|will|show|hide|allow|enable|disable|auto)(?:[A-Z0-9_]|$)|(?:IS|HAS)(?:_|$))/;

const STANDARD_DOM_BOOLEAN_PROPS = new Set([
  "allowFullScreen",
  "autoFocus",
  "autoPlay",
  "checked",
  "controls",
  "defaultChecked",
  "defaultOpen",
  "disabled",
  "hidden",
  "inert",
  "loop",
  "multiple",
  "muted",
  "noValidate",
  "open",
  "playsInline",
  "readOnly",
  "required",
  "selected",
]);

function normalizeGuiRelPath(filename) {
  if (!filename || filename === "<input>") return "";
  const normalized = filename.replace(/\\/g, "/");
  const guiMarker = "/gui/";
  const idx = normalized.lastIndexOf(guiMarker);
  if (idx !== -1) return normalized.slice(idx + guiMarker.length);
  return normalized.replace(/^\.\//, "");
}

function isNullOrUndefinedType(node) {
  if (!node) return false;
  if (node.type === "TSUndefinedKeyword" || node.type === "TSNullKeyword") {
    return true;
  }
  return false;
}

function isBooleanAtom(node) {
  if (!node) return false;
  if (node.type === "TSParenthesizedType") {
    return isBooleanAtom(node.typeAnnotation);
  }
  if (node.type === "TSBooleanKeyword") return true;
  if (
    node.type === "TSLiteralType" &&
    node.literal?.type === "Literal" &&
    typeof node.literal.value === "boolean"
  ) {
    return true;
  }
  return false;
}

function isBooleanTypeNode(typeNode) {
  if (!typeNode) return false;
  if (typeNode.type === "TSParenthesizedType") {
    return isBooleanTypeNode(typeNode.typeAnnotation);
  }
  if (isBooleanAtom(typeNode)) return true;
  if (typeNode.type === "TSUnionType" && Array.isArray(typeNode.types)) {
    const nonNullish = typeNode.types.filter((t) => !isNullOrUndefinedType(t));
    return nonNullish.length > 0 && nonNullish.every((t) => isBooleanAtom(t));
  }
  return false;
}

function getPropName(member) {
  if (!member || member.type !== "TSPropertySignature" || member.computed) {
    return null;
  }
  if (member.key?.type === "Identifier") return member.key.name;
  return null;
}

function collectTypeLiterals(typeNode, out = []) {
  if (!typeNode) return out;
  if (typeNode.type === "TSTypeLiteral") {
    out.push(typeNode);
  } else if (
    typeNode.type === "TSIntersectionType" &&
    Array.isArray(typeNode.types)
  ) {
    for (const part of typeNode.types) {
      collectTypeLiterals(part, out);
    }
  }
  return out;
}

function resolveComponentFunctionName(node) {
  if (node.type === "FunctionDeclaration" && node.id?.type === "Identifier") {
    return node.id.name;
  }
  const parent = node.parent;
  if (
    parent &&
    parent.type === "VariableDeclarator" &&
    parent.id?.type === "Identifier"
  ) {
    return parent.id.name;
  }
  return "";
}

const booleanPropNamingRule = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Enforce consistent prefix naming for boolean React component props (is/has/should/can/did/will/show/hide/allow/enable/disable/auto).",
    },
    schema: [],
    messages: {
      invalidBooleanProp:
        "Boolean prop '{{name}}' must use a clear boolean prefix (e.g. is/has/should/can/did/will/show/hide/allow/enable/disable/auto, matching Datadog boolean-prop-naming).",
    },
  },
  create(context) {
    const relPath = normalizeGuiRelPath(context.filename ?? "");
    const legacyAllowed = new Set(LEGACY_BOOLEAN_PROP_ALLOWLIST[relPath] ?? []);

    function checkMembers(members) {
      if (!Array.isArray(members)) return;
      for (const member of members) {
        const name = getPropName(member);
        if (!name) continue;
        const typeNode = member.typeAnnotation?.typeAnnotation;
        if (!isBooleanTypeNode(typeNode)) continue;
        if (BOOLEAN_PROP_PREFIX_RE.test(name)) continue;
        if (STANDARD_DOM_BOOLEAN_PROPS.has(name)) continue;
        if (legacyAllowed.has(name)) continue;
        context.report({
          node: member.key,
          messageId: "invalidBooleanProp",
          data: { name },
        });
      }
    }

    function checkInlineComponentParams(node) {
      const fnName = resolveComponentFunctionName(node);
      if (!/^[A-Z]/.test(fnName)) return;
      const rawParam = node.params?.[0];
      const targetParam =
        rawParam?.type === "AssignmentPattern" ? rawParam.left : rawParam;
      const paramType = targetParam?.typeAnnotation?.typeAnnotation;
      if (!paramType) return;
      for (const literal of collectTypeLiterals(paramType)) {
        checkMembers(literal.members);
      }
    }

    return {
      TSInterfaceDeclaration(node) {
        if (node.id?.type === "Identifier" && /Props$/.test(node.id.name)) {
          checkMembers(node.body?.body);
        }
      },
      TSTypeAliasDeclaration(node) {
        if (node.id?.type === "Identifier" && /Props$/.test(node.id.name)) {
          for (const literal of collectTypeLiterals(node.typeAnnotation)) {
            checkMembers(literal.members);
          }
        }
      },
      FunctionDeclaration: checkInlineComponentParams,
      ArrowFunctionExpression: checkInlineComponentParams,
      FunctionExpression: checkInlineComponentParams,
    };
  },
};

export default {
  rules: {
    "boolean-prop-naming": booleanPropNamingRule,
  },
};
