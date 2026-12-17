import * as readline from "node:readline";
import { StringDecoder } from "node:string_decoder";
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { injectCodexConfig } from "../codex/inject";
import {
  classifyOpenAiTierBackup,
  getConfigPath,
  getDefaultConfig,
  hasOwnProvider,
  isValidProviderName,
  loadConfig,
  saveConfig,
} from "../config";
import { enrichProviderFromCatalog } from "../oauth/key-providers";
import {
  probeProviderConnectivity,
  type ProviderConnectivityResult,
} from "../providers/connectivity";
import { deriveInitProviders } from "../providers/derive";
import type { OcxConfig, OcxProviderConfig } from "../types";
import {
  CliUsageError,
  PromptCancelledError,
  promptSecret,
  type CliStdin,
  type CliStdout,
} from "./runtime-api";

export interface InitPrompt {
  ask(question: string): Promise<string>;
  askSecret(question: string): Promise<string>;
  close(): void;
}

export interface InitOptions {
  reset: boolean;
  skipTest: boolean;
}

export interface InitDeps {
  prompt?: InitPrompt;
  stdin?: CliStdin;
  stdout?: CliStdout;
  probeConnectivity?: (
    name: string,
    provider: OcxProviderConfig,
  ) => Promise<ProviderConnectivityResult>;
  exit?: (code: number) => never;
  runClaude?: () => Promise<number>;
  injectCodex?: (
    port: number,
    config: OcxConfig,
  ) => Promise<{ success: boolean; message: string }>;
  installShim?: () => { installed: boolean; message: string };
}

const INIT_USAGE = "Usage: ocx init [--reset] [--skip-test]";

function writeLine(message: string): void {
  process.stdout.write(`${message}\n`);
}

function writeErrorLine(message: string): void {
  process.stderr.write(`${message}\n`);
}

function confirmsDefaultYes(answer: string): boolean {
  const normalized = answer.trim().toLowerCase();
  return normalized === "" || normalized === "y" || normalized === "yes";
}

export function parseInitArgs(argv: string[]): InitOptions {
  let reset = false;
  let skipTest = false;
  for (const arg of argv) {
    if (arg === "--reset") {
      reset = true;
    } else if (arg === "--skip-test") {
      skipTest = true;
    } else {
      throw new CliUsageError(`Unknown option for init: ${arg}`, INIT_USAGE);
    }
  }
  return { reset, skipTest };
}

function isConfirmed(answer: string): boolean {
  const normalized = answer.trim().toLowerCase();
  return normalized === "y" || normalized === "yes";
}

function parsePortInput(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (!/^\d+$/.test(trimmed)) {
    writeErrorLine(
      `⚠️  Invalid port "${trimmed}" (must be 1–65535). Using ${fallback}.`,
    );
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < 1 || parsed > 65535) {
    writeErrorLine(
      `⚠️  Invalid port "${trimmed}" (must be 1–65535). Using ${fallback}.`,
    );
    return fallback;
  }
  return parsed;
}

