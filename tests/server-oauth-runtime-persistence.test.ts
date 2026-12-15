import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACCOUNT_RUNTIME_HEALTH_FILENAME,
  uninstallRuntimeHealthPersistence,
} from "../src/accounts/runtime-health";
import { saveConfig } from "../src/config";
import {
  clearOAuthAccountPoolState,
  getOAuthAccountHealthSnapshot,
} from "../src/oauth/pool-registry";
import { resetUsageLogMetricsObserverForTests } from "../src/observability/usage-log-metrics";
import { drainAndShutdown, startServer } from "../src/server";
import { setServerRef } from "../src/server/lifecycle";
import { getActiveMemoryWatchdog } from "../src/server/memory-watchdog";
import {
  installIsolatedCodexHome,
  type IsolatedCodexHome,
} from "./helpers/isolated-codex-home";

let home = "";
let codexHome: IsolatedCodexHome;
let server: ReturnType<typeof startServer> | undefined;
const envKeys = [
  "OPENCODEX_HOME",
  "OCX_SENTRY_DSN",
  "SENTRY_DSN",
  "OPENCODEX_ADMIN_AUTH_TOKEN",
] as const;
let previousEnv: Partial<Record<(typeof envKeys)[number], string>>;

beforeEach(() => {
  previousEnv = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]]),
  );
  uninstallRuntimeHealthPersistence();
  clearOAuthAccountPoolState("anthropic");
  home = mkdtempSync(join(tmpdir(), "ocx-server-oauth-runtime-"));
  codexHome = installIsolatedCodexHome("ocx-server-oauth-runtime-codex-");
  process.env.OPENCODEX_HOME = home;
  delete process.env.OCX_SENTRY_DSN;
  delete process.env.SENTRY_DSN;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "fixture-admin-token";
  saveConfig({
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "test",
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "https://example.test/v1",
        disabled: true,
        liveModels: false,
        models: [],
      },
    },
    codexAccountPools: false,
  });
});

afterEach(async () => {
  try {
    if (server) await drainAndShutdown(server, 0);
  } finally {
    server = undefined;
    setServerRef(undefined);
    getActiveMemoryWatchdog()?.stop();
    resetUsageLogMetricsObserverForTests();
    uninstallRuntimeHealthPersistence();
    clearOAuthAccountPoolState("anthropic");
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
    codexHome.restore();
    rmSync(home, { recursive: true, force: true });
  }
});

test("startup hydrates active OAuth cooldowns from the OCX home snapshot", () => {
  const until = Date.now() + 120_000;
  writeFileSync(
    join(home, ACCOUNT_RUNTIME_HEALTH_FILENAME),
    JSON.stringify({
      version: 1,
      records: {
        "anthropic\0account-a\0cooldown": {
          provider: "anthropic",
          accountId: "account-a",
          kind: "cooldown",
          until,
          cooldownSource: "retry-after",
          updatedAt: Date.now(),
        },
      },
    }),
  );

  server = startServer(0);

  expect(getOAuthAccountHealthSnapshot("anthropic", "account-a")).toEqual({
    cooldownUntil: until,
    cooldownSource: "retry-after",
  });
});
