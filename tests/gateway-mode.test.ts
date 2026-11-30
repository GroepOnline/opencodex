import { describe, expect, test } from "bun:test";
import {
  GATEWAY_MODE_ENV,
  externalGatewayDownNotice,
  externalGatewayReadyNotice,
  gatewayHealthUrl,
  gatewayModeSummary,
  parseGatewayMode,
  probeExternalGateway,
  resolveGatewayMode,
  superviseExternalGateway,
  type ExternalGatewayProbe,
} from "../src/server/gateway-mode";

const okProbe: ExternalGatewayProbe = {
  ok: true,
  version: "1.5.8",
  detail: "http://127.0.0.1:10100/healthz ok v1.5.8",
};
const downProbe: ExternalGatewayProbe = {
  ok: false,
  detail: "http://127.0.0.1:10100/healthz unreachable (ECONNREFUSED)",
};

describe("parseGatewayMode", () => {
  test("accepts local and external case-insensitively", () => {
    expect(parseGatewayMode("local")).toBe("local");
    expect(parseGatewayMode(" EXTERNAL ")).toBe("external");
  });

  test("rejects everything else", () => {
    for (const value of ["", "proxy", "remote", "1", undefined, null, 42]) {
      expect(parseGatewayMode(value)).toBeUndefined();
    }
  });
});

describe("resolveGatewayMode", () => {
  test("defaults to local when nothing is configured", () => {
    expect(resolveGatewayMode({}, {})).toEqual({
      mode: "local",
      source: "default",
    });
  });

  test("config sets the role", () => {
    expect(resolveGatewayMode({ gatewayMode: "external" }, {})).toEqual({
      mode: "external",
      source: "config",
    });
  });

  test("env overrides config so one service unit can pin a host role", () => {
    expect(
      resolveGatewayMode(
        { gatewayMode: "local" },
        { [GATEWAY_MODE_ENV]: "external" },
      ),
    ).toEqual({
      mode: "external",
      source: "env",
    });
  });

  test("an unusable env value is reported and falls back to config", () => {
    const resolution = resolveGatewayMode(
      { gatewayMode: "external" },
      { [GATEWAY_MODE_ENV]: "proxy" },
    );
    expect(resolution.mode).toBe("external");
    expect(resolution.source).toBe("config");
    expect(resolution.invalidEnvValue).toBe("proxy");
  });
});

describe("gatewayHealthUrl", () => {
  test("maps wildcard binds to loopback", () => {
    expect(gatewayHealthUrl(10100)).toBe("http://127.0.0.1:10100/healthz");
    expect(gatewayHealthUrl(10100, "0.0.0.0")).toBe(
      "http://127.0.0.1:10100/healthz",
    );
    expect(gatewayHealthUrl(10100, "::")).toBe(
      "http://127.0.0.1:10100/healthz",
    );
    expect(gatewayHealthUrl(10100, "bc-scan-2")).toBe(
      "http://bc-scan-2:10100/healthz",
    );
  });
});

function jsonFetch(body: unknown, status = 200): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

describe("probeExternalGateway", () => {
  test("recognises an opencodex gateway and reports its version", async () => {
    const probe = await probeExternalGateway({
      port: 10100,
      fetchImpl: jsonFetch({
        status: "ok",
        service: "opencodex",
        version: "1.5.8",
      }),
    });
    expect(probe.ok).toBe(true);
    expect(probe.version).toBe("1.5.8");
  });

  test("a healthy but foreign service is not our gateway", async () => {
    const probe = await probeExternalGateway({
      port: 10100,
      fetchImpl: jsonFetch({ status: "ok" }),
    });
    expect(probe.ok).toBe(false);
    expect(probe.detail).toContain("not an opencodex gateway");
  });

  test("non-2xx answers are not our gateway", async () => {
    const probe = await probeExternalGateway({
      port: 10100,
      fetchImpl: jsonFetch({ status: "ok" }, 502),
    });
    expect(probe.ok).toBe(false);
    expect(probe.detail).toContain("HTTP 502");
  });

  test("a refused connection is reported, never thrown", async () => {
    const probe = await probeExternalGateway({
      port: 10100,
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    expect(probe.ok).toBe(false);
    expect(probe.detail).toContain("ECONNREFUSED");
  });
});

describe("notices", () => {
  test("ready notice says it is not binding", () => {
    expect(externalGatewayReadyNotice(okProbe)).toContain(
      "Not binding a local listener",
    );
  });

  test("down notice names the target and both repairs", () => {
    const notice = externalGatewayDownNotice(10100, undefined, downProbe);
    expect(notice).toContain("http://127.0.0.1:10100/healthz");
    expect(notice).toContain('gatewayMode to "local"');
  });

  test("summary marks the default source", () => {
    expect(gatewayModeSummary({ mode: "local", source: "default" })).toBe(
      "local (default)",
    );
    expect(gatewayModeSummary({ mode: "external", source: "env" })).toBe(
      "external (from env)",
    );
  });
});

describe("superviseExternalGateway", () => {
  test("logs transitions only, not every check", async () => {
    const results = [downProbe, downProbe, okProbe, okProbe, okProbe];
    let index = 0;
    const lines: string[] = [];
    await superviseExternalGateway({
      port: 10100,
      maxChecks: results.length,
      probe: async () => results[index++] ?? okProbe,
      log: (line) => lines.push(line),
      sleep: async () => {},
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("no opencodex gateway answers");
    expect(lines[1]).toContain("Not binding a local listener");
  });

  test("stops when the signal aborts", async () => {
    const abort = new AbortController();
    let checks = 0;
    await superviseExternalGateway({
      port: 10100,
      probe: async () => {
        checks += 1;
        abort.abort();
        return okProbe;
      },
      log: () => {},
      sleep: async () => {},
      signal: abort.signal,
    });
    expect(checks).toBe(1);
  });
});