function createPipedPrompt(stdin: CliStdin, stdout: CliStdout): InitPrompt {
  const queue: string[] = [];
  const waiters: Array<{
    resolve: (line: string) => void;
    reject: (error: Error) => void;
  }> = [];
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let pendingCr = false;
  let ended = stdin.readableEnded === true;
  let streamError: Error | null = null;

  const flush = () => {
    while (waiters.length > 0) {
      if (queue.length > 0) {
        waiters.shift()!.resolve(queue.shift()!);
      } else if (streamError) {
        waiters.shift()!.reject(streamError);
      } else if (ended) {
        waiters.shift()!.resolve("");
      } else {
        break;
      }
    }
  };

  const acceptText = (text: string) => {
    if (!text) return;
    let incoming = text;
    if (pendingCr) {
      pendingCr = false;
      if (incoming.startsWith("\n")) {
        incoming = incoming.slice(1);
      }
    }
    buffer += incoming;
    let idx = buffer.search(/\r\n|\r|\n/);
    while (idx >= 0) {
      queue.push(buffer.slice(0, idx));
      if (buffer[idx] === "\r" && buffer[idx + 1] === "\n") {
        buffer = buffer.slice(idx + 2);
      } else {
        const atEndWithCr = buffer[idx] === "\r" && idx === buffer.length - 1;
        buffer = buffer.slice(idx + 1);
        if (atEndWithCr) {
          pendingCr = true;
        }
      }
      idx = buffer.search(/\r\n|\r|\n/);
    }
    flush();
  };

  const onData = (chunk: unknown) => {
    acceptText(
      Buffer.isBuffer(chunk)
        ? decoder.write(chunk)
        : decoder.end() + String(chunk),
    );
  };

  const onEnd = () => {
    acceptText(decoder.end());
    if (buffer.length > 0) {
      queue.push(buffer);
      buffer = "";
    }
    ended = true;
    flush();
  };

  const onError = (error: unknown) => {
    streamError = error instanceof Error ? error : new Error(String(error));
    ended = true;
    flush();
  };

  if (!ended) {
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
    stdin.resume?.();
  }

  const nextLine = (question: string): Promise<string> => {
    if (question) stdout.write(question);
    if (queue.length > 0) return Promise.resolve(queue.shift()!);
    if (streamError) return Promise.reject(streamError);
    if (ended) return Promise.resolve("");
    return new Promise<string>((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  };

  return {
    ask: nextLine,
    askSecret: nextLine,
    close() {
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      stdin.removeListener("error", onError);
    },
  };
}

export function createPrompt(
  stdin: CliStdin = process.stdin,
  stdout: CliStdout = process.stdout,
): InitPrompt {
  if (stdin.isTTY !== true) {
    return createPipedPrompt(stdin, stdout);
  }

  return {
    ask(question: string): Promise<string> {
      const rl = readline.createInterface({ input: stdin, output: stdout });
      return new Promise<string>((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          rl.removeListener("SIGINT", onSigint);
          rl.close();
          fn();
        };
        const onSigint = () => {
          stdout.write("\n");
          finish(() => reject(new PromptCancelledError()));
        };
        rl.on("SIGINT", onSigint);
        rl.question(question, (answer) => {
          finish(() => resolve(answer));
        });
      });
    },
    askSecret(question: string): Promise<string> {
      return promptSecret(question, { stdin, stdout });
    },
    close() {
      // Each TTY prompt cleans up its own interface/raw-mode state in finally.
    },
  };
}

type InitKind = "forward" | "oauth" | "key" | "local";
export interface InitProvider {
  id: string;
  label: string;
  adapter: string;
  baseUrl: string;
  kind: InitKind;
  dashboardUrl?: string;
  defaultModel?: string;
}

/**
 * The full CLI provider menu, derived from the canonical provider registry so `ocx init`,
 * the GUI picker, key-login catalog, OAuth seeds, and metadata aliases cannot drift.
 */
export function buildInitProviders(): InitProvider[] {
  return deriveInitProviders();
}

const KIND_HEADING: Record<InitKind, string> = {
  forward: "ChatGPT login",
  oauth: "Account login (OAuth — then run: ocx login <id>)",
  key: "API key (paste a key from the provider's dashboard)",
  local: "Local servers (usually no key)",
};

function printMenu(providers: InitProvider[]): void {
  writeLine("Choose a provider to configure (you can add more later):");
  let lastKind: InitKind | null = null;
  providers.forEach((p, i) => {
    if (p.kind !== lastKind) {
      writeLine(`\n  ${KIND_HEADING[p.kind]}:`);
      lastKind = p.kind;
    }
    writeLine(`   ${String(i + 1).padStart(2)}. ${p.label}`);
  });
  writeLine(`\n   ${providers.length + 1}. custom (enter URL manually)`);
}

const envKeyFor = (id: string) =>
  `${id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;

/** Create a collision-safe `.bak` copy of an existing config before `--reset` overwrites it. */
export function createConfigBackup(configPath = getConfigPath()): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const backupPath = `${configPath}.${Date.now()}${attempt ? `-${attempt}` : ""}.bak`;
    try {
      copyFileSync(configPath, backupPath, fsConstants.COPYFILE_EXCL);
      return backupPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error(`Unable to allocate a backup file for ${configPath}`);
}

/** Post-init cleanup of `.pre-openai-tiers-v2.bak` with rollback preservation (issue #257). */
export function cleanupOpenAiTierBackupAfterInit(
  configPath = getConfigPath(),
): void {
  const backup = `${configPath}.pre-openai-tiers-v2.bak`;
  try {
    if (!existsSync(backup)) return;
    if (classifyOpenAiTierBackup(readFileSync(backup)) === "stale") {
      unlinkSync(backup);
      return;
    }
    // Publish the preserved snapshot with a no-replace copy (COPYFILE_EXCL) so a
    // destination collision (frozen/rolled-back clock, pre-created file) can never
    // silently overwrite another rollback snapshot; retry with a sequence suffix.
    for (let attempt = 0; attempt < 16; attempt++) {
      const preserved = `${configPath}.pre-openai-tiers-v1-rollback.${Date.now()}${attempt ? `-${attempt}` : ""}.bak`;
      try {
        copyFileSync(backup, preserved, fsConstants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      unlinkSync(backup);
      writeErrorLine(
        `⚠️  Kept your pre-migration config rollback snapshot at ${preserved}`,
      );
      return;
    }
  } catch {
    /* cleanup is best-effort; never block init on backup housekeeping */
  }
}

export async function runInit(
  argv: string[] = [],
  deps: InitDeps = {},
): Promise<void> {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  let options: InitOptions;
  try {
    options = parseInitArgs(argv);
  } catch (err) {
    if (err instanceof CliUsageError) {
      writeErrorLine(err.message);
      if (err.usage) writeErrorLine(err.usage);
      exit(1);
    }
    throw err;
  }

  const prompt = deps.prompt ?? createPrompt(deps.stdin, deps.stdout);
  const probe = deps.probeConnectivity ?? probeProviderConnectivity;

  try {
    writeLine("\n🔧 opencodex (ocx) setup\n");

    const configPath = getConfigPath();
    const hasExistingConfig = existsSync(configPath);
    let existingConfig: OcxConfig | null = null;

    if (hasExistingConfig && options.reset) {
      const confirmReset = await prompt.ask(
        `⚠️  --reset will replace your existing config at ${configPath} (a .bak backup will be created). Continue? [y/N]: `,
      );
      if (!isConfirmed(confirmReset)) {
        writeLine("Reset cancelled. Existing config was not modified.");
        return;
      }
    } else if (hasExistingConfig) {
      existingConfig = loadConfig();
      const existingCount = Object.keys(existingConfig.providers).length;
      writeLine(
        `ℹ️  Existing config found at ${configPath} (${existingCount} provider${existingCount === 1 ? "" : "s"}). Merging changes (use --reset to start fresh).\n`,
      );
    }

    const providers = buildInitProviders();
    printMenu(providers);

    const choice = (
      await prompt.ask("\nSelect default provider (number): ")
    ).trim();
    const lastChoice = providers.length + 1;
    const selection = Number(choice);
    if (!/^\d+$/.test(choice) || selection < 1 || selection > lastChoice) {
      throw new CliUsageError(
        `Select a provider number between 1 and ${lastChoice}.`,
        INIT_USAGE,
      );
    }
    const idx = selection - 1;

    let providerName: string;
    let providerConfig: OcxProviderConfig;
    let providerKind: InitKind | "custom";
    let oauthHint = false;
    let keyPromptHint = "API key (optional): ";
    let catalogEnvVar: string | null = null;

    if (idx >= 0 && idx < providers.length) {
      const p = providers[idx]!;
      providerName = p.id;
      providerKind = p.kind;

      if (
        existingConfig &&
        hasOwnProvider(existingConfig.providers, providerName)
      ) {
        const replaceAnswer = await prompt.ask(
          `\nProvider "${providerName}" is already configured. Replace it? [y/N]: `,
        );
        if (!isConfirmed(replaceAnswer)) {
          writeLine("Existing config left unchanged.");
          return;
        }
      }

      writeLine(`\n📡 ${p.label}`);
      writeLine(`   Base URL: ${p.baseUrl}`);

      if (p.kind === "forward") {
        providerConfig = {
          adapter: p.adapter,
          baseUrl: p.baseUrl,
          authMode: "forward",
        };
        writeLine(
          "   No API key needed — forwards your existing `codex login`.",
        );
      } else if (p.kind === "oauth") {
        providerConfig = {
          adapter: p.adapter,
          baseUrl: p.baseUrl,
          authMode: "oauth",
          ...(p.defaultModel ? { defaultModel: p.defaultModel } : {}),
        };
        oauthHint = true;
      } else {
        // key + local: collect a key (local usually blank).
        if (p.dashboardUrl) writeLine(`   🔑 Get your key: ${p.dashboardUrl}`);
        // Template URL with placeholders (e.g. Cloudflare's {account_id}) needs a resolved value.
        let baseUrl = p.baseUrl;
        if (/\{[^}]*\}/.test(baseUrl)) {
          const resolved = (
            await prompt.ask(`   Your endpoint URL (${baseUrl}): `)
          ).trim();
          if (!resolved) {
            writeErrorLine(
              "   A resolved URL is required — replace the {placeholder} with your actual value.",
            );
            exit(1);
          }
          baseUrl = resolved;
        }
        const env = envKeyFor(p.id);
        catalogEnvVar = p.kind === "key" ? env : null;
        keyPromptHint =
          p.kind === "local"
            ? "API key (usually blank — press Enter): "
            : `API key (paste, or env var $${env}): `;
        const apiKey = (await prompt.askSecret(`\n${keyPromptHint}`)).trim();
        const modelChoice = (
          await prompt.ask(
            `Default model${p.defaultModel ? ` [${p.defaultModel}]` : " (optional)"}: `,
          )
        ).trim();
        const defaultModel = modelChoice || p.defaultModel;
        providerConfig = {
          adapter: p.adapter,
          baseUrl,
          ...(p.kind === "key"
            ? { apiKey: apiKey || `\${${env}}` }
            : apiKey
              ? { apiKey }
              : {}),
          ...(defaultModel ? { defaultModel } : {}),
        };
        // Apply the catalog's models / vision classification (same enrichment as the GUI).
        enrichProviderFromCatalog(p.id, providerConfig);
      }
    } else {
      providerKind = "custom";
      providerName = (await prompt.ask("Provider name: ")).trim();
      if (!isValidProviderName(providerName)) {
        writeErrorLine(
          "Provider name must use letters, numbers, dot, underscore, or hyphen and cannot be a reserved object key.",
        );
        exit(1);
      }
      if (
        existingConfig &&
        hasOwnProvider(existingConfig.providers, providerName)
      ) {
        const replaceAnswer = await prompt.ask(
          `Provider "${providerName}" is already configured. Replace it? [y/N]: `,
        );
        if (!isConfirmed(replaceAnswer)) {
          writeLine("Existing config left unchanged.");
          return;
        }
      }
      const baseUrl = await prompt.ask(
        "Base URL (e.g. http://localhost:11434/v1): ",
      );
      const adapter =
        (await prompt.ask("Adapter [openai-chat]: ")).trim() || "openai-chat";
      const apiKey = await prompt.askSecret("API key (optional): ");
      const defaultModel = await prompt.ask("Default model: ");
      providerConfig = {
        adapter,
        baseUrl: baseUrl.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(defaultModel.trim() ? { defaultModel: defaultModel.trim() } : {}),
      };
    }

    const shouldProbe =
      !options.skipTest &&
      providerKind !== "forward" &&
      providerKind !== "oauth";
    if (shouldProbe) {
      while (true) {
        writeLine(`\n🔍 Testing connectivity to ${providerName}...`);
        const probeResult = await probe(providerName, providerConfig);
        if (probeResult.ok) {
          writeLine(
            `✅ ${probeResult.message ?? "Connected"} (${probeResult.latencyMs}ms)`,
          );
          break;
        }
        writeErrorLine(
          `⚠️  Connectivity check failed: ${probeResult.error ?? "unknown error"}`,
        );
        const action = (
          await prompt.ask(
            "Retry credentials, save anyway, or abort? [r/s/A]: ",
          )
        )
          .trim()
          .toLowerCase();
        if (action === "s" || action === "save") {
          break;
        }
        if (action === "r" || action === "retry") {
          if (providerKind === "custom") {
            const nextBaseUrl = (
              await prompt.ask(`Base URL [${providerConfig.baseUrl}]: `)
            ).trim();
            if (nextBaseUrl) providerConfig.baseUrl = nextBaseUrl;
          }
          const nextKey = (await prompt.askSecret(`\n${keyPromptHint}`)).trim();
          if (catalogEnvVar) {
            providerConfig.apiKey = nextKey || `\${${catalogEnvVar}}`;
          } else if (nextKey) {
            providerConfig.apiKey = nextKey;
          } else {
            delete providerConfig.apiKey;
          }
          continue;
        }
        writeLine("Setup aborted. Config was not modified.");
        return;
      }
    }

    const defaultPort = existingConfig ? existingConfig.port : 10100;
    const portStr = await prompt.ask(`\nProxy port [${defaultPort}]: `);
    const port = parsePortInput(portStr, defaultPort);

    let defaultProvider = providerName;
    if (
      existingConfig &&
      existingConfig.defaultProvider &&
      existingConfig.defaultProvider !== providerName
    ) {
      const changeDefault = await prompt.ask(
        `Set "${providerName}" as default provider? (current: ${existingConfig.defaultProvider}) [y/N]: `,
      );
      if (!isConfirmed(changeDefault)) {
        defaultProvider = existingConfig.defaultProvider;
      }
    }

    // Reload latest on-disk config right before saving in merge mode so concurrent
    // `ocx init` runs do not clobber each other's provider additions.
    const latestConfig =
      !options.reset && existsSync(configPath) ? loadConfig() : existingConfig;
    const mergedPort =
      latestConfig && !portStr.trim() ? latestConfig.port : port;
    const config: OcxConfig = latestConfig
      ? {
          ...latestConfig,
          port: mergedPort,
          providers: {
            ...latestConfig.providers,
            [providerName]: providerConfig,
          },
          defaultProvider,
        }
      : {
          ...getDefaultConfig(),
          port,
          providers: { [providerName]: providerConfig },
          defaultProvider,
        };

    if (options.reset && existsSync(configPath)) {
      const backupPath = createConfigBackup(configPath);
      writeLine(`📦 Backed up previous config to ${backupPath}`);
    }

    saveConfig(config);
    // Init writes a fresh config, so a stale pre-migration backup from a previous
    // installation would make the next `ocx start` crash on a stale-backup
    // collision (issue #257). But only a STALE backup (unparseable, or already a
    // post-migration v2 snapshot) may be deleted; a backup that still parses as a
    // valid pre-migration (v1) config is a user-intentional rollback point and is
    // preserved by renaming it out of the collision path (sol review 260722).
    cleanupOpenAiTierBackupAfterInit();
    writeLine(`\n✅ Config saved to ${configPath}`);
    if (oauthHint)
      writeLine(
        `🔐 Authenticate this provider with:  ocx login ${providerName}`,
      );

    // Standalone vibe proxy: Claude Code is the first-class wired client. Offer it before Codex.
    const claudeAnswer = await prompt.ask(
      "Launch Claude Code wired to this proxy? [Y/n]: ",
    );
    if (confirmsDefaultYes(claudeAnswer)) {
      try {
        const runClaude =
          deps.runClaude ??
          (async () => {
            const { cmdClaude } = await import("./claude");
            return await cmdClaude([]);
          });
        const code = await runClaude();
        writeLine(
          code === 0
            ? `✅ Claude Code launched wired to the proxy.`
            : `⚠️  Claude Code launch returned status ${code}.`,
        );
      } catch (err) {
        writeLine(
          `⚠️  Claude Code wiring skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const injectAnswer = await prompt.ask(
      "Inject into Codex config.toml? [Y/n]: ",
    );
    if (confirmsDefaultYes(injectAnswer)) {
      writeLine("Fetching available models from provider...");
      const inject = deps.injectCodex ?? injectCodexConfig;
      const result = await inject(port, config);
      writeLine(
        result.success ? `✅ ${result.message}` : `⚠️  ${result.message}`,
      );
    }

    const shimAnswer = await prompt.ask(
      "Install Codex autostart shim? [Y/n]: ",
    );
    if (confirmsDefaultYes(shimAnswer)) {
      try {
        const installShim =
          deps.installShim ??
          (async () => {
            const { installCodexShim } = await import("../codex/shim");
            return installCodexShim();
          });
        const result = await installShim();
        writeLine(
          result.installed ? `✅ ${result.message}` : `⚠️  ${result.message}`,
        );
      } catch (err) {
        writeLine(
          `⚠️  Codex autostart shim skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    writeLine(
      `\n🚀 Setup complete! Run 'ocx start' (or 'ocx claude') to start the proxy.`,
    );
  } catch (err) {
    if (err instanceof PromptCancelledError) {
      writeLine("\nSetup cancelled.");
      exit(130);
    }
    throw err;
  } finally {
    prompt.close();
  }
}
