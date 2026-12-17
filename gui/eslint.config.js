import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import tseslint from "typescript-eslint";
import { defineConfig, globalIgnores } from "eslint/config";
import { I18N_DATA_FILES, I18N_UI_FILES } from "./.eslint/i18n-file-groups.ts";
import localI18nPlugin from "./.eslint/local-i18n-plugin.ts";
import localDesignTokenPlugin from "./.eslint/local-design-token-plugin.mjs";
import localBooleanPropPlugin from "./.eslint/local-boolean-prop-plugin.mjs";
import { LEGACY_ARRAY_TYPE_FILES } from "./.eslint/array-type-legacy-allowlist.mjs";

export default defineConfig([
  globalIgnores(["dist", "src/i18n/**", ".eslint/**"]),
  {
    files: ["**/*.{ts,tsx}"],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    plugins: {
      "local-boolean-prop": localBooleanPropPlugin,
    },
    languageOptions: {
      globals: globals.browser,
    },
    rules: {
      "@typescript-eslint/array-type": ["error", { default: "array" }],
      "no-unneeded-ternary": "error",
      "local-boolean-prop/boolean-prop-naming": "error",
    },
  },
  {
    files: ["**/*.{js,jsx,mjs}"],
    extends: [js.configs.recommended],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      "no-unneeded-ternary": "error",
    },
  },
  {
    files: I18N_UI_FILES,
    plugins: {
      "local-i18n": localI18nPlugin,
    },
    rules: {
      "local-i18n/no-hardcoded-ui-strings": "error",
    },
  },
  {
    files: I18N_DATA_FILES,
    plugins: {
      "local-i18n": localI18nPlugin,
    },
    rules: {
      "local-i18n/no-hardcoded-data-copy": "error",
    },
  },
  {
    files: ["**/*.{ts,tsx}"],
    plugins: {
      "local-design-token": localDesignTokenPlugin,
    },
    rules: {
      "local-design-token/no-depas-dialect": "error",
      "local-design-token/no-inline-visual-values": "warn",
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
