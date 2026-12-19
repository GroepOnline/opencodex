import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  buildInitProviders,
  createConfigBackup,
  createPrompt,
  parseInitArgs,
  runInit,
  type InitPrompt,
} from "../src/cli/init";
import {
  CliUsageError,
  PromptCancelledError,
  promptSecret,
  summaryLines,
  takeIntegerOption,
  type CliStdin,
  type CliStdout,
} from "../src/cli/runtime-api";
import { getConfigPath, loadConfig, saveConfig } from "../src/config";
import { buildInitConfigForSave } from "../src/cli/init-sync";
import type { OcxConfig, OcxProviderConfig } from "../src/types";

const repoRoot = dirname(
  fileURLToPath(new URL("../package.json", import.meta.url)),
);
const cliPath = join(repoRoot, "src", "cli", "index.ts");

function makeScriptedPrompt(answers: string[]): {
  prompt: InitPrompt;
  asked: Array<{ kind: "ask" | "secret"; question: string }>;
} {
  const queue = [...answers];
  const asked: Array<{ kind: "ask" | "secret"; question: string }> = [];
  const prompt: InitPrompt = {
    async ask(question: string) {
      asked.push({ kind: "ask", question });
      return queue.shift() ?? "";
    },
    async askSecret(question: string) {
      asked.push({ kind: "secret", question });
      return queue.shift() ?? "";
    },
    close() {
      return;
    },
  };
  return { prompt, asked };
}

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`exit(${code})`);
  }
}

function makeMockTtyStdin(initialRaw = false): CliStdin &
  EventEmitter & {
    rawTransitions: boolean[];
    pausedCount: number;
  } {
  const emitter = new EventEmitter() as CliStdin &
    EventEmitter & {
      rawTransitions: boolean[];
      pausedCount: number;
    };
  emitter.isTTY = true;
  emitter.isRaw = initialRaw;
  emitter.rawTransitions = [];
  emitter.pausedCount = 0;
  emitter.setRawMode = (mode: boolean) => {
    emitter.isRaw = mode;
    emitter.rawTransitions.push(mode);
    return emitter;
  };
  emitter.resume = () => emitter;
  emitter.pause = () => {
    emitter.pausedCount += 1;
    return emitter;
  };
  return emitter;
}

