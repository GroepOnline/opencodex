import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import { defineConfig, globalIgnores } from "eslint/config";
import { LEGACY_ARRAY_TYPE_FILES } from "./.eslint/array-type-legacy-allowlist.mjs";

const unusedVarsRule = [
  "error",
  {
    argsIgnorePattern: "^_",
    varsIgnorePattern: "^_",
    caughtErrorsIgnorePattern: "^_",
    destructuredArrayIgnorePattern: "^_",
    ignoreRestSiblings: true,
  },
];

export default defineConfig([
  globalIgnores([
    "dist/**",
    "gui/**",
    "docs-site/**",
    "devlog/**",
    "node_modules/**",
    ".tmp/**",
    "coverage/**",
  ]),
  {
    files: [
      "src/**/*.{ts,tsx,mts,cts,js,mjs}",
      "bin/**/*.{ts,tsx,mts,cts,js,mjs}",
    ],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.es2025,
        Bun: "readonly",
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": unusedVarsRule,
      "@typescript-eslint/array-type": ["error", { default: "array" }],
      "no-unneeded-ternary": "error",
      // Proxy/CLI sanitization regexes intentionally match ASCII control ranges (\x00-\x1f).
      "no-control-regex": "off",
      // ESLint 10 newly-recommended rules: warn for now to avoid behavior-changing churn in existing code.
      "preserve-caught-error": "warn",
      "no-useless-assignment": "warn",
    },
  },
  {
    files: ["scripts/**/*.{ts,tsx,mts,cts,js,mjs}"],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.es2025,
        Bun: "readonly",
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": unusedVarsRule,
      "@typescript-eslint/array-type": ["error", { default: "array" }],
      "no-unneeded-ternary": "error",
      "no-control-regex": "off",
      "preserve-caught-error": "warn",
      "no-useless-assignment": "warn",
    },
  },
  {
    files: ["tests/**/*.{ts,tsx,mts,cts,js,mjs}"],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.es2025,
        Bun: "readonly",
      },
    },
    rules: {
      // Scoped test rule tier: keep correctness/defect rules as errors while allowing
      // idiomatic test mocks, dynamic fixtures, and legacy unused helpers as warnings/off.
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unsafe-function-type": "off",
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/no-unused-vars": "warn",
      "@typescript-eslint/array-type": ["error", { default: "array" }],
      "no-unneeded-ternary": "error",
      "no-control-regex": "off",
      "no-empty": "off",
      "no-useless-escape": "warn",
      "preserve-caught-error": "warn",
      "no-useless-assignment": "warn",
      "require-yield": "off",
    },
  },
  {
    // Pre-existing legacy files with Array<T> / ReadonlyArray<T> annotations;
    // keep as warn until touched while enforcing error on all new and clean files.
    files: LEGACY_ARRAY_TYPE_FILES,
    rules: {
      "@typescript-eslint/array-type": ["warn", { default: "array" }],
    },
  },
]);
