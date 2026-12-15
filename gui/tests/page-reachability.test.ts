import { afterEach, describe, expect, it } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const sourceScript = join(
  import.meta.dir,
  "../scripts/check-page-reachability.mjs",
);
const realGuiNodeModules = join(import.meta.dir, "../node_modules");

type FixtureFile = [path: string, contents: string];

function writeFixture(files: FixtureFile[]): {
  guiRoot: string;
  output: string;
  exitCode: number;
} {
  const root = mkdtempSync(join(tmpdir(), "ocx-page-reachability-"));
  const guiRoot = join(root, "gui");
  mkdirSync(join(guiRoot, "scripts"), { recursive: true });
  copyFileSync(
    sourceScript,
    join(guiRoot, "scripts", "check-page-reachability.mjs"),
  );
  symlinkSync(realGuiNodeModules, join(guiRoot, "node_modules"));
  for (const [path, contents] of files) {
    const target = join(guiRoot, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  const result = Bun.spawnSync(
    [process.execPath, join(guiRoot, "scripts", "check-page-reachability.mjs")],
    { cwd: guiRoot, stdout: "pipe", stderr: "pipe" },
  );
  const output = `${result.stdout.toString()}\n${result.stderr.toString()}`;
  rmSync(root, { recursive: true, force: true });
  return { guiRoot, output, exitCode: result.exitCode };
}

const emptyEntries: FixtureFile[] = [
  ["src/App.tsx", ""],
  ["src/app/DashboardShell.tsx", ""],
  ["src/app/RouteOutlet.tsx", ""],
];

describe("check-page-reachability", () => {
  it("resolves a .js page import to a TypeScript source module", () => {
    const fixture = writeFixture([
      ["src/App.tsx", 'import "./pages/Reachable.js";\n'],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/Reachable.tsx",
        "export default function Reachable() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("parses JSX-bearing JavaScript modules without losing later re-exports", () => {
    const fixture = writeFixture([
      ["src/App.tsx", 'import "./loader.js";\n'],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/loader.js",
        'export const node = <div />;\nexport { default as Reachable } from "./pages/Reachable";\n',
      ],
      [
        "src/pages/Reachable.tsx",
        "export default function Reachable() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("ignores co-located test and story modules under pages", () => {
    const fixture = writeFixture([
      ["src/App.tsx", 'import "./pages/Reachable";\n'],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/Reachable.tsx",
        "export default function Reachable() { return null; }\n",
      ],
      ["src/pages/Reachable.test.tsx", "export {};\n"],
      ["src/pages/Reachable.stories.tsx", "export {};\n"],
      ["src/pages/__tests__/Reachable.spec.tsx", "export {};\n"],
    ]);

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("does not count type-only imports as runtime reachability", () => {
    const fixture = writeFixture([
      [
        "src/App.tsx",
        'import type { ReachableProps } from "./pages/Reachable";\nexport type { ReachableProps };\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/Reachable.tsx",
        "export type ReachableProps = { id: string };\nexport default function Reachable() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("src/pages/Reachable.tsx");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("fails closed on a non-literal dynamic import instead of silently skipping it", () => {
    const fixture = writeFixture([
      ...emptyEntries.slice(1),
      [
        "src/App.tsx",
        'const name = "Reachable";\nvoid import(`./pages/${name}`);\n',
      ],
      [
        "src/pages/Reachable.tsx",
        "export default function Reachable() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("Unsupported non-literal dynamic import");
    expect(fixture.exitCode).not.toBe(0);
  });
});
