/**
 * The generated systemd unit is the thing that restart-looped for days on weg54
 * (2026-11-30). Two properties keep that failure bounded and observable:
 *
 *  1. Start limiting. `Restart=always` with no `StartLimitBurst` retries forever,
 *     so an unbindable unit spins every ~RestartSec with no ceiling and no event
 *     for any supervisor to alert on.
 *  2. No login shell. ExecStart shells out to `/bin/sh -lc`, which sources the
 *     user's profile. A single bashism there (`[[ -f … ]]`, `source …`) makes dash
 *     print `[[: not found` on every start — noise in a log file nobody reads,
 *     and a startup that depends on a file the service does not own.
 */
import { describe, expect, test, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildUnit } from "../src/service";

const TEST_DIR = mkdtempSync(join(tmpdir(), "ocx-unit-"));
const saved = {
  opencodexHome: process.env.OPENCODEX_HOME,
  bakePort: process.env.OCX_BAKE_PORT,
};

beforeEach(() => {
  process.env.OPENCODEX_HOME = TEST_DIR;
  delete process.env.OCX_BAKE_PORT;
});

afterAll(() => {
  if (saved.opencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = saved.opencodexHome;
  if (saved.bakePort === undefined) delete process.env.OCX_BAKE_PORT;
  else process.env.OCX_BAKE_PORT = saved.bakePort;
  rmSync(TEST_DIR, { recursive: true, force: true });
});

function section(unit: string, name: string): string {
  const start = unit.indexOf(`[${name}]`);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = unit.slice(start + name.length + 2);
  const end = rest.indexOf("\n[");
  return end === -1 ? rest : rest.slice(0, end);
}

describe("generated systemd unit", () => {
  test("bounds restart attempts so an unbindable unit cannot spin forever", () => {
    const unit = buildUnit();
    const unitSection = section(unit, "Unit");
    // Both knobs must be POSITIVE: systemd reads 0 as "start limiting disabled",
    // which is exactly the unbounded spin this test exists to prevent.
    const interval = unitSection.match(/^StartLimitIntervalSec=(\d+)$/m)?.[1];
    const burst = unitSection.match(/^StartLimitBurst=(\d+)$/m)?.[1];
    expect(interval).toBeDefined();
    expect(burst).toBeDefined();
    expect(Number(interval)).toBeGreaterThan(0);
    expect(Number(burst)).toBeGreaterThan(0);
    // ...and reachable: a burst that cannot happen inside the interval, or a
    // RestartSec longer than the whole window, would leave the limit disabled in
    // everything but name.
    const restartSec = Number(
      section(unit, "Service").match(/^RestartSec=(\d+)$/m)?.[1],
    );
    expect(restartSec).toBeGreaterThan(0);
    expect(Number(burst) * restartSec).toBeLessThanOrEqual(Number(interval));
  });

  test("keeps a restart interval that still absorbs a slow drain", () => {
    const unit = buildUnit();
    expect(section(unit, "Service")).toMatch(/^Restart=always$/m);
    expect(section(unit, "Service")).toMatch(/^RestartSec=[1-9]\d*$/m);
  });

  test("does not depend on the user's login profile", () => {
    const execStart = section(buildUnit(), "Service")
      .split("\n")
      .find((line) => line.startsWith("ExecStart="));
    expect(execStart).toBeDefined();
    // `-lc` sources ~/.profile; `-c` runs only the command this unit owns.
    expect(execStart).not.toMatch(/\s-lc\s/);
    expect(execStart).toMatch(/\s-c\s/);
  });
});
