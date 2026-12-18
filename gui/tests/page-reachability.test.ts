import { describe, expect, it } from "bun:test";
import {
  copyFileSync,
  existsSync,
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

function writeFixture(
  files: FixtureFile[],
  rootPrefix = "ocx-page-reachability-",
  options?: {
    guiSubdir?: string;
    prepare?: (root: string, guiRoot: string) => void;
  },
): {
  guiRoot: string;
  output: string;
  exitCode: number;
} {
  const root = mkdtempSync(join(tmpdir(), rootPrefix));
  const guiRoot = join(root, options?.guiSubdir ?? "gui");
  try {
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
    options?.prepare?.(root, guiRoot);
    const result = Bun.spawnSync(
      [
        process.execPath,
        join(guiRoot, "scripts", "check-page-reachability.mjs"),
      ],
      { cwd: guiRoot, stdout: "pipe", stderr: "pipe" },
    );
    const output = `${result.stdout.toString()}\n${result.stderr.toString()}`;
    return { guiRoot, output, exitCode: result.exitCode };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const emptyEntries: FixtureFile[] = [
  ["src/main.tsx", ""],
  ["src/App.tsx", ""],
  ["src/app/DashboardShell.tsx", ""],
  ["src/app/RouteOutlet.tsx", ""],
];

describe("check-page-reachability", () => {
  it("cleans the temporary fixture when setup throws", () => {
    let fixtureRoot = "";
    expect(() =>
      writeFixture(emptyEntries, "ocx-page-reachability-throw-", {
        prepare(root) {
          fixtureRoot = root;
          throw new Error("fixture setup failed");
        },
      }),
    ).toThrow("fixture setup failed");
    expect(fixtureRoot).not.toBe("");
    expect(existsSync(fixtureRoot)).toBe(false);
  });

  it("resolves a .js page import to a TypeScript source module", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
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
      ["src/main.tsx", ""],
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
      ["src/main.tsx", ""],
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
      ["src/main.tsx", ""],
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

  it("follows runtime import-equals require edges", () => {
    const fixture = writeFixture([
      ...emptyEntries.filter(([path]) => path !== "src/App.tsx"),
      ["src/App.tsx", 'import legacy = require("./legacy");\nvoid legacy;\n'],
      ["src/legacy.ts", "export const runtimeMarker = true;\n"],
    ]);

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("does not count type-only import-equals require edges as runtime reachability", () => {
    const fixture = writeFixture([
      ...emptyEntries.filter(([path]) => path !== "src/App.tsx"),
      [
        "src/App.tsx",
        'import type legacy = require("./legacy");\nvoid legacy;\n',
      ],
      ["src/legacy.ts", "export const runtimeMarker = true;\n"],
    ]);

    expect(fixture.output).toContain("src/legacy.ts");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("counts pages matched by a literal import.meta.glob pattern", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob("./pages/*.tsx");\nvoid pages;\n',
      ],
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

  it("honors negative import.meta.glob patterns", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob(["./pages/*.tsx", "!./pages/Excluded.tsx"]);\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/Excluded.tsx",
        "export default function Excluded() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("src/pages/Excluded.tsx");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("does not treat a non-segment globstar as recursive", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob("./pages/**.tsx");\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/sub/Nested.tsx",
        "export default function Nested() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("src/pages/sub/Nested.tsx");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("does not let a trailing globstar match zero path segments", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob("./pages/*/**");\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/Orphan.tsx",
        "export default function Orphan() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("src/pages/Orphan.tsx");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("lets a trailing globstar after a suffix-terminated segment match the segment itself", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob(["./pages/**/*.tsx", "!./pages/a/*.tsx/**"]);\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/a/Child.tsx",
        "export default function Child() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("src/pages/a/Child.tsx");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("lets a trailing globstar consume a final file segment", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob("./pages/*/**");\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/sub/Nested.tsx",
        "export default function Nested() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("treats a globstar path segment as recursive", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob("./pages/**/*.tsx");\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/sub/Nested.tsx",
        "export default function Nested() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("does not match leading-dot files with a wildcard by default", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob("./pages/*.tsx");\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/.Hidden.tsx",
        "export default function Hidden() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("src/pages/.Hidden.tsx");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("does not let a zero-width globstar enter an explicit hidden directory", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob("./pages/**/.hidden/*.tsx");\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/.hidden/Inside.tsx",
        "export default function Inside() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("src/pages/.hidden/Inside.tsx");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("matches an explicit hidden directory after a consumed non-hidden segment", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob("./pages/**/.hidden/*.tsx");\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/sub/.hidden/Inside.tsx",
        "export default function Inside() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("applies Vite's default node_modules ignore to import.meta.glob", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob("./pages/**/*.tsx");\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/node_modules/pkg/Orphan.tsx",
        "export default function Orphan() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("src/pages/node_modules/pkg/Orphan.tsx");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("uses Vite's positive-glob common base for the node_modules ignore", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob("../../shared/pages/**/*.tsx");\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "../shared/pages/node_modules/pkg/N.tsx",
        'import "../../../../gui/src/pages/Orphan";\nexport default function N() { return null; }\n',
      ],
      [
        "src/pages/Orphan.tsx",
        "export default function Orphan() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("src/pages/Orphan.tsx");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("fails closed instead of ignoring import.meta.glob options", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob("./pages/*.TSX", { caseSensitive: false });\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/Reachable.tsx",
        "export default function Reachable() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("Unsupported import.meta.glob options");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("ignores non-code files matched by an import.meta.glob pattern", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob("./pages/*");\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/Reachable.tsx",
        "export default function Reachable() { return null; }\n",
      ],
      ["src/pages/notes.md", "# notes\n\nnot TypeScript\n"],
    ]);

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("does not reject a plain glob because the checkout path contains parentheses", () => {
    const fixture = writeFixture(
      [
        ["src/main.tsx", ""],
        [
          "src/App.tsx",
          'const pages = import.meta.glob("./pages/*.tsx");\nvoid pages;\n',
        ],
        ["src/app/DashboardShell.tsx", ""],
        ["src/app/RouteOutlet.tsx", ""],
        [
          "src/pages/Reachable.tsx",
          "export default function Reachable() { return null; }\n",
        ],
      ],
      "ocx-page-reachability-(checkout)-",
    );

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("does not let literal checkout glob characters match foreign sibling checkouts", () => {
    const fixture = writeFixture(
      [
        ["src/main.tsx", ""],
        [
          "src/App.tsx",
          'const pages = import.meta.glob("./pages/Helper.tsx");\nvoid pages;\n',
        ],
        ["src/app/DashboardShell.tsx", ""],
        ["src/app/RouteOutlet.tsx", ""],
        [
          "src/pages/Orphan.tsx",
          "export default function Orphan() { return null; }\n",
        ],
      ],
      "ocx-star-checkout-",
      {
        guiSubdir: "ocx[ab]checkout/gui",
        prepare(root) {
          const foreignPage = join(
            root,
            "ocxacheckout/gui/src/pages/Helper.tsx",
          );
          mkdirSync(dirname(foreignPage), { recursive: true });
          writeFileSync(foreignPage, 'import "@/pages/Orphan";\n');
        },
      },
    );

    expect(fixture.output).toContain("src/pages/Orphan.tsx");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("fails closed on unsupported escaped or extglob syntax", () => {
    const fixture = writeFixture([
      ["src/main.tsx", ""],
      [
        "src/App.tsx",
        'const pages = import.meta.glob("./pages/@(Reachable).tsx");\nvoid pages;\n',
      ],
      ["src/app/DashboardShell.tsx", ""],
      ["src/app/RouteOutlet.tsx", ""],
      [
        "src/pages/Reachable.tsx",
        "export default function Reachable() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("unsupported glob syntax");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("fails closed on a non-literal dynamic import instead of silently skipping it", () => {
    const fixture = writeFixture([
      ...emptyEntries.filter(([path]) => path !== "src/App.tsx"),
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

  it("fails when a non-page module under src/ is unreachable", () => {
    const fixture = writeFixture([
      ...emptyEntries,
      [
        "src/components/OrphanWidget.tsx",
        "export function OrphanWidget() { return null; }\n",
      ],
    ]);

    expect(fixture.output).toContain("src/components/OrphanWidget.tsx");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("treats modules imported from src/main.tsx as reachable", () => {
    const fixture = writeFixture([
      ...emptyEntries.filter(([path]) => path !== "src/main.tsx"),
      ["src/main.tsx", 'import "./bootstrap";\n'],
      ["src/bootstrap.ts", "export const booted = true;\n"],
    ]);

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("treats pure type-only modules imported via type-only imports as reachable", () => {
    const fixture = writeFixture([
      ...emptyEntries.filter(([path]) => path !== "src/App.tsx"),
      [
        "src/App.tsx",
        'import type { SharedContract } from "./types/contract";\nexport type { SharedContract };\n',
      ],
      [
        "src/types/contract.ts",
        "export interface SharedContract { id: string }\n",
      ],
    ]);

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("treats internal import-equals aliases as erased type-only statements", () => {
    const fixture = writeFixture([
      ...emptyEntries.filter(([path]) => path !== "src/App.tsx"),
      [
        "src/App.tsx",
        'import type { SharedContract } from "./types/contract";\nexport type { SharedContract };\n',
      ],
      [
        "src/types/contract.ts",
        "declare namespace Contracts { export interface SharedContract { id: string } }\nimport SharedContract = Contracts.SharedContract;\nexport type { SharedContract };\n",
      ],
    ]);

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("does not let a type-only import hide runtime-bearing module code", () => {
    const fixture = writeFixture([
      ...emptyEntries.filter(([path]) => path !== "src/App.tsx"),
      [
        "src/App.tsx",
        'import type { SharedContract } from "./types/contract";\nexport type { SharedContract };\n',
      ],
      [
        "src/types/contract.ts",
        "export interface SharedContract { id: string }\nexport const runtimeMarker = true;\n",
      ],
    ]);

    expect(fixture.output).toContain("src/types/contract.ts");
    expect(fixture.exitCode).not.toBe(0);
  });

  it("allows explicitly allowlisted non-runtime modules without production imports", () => {
    const fixture = writeFixture([
      ...emptyEntries,
      ["src/i18n/dicts.ts", "export const DICTS = {};\n"],
    ]);

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("ignores non-production test, story, and declaration files outside pages/", () => {
    const fixture = writeFixture([
      ...emptyEntries,
      ["src/components/Button.test.tsx", "export {};\n"],
      ["src/components/Button.spec.tsx", "export {};\n"],
      ["src/components/Button.stories.tsx", "export {};\n"],
      ["src/components/__tests__/Helper.ts", "export {};\n"],
      ["src/types/env.d.ts", "export {};\n"],
    ]);

    expect(fixture.output).toContain("PASS");
    expect(fixture.exitCode).toBe(0);
  });

  it("does not let glob-matched tests or stories make their imports runtime-reachable", () => {
    const fixture = writeFixture([
      ...emptyEntries.filter(([path]) => path !== "src/App.tsx"),
      [
        "src/App.tsx",
        'const components = import.meta.glob("./components/**/*.tsx");\nvoid components;\n',
      ],
      [
        "src/components/Button.test.tsx",
        'import { helper } from "./Helper";\nvoid helper;\nexport {};\n',
      ],
      ["src/components/Helper.ts", "export const helper = true;\n"],
    ]);

    expect(fixture.output).toContain("src/components/Helper.ts");
    expect(fixture.exitCode).not.toBe(0);
  });
});
