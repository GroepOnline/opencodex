/**
 * A hard-pinned `ocx start --port N` (what every service unit bakes) waits up to 30s
 * for `N` to free, then exits 1; `Restart=always` retries 5s later. When the holder
 * is a *live opencodex gateway this host does not own* — a tunnel to a real gateway, a
 * forwarded endpoint — that wait can never succeed: the port is permanently published.
 * The result is the 2026-11-30 weg54 cadence, one full loop every ~35s.
 *
 * The wait stays right for its real case (an own proxy still draining during an update
 * restart). For a foreign gateway the only useful action is to report who owns the port
 * and stop, so the unit trips its start limit on the first attempt instead of spinning.
 */
import { describe, expect, test } from "bun:test";
import {
  portConflictGuidance,
  shouldWaitForPinnedPort,
} from "../src/server/ports";

describe("shouldWaitForPinnedPort", () => {
  test("waits when nothing answers: the holder may be our own draining proxy", () => {
    expect(
      shouldWaitForPinnedPort({ upstreamAnswers: false, ownPidAlive: false }),
    ).toBe(true);
    expect(
      shouldWaitForPinnedPort({ upstreamAnswers: false, ownPidAlive: true }),
    ).toBe(true);
  });

  test("waits when the PID file proves the listener is ours", () => {
    expect(
      shouldWaitForPinnedPort({ upstreamAnswers: true, ownPidAlive: true }),
    ).toBe(true);
  });

  test("does not wait for a live gateway this host does not own", () => {
    expect(
      shouldWaitForPinnedPort({ upstreamAnswers: true, ownPidAlive: false }),
    ).toBe(false);
  });
});

describe("portConflictGuidance", () => {
  test("names the forwarding owner instead of a generic busy port", () => {
    const guidance = portConflictGuidance({
      port: 10100,
      hostname: "127.0.0.1",
      upstreamAnswers: true,
      ownPidAlive: false,
      detail: "http://127.0.0.1:10100/healthz ok v1.5.8",
    });
    expect(guidance).toContain("http://127.0.0.1:10100/healthz ok v1.5.8");
    expect(guidance).toContain("gatewayMode");
    expect(guidance).toContain("external");
  });

  test("falls back to the busy-port wording when nothing answered", () => {
    const guidance = portConflictGuidance({
      port: 10100,
      hostname: "127.0.0.1",
      upstreamAnswers: false,
      ownPidAlive: false,
    });
    expect(guidance).toContain("still busy");
    expect(guidance).not.toContain("gatewayMode");
  });
});
