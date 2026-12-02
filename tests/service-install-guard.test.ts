/**
 * `ocx service install` must refuse to bake a unit that can only restart-loop.
 *
 * The 2026-11-30 weg54 host had a tunnel owning `127.0.0.1:<port>` and an
 * enabled gateway unit wanting the same port: the unit could never bind, retried
 * every ~35s, and every client stayed green because the tunnel answered
 * `/healthz`. These cases pin the port-ownership decision, including the
 * difference between "our own proxy is running here" and "something answers
 * here that is not ours".
 */
import { describe, expect, test } from "bun:test";
import { gatewayInstallRefusal } from "../src/service";
import type { ExternalGatewayProbe } from "../src/server/gateway-mode";

const upstream: ExternalGatewayProbe = {
  ok: true,
  version: "1.5.8",
  detail: "http://127.0.0.1:10100/healthz ok v1.5.8",
};
const nobodyHome: ExternalGatewayProbe = {
  ok: false,
  detail: "http://127.0.0.1:10100/healthz unreachable (ECONNREFUSED)",
};

describe("gatewayInstallRefusal", () => {
  test("installs when nothing answers on the port", () => {
    expect(
      gatewayInstallRefusal({
        port: 10100,
        probe: nobodyHome,
        ownPidAlive: false,
        ownRuntimePort: null,
      }),
    ).toBeNull();
  });

  test("refuses a port published by something this host does not run", () => {
    const refusal = gatewayInstallRefusal({
      port: 10100,
      probe: upstream,
      ownPidAlive: false,
      ownRuntimePort: null,
    });
    expect(refusal).toContain("does not own");
    expect(refusal).toContain("OCX_SERVICE_INSTALL_FORCE=1");
    expect(refusal).toContain('gatewayMode to "external"');
  });

  test("allows a reinstall over our own live proxy on the same port", () => {
    expect(
      gatewayInstallRefusal({
        port: 10100,
        probe: upstream,
        ownPidAlive: true,
        ownRuntimePort: 10100,
      }),
    ).toBeNull();
  });

  test("refuses when our live PID serves a different port than the unit would pin", () => {
    // Our proxy fell back to 10999, so 10100 belongs to the tunnel. Installing
    // over it would bake a unit that can never bind 10100.
    const refusal = gatewayInstallRefusal({
      port: 10100,
      probe: upstream,
      ownPidAlive: true,
      ownRuntimePort: 10999,
    });
    expect(refusal).toContain("does not own");
  });

  test("refuses when a live PID recorded no runtime port", () => {
    expect(
      gatewayInstallRefusal({
        port: 10100,
        probe: upstream,
        ownPidAlive: true,
        ownRuntimePort: null,
      }),
    ).toContain("does not own");
  });
});