describe("ocx init safe merge, masked secret input, and pre-save probe", () => {
  const dirs: string[] = [];
  let prevHome: string | undefined;

  beforeEach(() => {
    prevHome = process.env.OPENCODEX_HOME;
    const dir = mkdtempSync(join(tmpdir(), "ocx-init-safe-"));
    dirs.push(dir);
    process.env.OPENCODEX_HOME = dir;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = prevHome;
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function writeExistingConfig(): OcxConfig {
    const existing: OcxConfig = {
      port: 10999,
      hostname: "127.0.0.1",
      defaultProvider: "existing-prov",
      providers: {
        "existing-prov": {
          adapter: "openai-chat",
          baseUrl: "https://existing.example.test/v1",
          apiKey: "sk-existing-secret",
          defaultModel: "existing-model",
          models: ["existing-model", "custom-model-2"],
        },
      },
      combos: {
        "fast-combo": {
          strategy: "failover",
          targets: [{ provider: "existing-prov", model: "existing-model" }],
        },
      },
      budgets: {
        tokenDaily: 100000,
        costDailyEur: 25,
      },
    } as OcxConfig;
    saveConfig(existing);
    return loadConfig();
  }

  test("parseInitArgs supports --reset and --skip-test and rejects unknown flags", () => {
    expect(parseInitArgs([])).toEqual({ reset: false, skipTest: false });
    expect(parseInitArgs(["--reset"])).toEqual({
      reset: true,
      skipTest: false,
    });
    expect(parseInitArgs(["--skip-test"])).toEqual({
      reset: false,
      skipTest: true,
    });
    expect(parseInitArgs(["--reset", "--skip-test"])).toEqual({
      reset: true,
      skipTest: true,
    });

    expect(() => parseInitArgs(["--bogus"])).toThrow(CliUsageError);
    expect(() => parseInitArgs(["unexpected"])).toThrow(CliUsageError);
  });

  test("CLI rejects unknown init/setup flags and documents flags in --help", () => {
    const unknown = spawnSync(process.execPath, [cliPath, "init", "--bogus"], {
      cwd: repoRoot,
      env: process.env,
      encoding: "utf8",
    });
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("Unknown option for init: --bogus");
    expect(unknown.stderr).toContain("Usage: ocx init [--reset] [--skip-test]");

    for (const cmd of ["init", "setup"]) {
      const help = spawnSync(process.execPath, [cliPath, cmd, "--help"], {
        cwd: repoRoot,
        env: process.env,
        encoding: "utf8",
      });
      expect(help.status).toBe(0);
      expect(help.stdout).toContain(
        `Usage: ocx ${cmd} [--reset] [--skip-test]`,
      );
      expect(help.stdout).toContain("--reset");
      expect(help.stdout).toContain("--skip-test");
    }
  });

  test("invalid provider choices stop before config changes or further prompts", async () => {
    const beyondMenu = String(buildInitProviders().length + 2);
    for (const choice of ["", "1x", "1.5", "0", "-1", beyondMenu]) {
      const { prompt, asked } = makeScriptedPrompt([choice]);
      await expect(runInit(["--skip-test"], { prompt })).rejects.toThrow(
        /Select a provider number between 1 and/,
      );
      expect(asked).toHaveLength(1);
      expect(existsSync(getConfigPath())).toBe(false);
    }
  });

  test("default merge preserves existing providers, combos, custom models, budgets, port, and defaultProvider", async () => {
    writeExistingConfig();
    const providers = buildInitProviders();
    const customChoice = String(providers.length + 1);

    const { prompt, asked } = makeScriptedPrompt([
      customChoice,
      "new-prov",
      "https://new.example.test/v1",
      "openai-chat",
      "sk-new-secret",
      "new-model",
      "", // keep existing port (10999)
      "n", // keep existing defaultProvider
      "no", // Claude Code
      " NO ", // Codex inject
      "No", // Codex shim
    ]);

    const optionalActions: string[] = [];
    const probed: Array<{ name: string; provider: OcxProviderConfig }> = [];
    await runInit([], {
      prompt,
      runClaude: async () => {
        optionalActions.push("claude");
        return 0;
      },
      injectCodex: async () => {
        optionalActions.push("inject");
        return { success: true, message: "injected" };
      },
      installShim: () => {
        optionalActions.push("shim");
        return { installed: true, message: "installed" };
      },
      probeConnectivity: async (name, provider) => {
        probed.push({ name, provider });
        return {
          ok: true,
          latencyMs: 12,
          models: 3,
          message: "Connected — 3 models available.",
        };
      },
    });

    expect(optionalActions).toEqual([]);
    expect(probed).toHaveLength(1);
    expect(probed[0]!.name).toBe("new-prov");
    expect(probed[0]!.provider.apiKey).toBe("sk-new-secret");
    // API key was collected via masked askSecret, not plaintext ask
    expect(
      asked.some(
        (entry) =>
          entry.kind === "secret" && entry.question.includes("API key"),
      ),
    ).toBe(true);

    const saved = loadConfig();
    expect(saved.port).toBe(10999);
    expect(saved.defaultProvider).toBe("existing-prov");
    expect(saved.providers["existing-prov"]?.apiKey).toBe("sk-existing-secret");
    expect(saved.providers["existing-prov"]?.models).toEqual([
      "existing-model",
      "custom-model-2",
    ]);
    expect(saved.providers["new-prov"]?.baseUrl).toBe(
      "https://new.example.test/v1",
    );
    expect(saved.providers["new-prov"]?.apiKey).toBe("sk-new-secret");
    expect(saved.combos?.["fast-combo"]?.targets).toEqual([
      { provider: "existing-prov", model: "existing-model" },
    ]);
    expect(saved.budgets?.tokenDaily).toBe(100000);
    expect(saved.budgets?.costDailyEur).toBe(25);
  });

  test("default merge prompts before replacing an existing provider and respects decline or confirmation", async () => {
    writeExistingConfig();
    const providers = buildInitProviders();
    const customChoice = String(providers.length + 1);

    // Decline replacing existing-prov
    const decline = makeScriptedPrompt([customChoice, "existing-prov", "n"]);
    await runInit(["--skip-test"], { prompt: decline.prompt });
    expect(loadConfig().providers["existing-prov"]?.apiKey).toBe(
      "sk-existing-secret",
    );

    // Confirm replacing existing-prov
    const confirm = makeScriptedPrompt([
      customChoice,
      "existing-prov",
      "y",
      "https://updated.example.test/v1",
      "openai-chat",
      "sk-updated-secret",
      "updated-model",
      "",
      "n",
      "n",
      "n",
    ]);
    await runInit(["--skip-test"], { prompt: confirm.prompt });
    const saved = loadConfig();
    expect(saved.providers["existing-prov"]?.baseUrl).toBe(
      "https://updated.example.test/v1",
    );
    expect(saved.providers["existing-prov"]?.apiKey).toBe("sk-updated-secret");
    expect(saved.combos?.["fast-combo"]).toBeDefined();
    expect(saved.budgets?.costDailyEur).toBe(25);
  });

  test("buildInitConfigForSave treats --reset as clean even with a stale existing config object", () => {
    const existing = writeExistingConfig();
    const result = buildInitConfigForSave({
      existingConfig: existing,
      providerName: "fresh-prov",
      providerConfig: {
        adapter: "openai-chat",
        baseUrl: "https://fresh.example.test/v1",
        apiKey: "sk-fresh",
      },
      defaultProvider: "fresh-prov",
      keptExistingDefault: true,
      port: 10123,
      portStr: "",
      reset: true,
      configPath: getConfigPath(),
    });

    expect(result.latestConfig).toBeNull();
    expect(result.config.providers["existing-prov"]).toBeUndefined();
    expect(result.config.providers["fresh-prov"]).toMatchObject({
      adapter: "openai-chat",
      baseUrl: "https://fresh.example.test/v1",
    });
    expect(result.config.combos).toBeUndefined();
    expect(result.config.budgets).toBeUndefined();
    expect(result.config.port).toBe(10123);
    expect(result.config.defaultProvider).toBe("fresh-prov");
  });

  test("--reset requires confirmation and creates a collision-safe .bak backup before overwriting", async () => {
    writeExistingConfig();
    const configPath = getConfigPath();
    const originalRaw = readFileSync(configPath, "utf8");
    const providers = buildInitProviders();
    const customChoice = String(providers.length + 1);

    // Declining --reset leaves config untouched and creates no backup
    const decline = makeScriptedPrompt(["n"]);
    await runInit(["--reset", "--skip-test"], { prompt: decline.prompt });
    expect(readFileSync(configPath, "utf8")).toBe(originalRaw);
    expect(
      readdirSync(dirname(configPath)).filter((f) => f.endsWith(".bak")),
    ).toHaveLength(0);

    // Confirming --reset creates a .bak backup and replaces config
    const confirm = makeScriptedPrompt([
      "y",
      customChoice,
      "fresh-prov",
      "https://fresh.example.test/v1",
      "openai-chat",
      "sk-fresh",
      "fresh-model",
      "10200",
      "n",
      "n",
      "n",
    ]);
    await runInit(["--reset", "--skip-test"], { prompt: confirm.prompt });

    const backups = readdirSync(dirname(configPath)).filter((f) =>
      f.endsWith(".bak"),
    );
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dirname(configPath), backups[0]!), "utf8")).toBe(
      originalRaw,
    );

    const saved = loadConfig();
    expect(saved.port).toBe(10200);
    expect(saved.defaultProvider).toBe("fresh-prov");
    expect(Object.keys(saved.providers)).toEqual(["fresh-prov"]);
    expect(saved.combos).toBeUndefined();
  });

  test("createConfigBackup avoids overwriting an existing .bak file (COPYFILE_EXCL)", () => {
    writeExistingConfig();
    const configPath = getConfigPath();
    const now = Date.now();
    const occupied = `${configPath}.${now}.bak`;
    writeFileSync(occupied, "pre-existing-backup", "utf8");

    const realNow = Date.now;
    Date.now = () => now;
    let created: string;
    try {
      created = createConfigBackup(configPath);
    } finally {
      Date.now = realNow;
    }

    expect(created).not.toBe(occupied);
    expect(existsSync(created)).toBe(true);
    expect(readFileSync(occupied, "utf8")).toBe("pre-existing-backup");
    expect(readFileSync(created, "utf8")).toBe(
      readFileSync(configPath, "utf8"),
    );
  });

  test("promptSecret masks TTY input, handles paste and backspace, and restores raw mode", async () => {
    const stdin = makeMockTtyStdin(false);
    const chunks: string[] = [];
    const stdout = new PassThrough();
    stdout.on("data", (chunk) => chunks.push(chunk.toString("utf8")));

    const promise = promptSecret("API key: ", { stdin, stdout });
    stdin.emit("data", Buffer.from("\x1b[200~sk-secrXt\x1b[201~"));
    stdin.emit("data", Buffer.from("\u007f\u007fet-123\r"));

    const secret = await promise;
    expect(secret).toBe("sk-secret-123");
    expect(stdin.rawTransitions).toEqual([true, false]);
    expect(stdin.isRaw).toBe(false);
    const written = chunks.join("");
    expect(written).toContain("API key: ");
    expect(written).not.toContain("sk-secret");
    expect(written).not.toContain("123");
  });

  test("promptSecret restores TTY raw mode on Ctrl+C and SIGINT", async () => {
    const stdinCtrlC = makeMockTtyStdin(false);
    const stdout1 = new PassThrough();
    const p1 = promptSecret("API key: ", {
      stdin: stdinCtrlC,
      stdout: stdout1,
    });
    stdinCtrlC.emit("data", Buffer.from("sk-partial\u0003"));
    await expect(p1).rejects.toThrow(PromptCancelledError);
    expect(stdinCtrlC.rawTransitions).toEqual([true, false]);
    expect(stdinCtrlC.isRaw).toBe(false);

    const stdinSigint = makeMockTtyStdin(false);
    const stdout2 = new PassThrough();
    const p2 = promptSecret("API key: ", {
      stdin: stdinSigint,
      stdout: stdout2,
    });
    process.emit("SIGINT");
    await expect(p2).rejects.toThrow(PromptCancelledError);
    expect(stdinSigint.rawTransitions).toEqual([true, false]);
    expect(stdinSigint.isRaw).toBe(false);
  });

  test("promptSecret falls back cleanly for piped stdin without echoing, pauses on resolve, and errors on ended stream", async () => {
    const piped = new PassThrough();
    let pauseCalls = 0;
    const origPause = piped.pause.bind(piped);
    piped.pause = () => {
      pauseCalls += 1;
      return origPause();
    };
    const outChunks: string[] = [];
    const stdout = new PassThrough();
    stdout.on("data", (chunk) => outChunks.push(chunk.toString("utf8")));

    const p = promptSecret("API key: ", { stdin: piped, stdout });
    piped.end("sk-piped-secret\n");
    expect(await p).toBe("sk-piped-secret");
    expect(pauseCalls).toBeGreaterThanOrEqual(1);
    expect(outChunks.join("")).toBe("API key: ");
    expect(outChunks.join("")).not.toContain("sk-piped-secret");

    // Already-ended stream rejects with CliUsageError matching readSecretLine
    const ended = new PassThrough();
    ended.resume();
    const endedDone = new Promise((resolve) => ended.once("end", resolve));
    ended.end();
    await endedDone;
    await expect(
      promptSecret("API key: ", { stdin: ended, stdout }),
    ).rejects.toThrow("input was empty");
  });

  test("runInit over piped stdin never echoes the API key to stdout", async () => {
    const providers = buildInitProviders();
    const customChoice = String(providers.length + 1);
    const stdin = new PassThrough();
    const stdoutChunks: string[] = [];
    const stdout = new PassThrough();
    stdout.on("data", (chunk) => stdoutChunks.push(chunk.toString("utf8")));

    stdin.end(
      [
        customChoice,
        "piped-prov",
        "https://piped.example.test/v1",
        "openai-chat",
        "test-piped-key-value",
        "piped-model",
        "10100",
        "n",
        "n",
        "n",
      ].join("\n") + "\n",
    );

    await runInit(["--skip-test"], { stdin, stdout });
    const output = stdoutChunks.join("");
    expect(output).not.toContain("test-piped-key-value");
    expect(loadConfig().providers["piped-prov"]?.apiKey).toBe(
      "test-piped-key-value",
    );
  });

  test("pre-save connectivity probe supports retry on failure, save anyway, abort, --skip-test, and skips forward/oauth", async () => {
    const providers = buildInitProviders();
    const keyIdx = providers.findIndex((p) => p.kind === "key");
    const oauthIdx = providers.findIndex((p) => p.kind === "oauth");
    const forwardIdx = providers.findIndex((p) => p.kind === "forward");
    expect(keyIdx).toBeGreaterThanOrEqual(0);
    expect(oauthIdx).toBeGreaterThanOrEqual(0);
    expect(forwardIdx).toBeGreaterThanOrEqual(0);

    // 1) Failure -> retry with new key -> pass
    let attempts = 0;
    const retryPrompt = makeScriptedPrompt([
      String(keyIdx + 1),
      "sk-bad-key",
      "",
      "r", // retry
      "sk-good-key",
      "10100",
      "n",
      "n",
      "n",
    ]);
    await runInit([], {
      prompt: retryPrompt.prompt,
      probeConnectivity: async (_name, prov) => {
        attempts += 1;
        if (prov.apiKey === "sk-bad-key") {
          return {
            ok: false,
            latencyMs: 5,
            error: "upstream /models returned 401",
          };
        }
        return {
          ok: true,
          latencyMs: 7,
          models: 2,
          message: "Connected — 2 models available.",
        };
      },
    });
    expect(attempts).toBe(2);
    expect(loadConfig().providers[providers[keyIdx]!.id]?.apiKey).toBe(
      "sk-good-key",
    );

    // 2) Failure -> save anyway
    rmSync(getConfigPath(), { force: true });
    const saveAnyway = makeScriptedPrompt([
      String(keyIdx + 1),
      "sk-offline-key",
      "",
      "s", // save anyway
      "10100",
      "n",
      "n",
      "n",
    ]);
    await runInit([], {
      prompt: saveAnyway.prompt,
      probeConnectivity: async () => ({
        ok: false,
        latencyMs: 5,
        error: "connection refused",
      }),
    });
    expect(loadConfig().providers[providers[keyIdx]!.id]?.apiKey).toBe(
      "sk-offline-key",
    );

    // 3) Failure -> abort leaves config untouched
    rmSync(getConfigPath(), { force: true });
    const abortPrompt = makeScriptedPrompt([
      String(keyIdx + 1),
      "sk-aborted-key",
      "",
      "a",
    ]);
    await runInit([], {
      prompt: abortPrompt.prompt,
      probeConnectivity: async () => ({
        ok: false,
        latencyMs: 5,
        error: "unauthorized",
      }),
    });
    expect(existsSync(getConfigPath())).toBe(false);

    // 4) --skip-test bypasses connectivity probe
    let skippedProbeCalls = 0;
    const skipPrompt = makeScriptedPrompt([
      String(keyIdx + 1),
      "sk-skipped-key",
      "",
      "10100",
      "n",
      "n",
      "n",
    ]);
    await runInit(["--skip-test"], {
      prompt: skipPrompt.prompt,
      probeConnectivity: async () => {
        skippedProbeCalls += 1;
        return { ok: true, latencyMs: 1, models: 1 };
      },
    });
    expect(skippedProbeCalls).toBe(0);

    // 5) forward and oauth providers skip live connectivity probe automatically
    rmSync(getConfigPath(), { force: true });
    let nonKeyProbeCalls = 0;
    for (const idx of [forwardIdx, oauthIdx]) {
      const p = makeScriptedPrompt([
        String(idx + 1),
        "10100",
        "n", // keep defaultProvider if merging
        "n",
        "n",
        "n",
      ]);
      await runInit([], {
        prompt: p.prompt,
        probeConnectivity: async () => {
          nonKeyProbeCalls += 1;
          return { ok: true, latencyMs: 1, models: 1 };
        },
      });
    }
    expect(nonKeyProbeCalls).toBe(0);
    const savedNonKey = loadConfig();
    expect(savedNonKey.providers[providers[forwardIdx]!.id]?.authMode).toBe(
      "forward",
    );
    expect(savedNonKey.providers[providers[oauthIdx]!.id]?.authMode).toBe(
      "oauth",
    );
  });

  test("port prompt rejects negative and out-of-range ports and falls back to default", async () => {
    const customChoice = String(buildInitProviders().length + 1);

    for (const invalidPort of ["-5", "0", "70000", "abc"]) {
      rmSync(getConfigPath(), { force: true });
      const { prompt } = makeScriptedPrompt([
        customChoice,
        "port-test-prov",
        "https://example.test/v1",
        "openai-chat",
        "sk-test",
        "test-model",
        invalidPort,
        "n",
        "n",
        "n",
      ]);
      await runInit(["--skip-test"], { prompt });
      expect(loadConfig().port).toBe(10100);
    }
  });

  test("createPrompt preserves a UTF-8 character split across piped byte chunks", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const prompt = createPrompt(stdin, stdout);
    try {
      const first = prompt.ask("");
      const second = prompt.ask("");
      const bytes = Buffer.from("één");
      stdin.write(bytes.subarray(0, 1));
      stdin.write(bytes.subarray(1));
      stdin.write("\r");
      stdin.end("\nvolgende");
      expect(await first).toBe("één");
      expect(await second).toBe("volgende");
    } finally {
      prompt.close();
    }
  });

  test("createPrompt splits piped answers separated by lone carriage returns and split CRLF", async () => {
    const stdin = new EventEmitter() as unknown as CliStdin & EventEmitter;
    stdin.isTTY = false;
    stdin.readableEnded = false;
    const stdoutChunks: string[] = [];
    const stdout = {
      write: (chunk: string) => {
        stdoutChunks.push(chunk);
        return true;
      },
    } as unknown as CliStdout;

    const prompt = createPrompt(stdin, stdout);
    try {
      const a1 = prompt.ask("Q1: ");
      const a2 = prompt.ask("Q2: ");
      const a3 = prompt.ask("Q3: ");
      stdin.emit("data", Buffer.from("first\rsecond\r"));
      stdin.emit("data", Buffer.from("\nthird\n"));
      stdin.emit("end");

      expect(await a1).toBe("first");
      expect(await a2).toBe("second");
      expect(await a3).toBe("third");
    } finally {
      prompt.close();
    }
  });

  test("promptSecret strips bracketed-paste markers split across stdin chunks", async () => {
    const stdin = new EventEmitter() as unknown as CliStdin &
      EventEmitter & {
        isRaw: boolean;
        setRawMode: (mode: boolean) => void;
      };
    stdin.isTTY = true;
    stdin.isRaw = false;
    stdin.setRawMode = (mode: boolean) => {
      stdin.isRaw = mode;
    };
    const stdout = { write: () => true } as unknown as CliStdout;

    const secretPromise = promptSecret("API key: ", { stdin, stdout });
    stdin.emit("data", Buffer.from("\x1b"));
    stdin.emit("data", Buffer.from("[200~sk-split-secret\x1b[20"));
    stdin.emit("data", Buffer.from("1~\r"));

    expect(await secretPromise).toBe("sk-split-secret");
    expect(stdin.isRaw).toBe(false);
  });

  test("probeProviderConnectivity reports invalid baseUrl as a failed probe instead of throwing", async () => {
    const { probeProviderConnectivity } =
      await import("../src/providers/connectivity");
    const result = await probeProviderConnectivity("bad-url", {
      adapter: "openai-chat",
      baseUrl: "not a valid url",
      apiKey: "sk-test",
    });
    expect(result.ok).toBe(false);
    expect(typeof result.error).toBe("string");
    expect(result.error!.length).toBeGreaterThan(0);
  });

  test("runInit exits cleanly with code 1 on unknown flag via injected exit", async () => {
    await expect(
      runInit(["--nope"], {
        exit: (code) => {
          throw new ExitSignal(code);
        },
      }),
    ).rejects.toThrow("exit(1)");
  });

  test("promptSecret decodes multi-byte UTF-8 characters split across chunks in TTY and piped modes", async () => {
    const ttyStdin = makeMockTtyStdin(false);
    const stdout = new PassThrough();
    const ttyPromise = promptSecret("Key: ", { stdin: ttyStdin, stdout });
    const bytes = Buffer.from("sk-één-🔑");
    ttyStdin.emit("data", bytes.subarray(0, 4));
    ttyStdin.emit("data", bytes.subarray(4, 10));
    ttyStdin.emit("data", bytes.subarray(10));
    ttyStdin.emit("data", Buffer.from("\r"));
    expect(await ttyPromise).toBe("sk-één-🔑");

    const piped = new PassThrough();
    const pipedPromise = promptSecret("Key: ", { stdin: piped, stdout });
    piped.write(bytes.subarray(0, 4));
    piped.write(bytes.subarray(4, 10));
    piped.end(bytes.subarray(10));
    expect(await pipedPromise).toBe("sk-één-🔑");
  });

  test("promptSecret strips SS3 (ESC O) sequences and handles CR/LF after incomplete ESC[ without leaking", async () => {
    const stdout = new PassThrough();

    // SS3 arrow/function key sequences (including split across chunks)
    const ss3Stdin = makeMockTtyStdin(false);
    const ss3Promise = promptSecret("Key: ", { stdin: ss3Stdin, stdout });
    ss3Stdin.emit("data", Buffer.from("sk-\x1bOAabc\x1bO"));
    ss3Stdin.emit("data", Buffer.from("Pdef\r"));
    expect(await ss3Promise).toBe("sk-abcdef");

    // Incomplete ESC[ followed immediately by \r or \n must not leak '['
    const crStdin = makeMockTtyStdin(false);
    const crPromise = promptSecret("Key: ", { stdin: crStdin, stdout });
    crStdin.emit("data", Buffer.from("sk-secret\x1b["));
    crStdin.emit("data", Buffer.from("\r"));
    expect(await crPromise).toBe("sk-secret");

    const lfStdin = makeMockTtyStdin(false);
    const lfPromise = promptSecret("Key: ", { stdin: lfStdin, stdout });
    lfStdin.emit("data", Buffer.from("sk-secret2\x1b[20"));
    lfStdin.emit("data", Buffer.from("\n"));
    expect(await lfPromise).toBe("sk-secret2");
  });

  test("takeIntegerOption rejects empty and whitespace-only values instead of coercing to 0", () => {
    expect(() => takeIntegerOption(["--limit", ""], "--limit")).toThrow(
      CliUsageError,
    );
    expect(() => takeIntegerOption(["--limit", "   "], "--limit")).toThrow(
      CliUsageError,
    );
    expect(() => takeIntegerOption(["--limit", "_"], "--limit")).toThrow(
      CliUsageError,
    );
    expect(takeIntegerOption(["--limit", "1_000"], "--limit", { min: 1 })).toBe(
      1000,
    );
  });

  test("summaryLines recurses beyond depth 1, guards cycles, and never prints [object Object]", () => {
    const nested = {
      level1: {
        level2: {
          level3: "deep-value",
        },
      },
    };
    const lines = summaryLines(nested);
    expect(lines).toEqual(["level1.level2.level3: deep-value"]);

    // Shared non-cyclic reference should expand cleanly in both branches
    const shared = { ok: true };
    expect(summaryLines({ a: shared, b: shared })).toEqual([
      "a.ok: true",
      "b.ok: true",
    ]);

    // Circular reference should be guarded cleanly
    const cyclic: Record<string, unknown> = { name: "root" };
    cyclic.self = cyclic;
    const cyclicLines = summaryLines(cyclic);
    expect(cyclicLines).toContain("name: root");
    expect(cyclicLines).toContain("self: [Circular]");
    expect(cyclicLines.join("\n")).not.toContain("[object Object]");

    // Deeply nested object beyond max depth falls back to compact JSON
    const veryDeep = {
      a: { b: { c: { d: { e: { f: { g: { h: "leaf" } } } } } } },
    };
    const deepLines = summaryLines(veryDeep);
    expect(deepLines.join("\n")).toContain('"leaf"');
    expect(deepLines.join("\n")).not.toContain("[object Object]");
  });

  test("runInit custom provider falls back to openai-chat when adapter input is whitespace-only", async () => {
    const customChoice = String(buildInitProviders().length + 1);
    const { prompt } = makeScriptedPrompt([
      customChoice,
      "ws-adapter-prov",
      "https://ws.example.test/v1",
      "   ", // whitespace-only adapter -> fallback to openai-chat
      "sk-ws-key",
      "ws-model",
      "10100",
      "n",
      "n",
      "n",
    ]);
    await runInit(["--skip-test"], { prompt });
    expect(loadConfig().providers["ws-adapter-prov"]?.adapter).toBe(
      "openai-chat",
    );
  });

  test("createPrompt propagates piped stdin read errors instead of returning empty answers", async () => {
    const stdin = new EventEmitter() as unknown as CliStdin & EventEmitter;
    stdin.isTTY = false;
    stdin.readableEnded = false;
    const stdout = { write: () => true } as unknown as CliStdout;

    const prompt = createPrompt(stdin, stdout);
    try {
      const pending = prompt.ask("Question: ");
      stdin.emit("data", Buffer.from("partial-unfinished"));
      stdin.emit("error", new Error("EIO: pipe read failed"));
      await expect(pending).rejects.toThrow("EIO: pipe read failed");
      await expect(prompt.ask("Next: ")).rejects.toThrow(
        "EIO: pipe read failed",
      );
    } finally {
      prompt.close();
    }
  });

  test("runInit reloads latest on-disk config before saving so concurrent provider additions are preserved", async () => {
    writeExistingConfig();
    const customChoice = String(buildInitProviders().length + 1);
    const answers = [
      customChoice,
      "first-concurrent",
      "https://first.example.test/v1",
      "openai-chat",
      "sk-first",
      "first-model",
      "",
      "n",
      "n",
      "n",
      "n",
    ];
    let injectedConcurrentWrite = false;
    const prompt: InitPrompt = {
      async ask(question: string) {
        if (!injectedConcurrentWrite && question.includes("Proxy port")) {
          injectedConcurrentWrite = true;
          const onDisk = loadConfig();
          onDisk.providers["second-concurrent"] = {
            adapter: "openai-chat",
            baseUrl: "https://second.example.test/v1",
            apiKey: "sk-second",
          };
          saveConfig(onDisk);
        }
        return answers.shift() ?? "";
      },
      async askSecret() {
        return answers.shift() ?? "";
      },
      close() {
        return;
      },
    };

    await runInit(["--skip-test"], { prompt });
    const saved = loadConfig();
    expect(saved.providers["existing-prov"]).toBeDefined();
    expect(saved.providers["first-concurrent"]?.apiKey).toBe("sk-first");
    expect(saved.providers["second-concurrent"]?.apiKey).toBe("sk-second");
  });

  test("runInit preserves a newer on-disk default provider when the user only keeps the current default", async () => {
    writeExistingConfig();
    const customChoice = String(buildInitProviders().length + 1);
    const answers = [
      customChoice,
      "first-default-race",
      "https://first-default.example.test/v1",
      "openai-chat",
      "sk-first-default",
      "first-default-model",
      "",
      "n", // keep whatever default is current instead of choosing the new provider
      "n",
      "n",
      "n",
    ];
    let injectedConcurrentWrite = false;
    const prompt: InitPrompt = {
      async ask(question: string) {
        if (!injectedConcurrentWrite && question.includes("Proxy port")) {
          injectedConcurrentWrite = true;
          const onDisk = loadConfig();
          onDisk.providers["second-default-race"] = {
            adapter: "openai-chat",
            baseUrl: "https://second-default.example.test/v1",
            apiKey: "sk-second-default",
          };
          onDisk.defaultProvider = "second-default-race";
          saveConfig(onDisk);
        }
        return answers.shift() ?? "";
      },
      async askSecret() {
        return answers.shift() ?? "";
      },
      close() {
        return;
      },
    };

    await runInit(["--skip-test"], { prompt });

    const saved = loadConfig();
    expect(saved.providers["first-default-race"]).toBeDefined();
    expect(saved.providers["second-default-race"]).toBeDefined();
    expect(saved.defaultProvider).toBe("second-default-race");
  });

  function captureStdio(): {
    stdout: string[];
    stderr: string[];
    restore: () => void;
  } {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: unknown) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    return {
      stdout,
      stderr,
      restore: () => {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
      },
    };
  }

  test("runInit injects Codex with the merged on-disk port instead of the stale prompt default", async () => {
    writeExistingConfig();
    const customChoice = String(buildInitProviders().length + 1);
    const answers = [
      customChoice,
      "port-merged-prov",
      "https://port-merged.example.test/v1",
      "openai-chat",
      "sk-port-merged",
      "port-model",
      "", // keep the latest on-disk port, which changes during setup
      "n",
      "n", // Claude Code
      "y", // Codex inject
      "n", // Codex shim
    ];
    let injectedConcurrentWrite = false;
    const prompt: InitPrompt = {
      async ask(question: string) {
        if (!injectedConcurrentWrite && question.includes("Proxy port")) {
          injectedConcurrentWrite = true;
          const onDisk = loadConfig();
          onDisk.port = 11000;
          saveConfig(onDisk);
        }
        return answers.shift() ?? "";
      },
      async askSecret() {
        return answers.shift() ?? "";
      },
      close() {
        return;
      },
    };

    let injectedPort: number | undefined;
    await runInit(["--skip-test"], {
      prompt,
      injectCodex: async (port) => {
        injectedPort = port;
        return { success: true, message: "injected" };
      },
    });

    expect(loadConfig().port).toBe(11000);
    expect(injectedPort).toBe(11000);
  });

  test("a thrown Codex injection failure warns and still reaches the default-yes shim prompt", async () => {
    writeExistingConfig();
    const customChoice = String(buildInitProviders().length + 1);
    const { prompt } = makeScriptedPrompt([
      customChoice,
      "injection-throw-prov",
      "https://inject-throw.example.test/v1",
      "openai-chat",
      "sk-inject-throw",
      "inject-throw-model",
      "",
      "n",
      "n", // Claude Code
      "y", // Codex inject
      "", // shim default: yes
    ]);

    let shimInstalls = 0;
    const io = captureStdio();
    try {
      await runInit(["--skip-test"], {
        prompt,
        injectCodex: async () => {
          throw new Error("config.toml is locked");
        },
        installShim: () => {
          shimInstalls += 1;
          return { installed: true, message: "shim installed" };
        },
      });
    } finally {
      io.restore();
    }

    expect(shimInstalls).toBe(1);
    expect(io.stdout.join("")).toContain(
      "Codex config injection skipped: config.toml is locked",
    );
    expect(io.stdout.join("")).toContain("shim installed");
  });

  test("Ctrl-C after the config save still reports setup completion for the persisted config", async () => {
    writeExistingConfig();
    const customChoice = String(buildInitProviders().length + 1);
    const answers = [
      customChoice,
      "cancel-after-save",
      "https://cancel.example.test/v1",
      "openai-chat",
      "sk-cancel",
      "cancel-model",
      "",
      "n",
    ];
    const prompt: InitPrompt = {
      async ask(question: string) {
        if (question.includes("Launch Claude Code")) {
          throw new PromptCancelledError();
        }
        return answers.shift() ?? "";
      },
      async askSecret() {
        return answers.shift() ?? "";
      },
      close() {
        return;
      },
    };

    const io = captureStdio();
    try {
      await expect(
        runInit(["--skip-test"], {
          prompt,
          exit: (code) => {
            throw new ExitSignal(code);
          },
        }),
      ).rejects.toThrow("exit(130)");
    } finally {
      io.restore();
    }

    expect(loadConfig().providers["cancel-after-save"]).toBeDefined();
    const out = io.stdout.join("");
    expect(out).toContain("Setup complete!");
    expect(out).toContain("Optional post-setup wiring cancelled.");
    expect(out).not.toContain("\nSetup cancelled.");
  });

  test("runInit syncs provider updates live via POST /api/providers when a proxy is running", async () => {
    writeExistingConfig();
    const customChoice = String(buildInitProviders().length + 1);
    const { prompt } = makeScriptedPrompt([
      customChoice,
      "live-prov",
      "https://live.example.test/v1",
      "openai-chat",
      "sk-live-secret",
      "live-model",
      "", // keep existing port (10999)
      "y", // set as defaultProvider
      "n", // Claude Code
      "n", // Codex inject
      "n", // Codex shim
    ]);

    const requests: {
      path: string;
      method?: string;
      body?: Record<string, unknown>;
      baseUrl?: string;
    }[] = [];
    const io = captureStdio();
    try {
      await runInit(["--skip-test"], {
        prompt,
        findLiveProxy: async () => ({
          pid: 4242,
          port: 10999,
          hostname: "127.0.0.1",
          source: "runtime",
        }),
        runtimeRequest: async (path, init, deps) => {
          requests.push({
            path,
            method: init?.method,
            body:
              typeof init?.body === "string"
                ? (JSON.parse(init.body) as Record<string, unknown>)
                : undefined,
            baseUrl: deps?.baseUrl,
          });
          return { success: true, name: "live-prov" };
        },
      });
    } finally {
      io.restore();
    }

    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual({
      path: "/api/providers",
      method: "POST",
      baseUrl: "http://127.0.0.1:10999",
      body: {
        name: "live-prov",
        provider: {
          adapter: "openai-chat",
          baseUrl: "https://live.example.test/v1",
          apiKey: "sk-live-secret",
          defaultModel: "live-model",
        },
        setDefault: true,
      },
    });
    // Disk was NOT overwritten by runInit when the live proxy accepted the mutation
    expect(loadConfig().providers["live-prov"]).toBeUndefined();

    const out = io.stdout.join("");
    expect(out).toContain("synced live to running proxy on port 10999");
    expect(out).toContain(
      'Running proxy on port 10999 loaded "live-prov" live.',
    );
    expect(io.stderr.join("")).not.toContain("Restart it");
  });

  test("runInit never posts provider credentials to a configured-port listener without a verified pid", async () => {
    writeExistingConfig();
    const customChoice = String(buildInitProviders().length + 1);
    const { prompt } = makeScriptedPrompt([
      customChoice,
      "fake-proxy-prov",
      "https://fake-proxy.example.test/v1",
      "openai-chat",
      "sk-fake-proxy-secret",
      "fake-proxy-model",
      "", // keep existing port (10999)
      "n",
      "n",
      "n",
      "n",
    ]);

    let apiCalls = 0;
    const io = captureStdio();
    try {
      await runInit(["--skip-test"], {
        prompt,
        findLiveProxy: async () => ({
          pid: null,
          port: 10999,
          hostname: "127.0.0.1",
          source: "config",
        }),
        runtimeRequest: async () => {
          apiCalls += 1;
          return { success: true };
        },
      });
    } finally {
      io.restore();
    }

    expect(apiCalls).toBe(0);
    expect(loadConfig().providers["fake-proxy-prov"]?.apiKey).toBe(
      "sk-fake-proxy-secret",
    );
    expect(io.stderr.join("")).toContain("ocx restart");
  });

  test("runInit falls back to disk save with restart warning on --reset, port change, or API failure when a proxy is running", async () => {
    const customChoice = String(buildInitProviders().length + 1);
    const liveProxy = {
      pid: 4242,
      port: 10999,
      hostname: "127.0.0.1",
      source: "runtime" as const,
    };

    // 1) --reset skips live API, backs up, writes disk, and warns to restart
    writeExistingConfig();
    let apiCalls = 0;
    const resetPrompt = makeScriptedPrompt([
      "y", // confirm reset
      customChoice,
      "reset-prov",
      "https://reset.example.test/v1",
      "openai-chat",
      "sk-reset",
      "reset-model",
      "10999",
      "n",
      "n",
      "n",
    ]);
    const ioReset = captureStdio();
    try {
      await runInit(["--reset", "--skip-test"], {
        prompt: resetPrompt.prompt,
        findLiveProxy: async () => liveProxy,
        runtimeRequest: async () => {
          apiCalls += 1;
          return { success: true };
        },
      });
    } finally {
      ioReset.restore();
    }
    expect(apiCalls).toBe(0);
    expect(Object.keys(loadConfig().providers)).toEqual(["reset-prov"]);
    expect(ioReset.stderr.join("")).toContain("10999");
    expect(ioReset.stderr.join("")).toContain("ocx restart");
    expect(ioReset.stdout.join("")).toContain(
      "Restart the running proxy on port 10999",
    );

    // 2) Port change skips live API, writes disk, and warns to restart
    writeExistingConfig();
    const portChangePrompt = makeScriptedPrompt([
      customChoice,
      "port-change-prov",
      "https://port.example.test/v1",
      "openai-chat",
      "sk-port",
      "port-model",
      "10555", // changed from 10999
      "n",
      "n",
      "n",
      "n",
    ]);
    const ioPort = captureStdio();
    try {
      await runInit(["--skip-test"], {
        prompt: portChangePrompt.prompt,
        findLiveProxy: async () => liveProxy,
        runtimeRequest: async () => {
          apiCalls += 1;
          return { success: true };
        },
      });
    } finally {
      ioPort.restore();
    }
    expect(apiCalls).toBe(0);
    expect(loadConfig().port).toBe(10555);
    expect(loadConfig().providers["port-change-prov"]).toBeDefined();
    expect(ioPort.stderr.join("")).toContain("10999");
    expect(ioPort.stderr.join("")).toContain("ocx restart");

    // 3) Management API failure falls back to disk save with error + restart warning
    writeExistingConfig();
    const failPrompt = makeScriptedPrompt([
      customChoice,
      "fallback-prov",
      "https://fallback.example.test/v1",
      "openai-chat",
      "sk-fallback",
      "fallback-model",
      "", // keep port 10999
      "n", // keep defaultProvider
      "n",
      "n",
      "n",
    ]);
    const ioFail = captureStdio();
    try {
      await runInit(["--skip-test"], {
        prompt: failPrompt.prompt,
        findLiveProxy: async () => liveProxy,
        runtimeRequest: async () => {
          apiCalls += 1;
          throw new Error("destination rejected by SSRF policy");
        },
      });
    } finally {
      ioFail.restore();
    }
    expect(apiCalls).toBe(1);
    expect(loadConfig().providers["fallback-prov"]?.apiKey).toBe("sk-fallback");
    expect(ioFail.stderr.join("")).toContain(
      "destination rejected by SSRF policy",
    );
    expect(ioFail.stderr.join("")).toContain("10999");
    expect(ioFail.stderr.join("")).toContain("ocx restart");
  });

  test("runInit saves offline and prints ocx start when no live proxy responds", async () => {
    writeExistingConfig();
    const customChoice = String(buildInitProviders().length + 1);
    const { prompt } = makeScriptedPrompt([
      customChoice,
      "offline-prov",
      "https://offline.example.test/v1",
      "openai-chat",
      "sk-offline",
      "offline-model",
      "",
      "n",
      "n",
      "n",
      "n",
    ]);
    let apiCalls = 0;
    const io = captureStdio();
    try {
      await runInit(["--skip-test"], {
        prompt,
        findLiveProxy: async () => null,
        runtimeRequest: async () => {
          apiCalls += 1;
          return { success: true };
        },
      });
    } finally {
      io.restore();
    }
    expect(apiCalls).toBe(0);
    expect(loadConfig().providers["offline-prov"]?.apiKey).toBe("sk-offline");
    expect(io.stdout.join("")).toContain("Run 'ocx start'");
    expect(io.stderr.join("")).not.toContain("ocx restart");
  });
});
