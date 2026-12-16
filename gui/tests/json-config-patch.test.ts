import { expect, test } from "bun:test";
import { buildConfigMergePatch } from "../src/hooks/json-config-patch";

test("buildConfigMergePatch emits only changes and null deletions", () => {
  const current = {
    defaultProvider: "primary",
    codexAutoStart: true,
    providers: {
      primary: {
        adapter: "openai-chat",
        baseUrl: "https://api.example.test/v1",
        defaultModel: "model-a",
        liveModels: true,
      },
      secondary: {
        adapter: "openai-chat",
        baseUrl: "https://secondary.example.test/v1",
      },
    },
  };
  const desired = {
    defaultProvider: "primary",
    codexAutoStart: true,
    providers: {
      primary: {
        adapter: "openai-chat",
        baseUrl: "https://api.example.test/v1",
        defaultModel: "model-a-v2",
      },
    },
  };
  expect(buildConfigMergePatch(current, desired)).toEqual({
    providers: {
      primary: {
        defaultModel: "model-a-v2",
        liveModels: null,
      },
      secondary: null,
    },
  });
});

test("buildConfigMergePatch omits unchanged nested objects", () => {
  const current = {
    providers: {
      primary: {
        adapter: "openai-chat",
        baseUrl: "https://api.example.test/v1",
        modelContextWindows: { "model-a": 128000 },
      },
    },
  };
  expect(buildConfigMergePatch(current, current)).toEqual({});
});

test("buildConfigMergePatch preserves intentional read-only edits for server rejection", () => {
  const current = {
    port: 10100,
    providers: {
      primary: {
        adapter: "openai-chat",
        baseUrl: "https://api.example.test/v1",
        codexAccountMode: "pool",
      },
    },
  };
  const desired = {
    port: 10101,
    providers: {
      primary: {
        adapter: "openai-chat",
        baseUrl: "https://api.example.test/v1",
        codexAccountMode: "direct",
      },
    },
  };
  expect(buildConfigMergePatch(current, desired)).toEqual({
    port: 10101,
    providers: {
      primary: { codexAccountMode: "direct" },
    },
  });
});

test("buildConfigMergePatch preserves read-only deletions for server rejection", () => {
  const current = {
    providerCooldowns: {
      primary: { until: 123, reason: "weekly cap", disabledProvider: true },
    },
    providers: {},
  };
  expect(buildConfigMergePatch(current, { providers: {} })).toEqual({
    providerCooldowns: null,
  });
});

test("buildConfigMergePatch rejects a non-object desired config", () => {
  expect(() => buildConfigMergePatch({ providers: {} }, [])).toThrow(
    "desired config must be an object",
  );
  expect(() => buildConfigMergePatch({ providers: {} }, null)).toThrow(
    "desired config must be an object",
  );
});
