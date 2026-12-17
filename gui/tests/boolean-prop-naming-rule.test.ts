import { describe, expect, test } from "bun:test";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import localBooleanPropPlugin from "../.eslint/local-boolean-prop-plugin.mjs";

function lintTsx(code: string, filename = "src/components/NewWidget.tsx") {
  const linter = new Linter({ configType: "flat" });
  return linter.verify(
    code,
    [
      {
        files: ["**/*.{ts,tsx}"],
        languageOptions: {
          parser: tseslint.parser,
          parserOptions: {
            ecmaFeatures: { jsx: true },
          },
        },
        plugins: {
          "local-boolean-prop": localBooleanPropPlugin,
        },
        rules: {
          "local-boolean-prop/boolean-prop-naming": "error",
        },
      },
    ],
    { filename },
  );
}

describe("local-boolean-prop/boolean-prop-naming", () => {
  test("accepts prefixed boolean props and standard DOM boolean props", () => {
    const messages = lintTsx(`
      interface WidgetProps {
        isLoading: boolean;
        hasError?: boolean;
        shouldRefresh?: boolean | undefined;
        canEdit: boolean | null;
        showDetails?: boolean;
        autoFocus?: boolean;
        disabled?: boolean;
        open?: boolean;
        title: string;
      }
      export function Widget(_props: WidgetProps) {
        return null;
      }
    `);
    expect(messages).toEqual([]);
  });

  test("rejects unprefixed boolean props on *Props interfaces, type aliases, and inline React components", () => {
    const messages = lintTsx(`
      interface CardProps {
        busy: boolean;
        loading?: boolean | undefined;
      }
      type BadgeProps = {
        active: boolean;
      };
      export function InlinePanel({
        refreshing,
      }: {
        refreshing: boolean;
        label: string;
      }) {
        return <div>{refreshing ? "yes" : "no"}</div>;
      }
      export type { CardProps, BadgeProps };
    `);
    expect(messages.map((m) => m.ruleId)).toEqual([
      "local-boolean-prop/boolean-prop-naming",
      "local-boolean-prop/boolean-prop-naming",
      "local-boolean-prop/boolean-prop-naming",
      "local-boolean-prop/boolean-prop-naming",
    ]);
    expect(messages.map((m) => m.message)).toEqual([
      expect.stringContaining("'busy'"),
      expect.stringContaining("'loading'"),
      expect.stringContaining("'active'"),
      expect.stringContaining("'refreshing'"),
    ]);
  });

  test("still enforces new unprefixed boolean props inside files with legacy allowlist entries", () => {
    const messages = lintTsx(
      `
      export function ProxyStatus({
        online,
        newlyAddedFlag,
      }: {
        online: boolean;
        newlyAddedFlag: boolean;
      }) {
        return <span>{online && newlyAddedFlag ? "ok" : "off"}</span>;
      }
      `,
      "src/app/header/ProxyStatus.tsx",
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]?.message).toContain("'newlyAddedFlag'");
  });

  test("rejects HASH/ISOLATED, true|false literal unions, and defaulted inline params", () => {
    const messages = lintTsx(`
      interface EdgeProps {
        IS_ACTIVE?: boolean;
        HAS_DATA?: boolean;
        HASH?: boolean;
        ISOLATED?: boolean;
        toggled?: true | false;
        enabledOnly?: (true | undefined);
      }
      export function DefaultedCard({
        busy = false,
      }: {
        busy?: boolean;
        isReady?: true | false;
      } = {}) {
        return <span>{busy ? "busy" : "idle"}</span>;
      }
      export type { EdgeProps };
    `);
    expect(messages.map((m) => m.message)).toEqual([
      expect.stringContaining("'HASH'"),
      expect.stringContaining("'ISOLATED'"),
      expect.stringContaining("'toggled'"),
      expect.stringContaining("'enabledOnly'"),
      expect.stringContaining("'busy'"),
    ]);
  });
});
