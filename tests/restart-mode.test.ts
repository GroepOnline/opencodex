import { expect, test } from "bun:test";
import type { RuntimePortState } from "../src/config";
import type { LiveProxy } from "../src/server/proxy-liveness";
import { classifyRestartMode } from "../src/cli/restart-mode";

const record = (pid: number, proxyOnly = false): RuntimePortState => ({
  pid,
  port: 20000 + pid,
  ...(proxyOnly ? { proxyOnly: true } : {}),
});

const endpoint = (record: RuntimePortState): LiveProxy => ({
  pid: record.pid ?? null,
  port: record.port,
  source: "runtime",
});

test("runtime endpoint evidence preserves proxy-only mode despite pid-file mismatch", async () => {
  const runtime = record(111, true);
  const result = await classifyRestartMode({
    readRuntimeFn: () => runtime,
    readPidFn: () => 222,
    findLiveProxyFn: async () => ({ ...endpoint(runtime), pid: null }),
  });

  expect(result.stable).toBe(true);
  expect(result.proxyOnly).toBe(true);
  expect(result.previousPid).toBe(111);
});

test("runtime endpoint probing is bound to the classified runtime snapshot", async () => {
  const runtime = record(111, true);
  let unbound: unknown;
  let matching: unknown;
  let mismatched: unknown;
  await classifyRestartMode({
    readRuntimeFn: () => runtime,
    readPidFn: () => runtime.pid,
    findLiveProxyFn: async (liveIo) => {
      unbound = liveIo?.readRuntimeFn?.();
      matching = liveIo?.readRuntimeFn?.(runtime.pid);
      mismatched = liveIo?.readRuntimeFn?.(222);
      return endpoint(runtime);
    },
  });

  expect(unbound).toEqual(runtime);
  expect(matching).toEqual(runtime);
  expect(mismatched).toBeNull();
});

test("runtime replacement during probing reclassifies against the replacement record", async () => {
  const oldProxyOnly = record(111, true);
  const replacementIntegrated = record(222);
  const states = [oldProxyOnly, replacementIntegrated, replacementIntegrated];
  let reads = 0;
  let probes = 0;
  const result = await classifyRestartMode({
    readRuntimeFn: () => states[Math.min(reads++, states.length - 1)] ?? null,
    readPidFn: () => 222,
    findLiveProxyFn: async () => {
      probes += 1;
      return endpoint(oldProxyOnly);
    },
  });

  expect(result.stable).toBe(true);
  expect(result.runtime?.pid).toBe(222);
  expect(result.proxyOnly).toBe(false);
  expect(result.previousPid).toBe(222);
  expect(probes).toBe(1);
});

test("proxy-only replacement during probing is classified from the replacement endpoint", async () => {
  const oldRuntime = record(111, true);
  const replacement = record(222, true);
  const states = [oldRuntime, replacement, replacement];
  const lives = [endpoint(oldRuntime), endpoint(replacement)];
  let reads = 0;
  let probes = 0;
  const result = await classifyRestartMode({
    readRuntimeFn: () => states[Math.min(reads++, states.length - 1)] ?? null,
    readPidFn: () => null,
    findLiveProxyFn: async () =>
      lives[Math.min(probes++, lives.length - 1)] ?? null,
  });

  expect(result.stable).toBe(true);
  expect(result.runtime?.pid).toBe(222);
  expect(result.proxyOnly).toBe(true);
  expect(result.previousPid).toBe(222);
  expect(probes).toBe(2);
});

test("continuing runtime churn fails closed as unstable", async () => {
  const states = [record(111, true), record(222, true), record(333, true)];
  let reads = 0;
  const result = await classifyRestartMode({
    readRuntimeFn: () => states[Math.min(reads++, states.length - 1)] ?? null,
    readPidFn: () => null,
    findLiveProxyFn: async () => endpoint(record(111, true)),
  });

  expect(result.stable).toBe(false);
  expect(result.proxyOnly).toBe(false);
});
