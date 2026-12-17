import {
  CliUsageError,
  csv,
  printData,
  readSecretLine,
  rejectArgs,
  runCliAction,
  runtimeRequest,
  summaryLines,
  takeFlag,
  takeIntegerOption,
  takeOption,
  type RuntimeApiDeps,
} from "./runtime-api";

const USAGE = `Usage:
  ocx observe logs [--provider <name>] [--model <id>] [--status <code>]
      [--limit <n>] [--follow] [--json|--jsonl]
  ocx observe usage [--range <7d|30d|all>] [--surface <all|codex|claude|grok>] [--json]
  ocx observe budgets [--json]
  ocx observe budgets deliveries [--json]
  ocx observe budgets test-webhook [--webhook-url <url>] [--json]
  ocx observe budgets set [--token-daily <n|none>] [--token-weekly <n|none>]
      [--cost-daily-eur <n|none>] [--enforcement <alert|block>]
      [--webhook-url <url|none>] [--alert-actions <csv>]
      [--webhook-secret-stdin | --clear-webhook-secret] [--json]
  ocx observe storage [--json]
  ocx observe memory [--json]
  ocx observe cache [--json]
  ocx observe cache clear --yes [--json]
  ocx observe debug [--json]
  ocx observe claude-inbound [--limit <n>] [--json]
  ocx observe injection [--limit <n>] [--json]`;

type LogEntry = Record<string, unknown> & {
  id?: string | number;
  timestamp?: string;
  provider?: string;
  model?: string;
  status?: number;
};

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params))
    if (value !== undefined) search.set(key, String(value));
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}

function logRows(data: unknown): LogEntry[] {
  if (Array.isArray(data)) return data as LogEntry[];
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    for (const key of ["logs", "entries", "requests"])
      if (Array.isArray(record[key])) return record[key] as LogEntry[];
  }
  return [];
}

function formatLog(row: LogEntry): string {
  const time = String(row.timestamp ?? row.createdAt ?? "");
  const route = [row.provider, row.model].filter(Boolean).join("/");
  const status = row.status ?? row.statusCode ?? "?";
  const duration =
    row.durationMs !== undefined ? `${String(row.durationMs)}ms` : "";
  const client = [row.clientAddress, row.clientUserAgent]
    .filter(Boolean)
    .join(" ");
  return [time, String(status), route, duration, client && `[${client}]`]
    .filter(Boolean)
    .join("  ");
}

async function logs(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  const wantsJsonl = takeFlag(args, "--jsonl");
  const follow = takeFlag(args, "--follow") || takeFlag(args, "-f");
  const provider = takeOption(args, "--provider");
  const model = takeOption(args, "--model");
  const status = takeOption(args, "--status");
  const limit = takeIntegerOption(args, "--limit", { min: 1 }) ?? 200;
  rejectArgs(args, USAGE);
  if (wantsJson && wantsJsonl)
    throw new CliUsageError("--json and --jsonl cannot be combined", USAGE);
  if (follow && wantsJson)
    throw new CliUsageError("--follow uses --jsonl, not --json", USAGE);
  let seen = new Set<string>();
  do {
    const data = await runtimeRequest(
      `/api/logs${query({ provider, model, status, limit })}`,
      {},
      deps,
    );
    const rows = logRows(data);
    if (!follow && wantsJson) printData(data, true);
    else {
      for (const row of rows) {
        const key = String(
          row.id ??
            `${row.timestamp}:${row.provider}:${row.model}:${row.status}`,
        );
        if (follow && seen.has(key)) continue;
        if (wantsJsonl) console.log(JSON.stringify(row));
        else console.log(formatLog(row));
        seen.add(key);
      }
    }
    if (!follow) return;
    if (seen.size > 5_000) seen = new Set([...seen].slice(-2_500));
    await Bun.sleep(1_000);
  } while (follow);
}

async function usage(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  const range = takeOption(args, "--range") ?? "30d";
  const surface = takeOption(args, "--surface") ?? "all";
  if (!["7d", "30d", "all"].includes(range))
    throw new CliUsageError("--range must be 7d, 30d, or all", USAGE);
  if (!["all", "codex", "claude", "grok"].includes(surface))
    throw new CliUsageError(
      "--surface must be all, codex, claude, or grok",
      USAGE,
    );
  rejectArgs(args, USAGE);
  const result = await runtimeRequest(
    `/api/usage${query({ range, surface })}`,
    {},
    deps,
  );
  printData(result, wantsJson, summaryLines(result));
}

async function simple(
  path: string,
  argv: string[],
  deps: RuntimeApiDeps,
): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  const limit = takeIntegerOption(args, "--limit", { min: 1 });
  rejectArgs(args, USAGE);
  const result = await runtimeRequest(`${path}${query({ limit })}`, {}, deps);
  printData(result, wantsJson, summaryLines(result));
}

async function cache(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  if (args[0] === "clear") {
    args.shift();
    const yes = takeFlag(args, "--yes");
    rejectArgs(args, USAGE);
    if (!yes) throw new CliUsageError("cache clear requires --yes", USAGE);
    const result = await runtimeRequest(
      "/api/response-cache/clear",
      { method: "POST" },
      deps,
    );
    printData(result, wantsJson, summaryLines(result));
    return;
  }
  rejectArgs(args, USAGE);
  const result = await runtimeRequest("/api/response-cache", {}, deps);
  printData(result, wantsJson, summaryLines(result));
}

function parseOptionalNumberFlag(
  args: string[],
  flag: string,
  integerOnly: boolean,
): number | null | undefined {
  const raw = takeOption(args, flag);
  if (raw === undefined) return undefined;
  if (raw.toLowerCase() === "none") return null;
  const parsed = Number(raw.replace(/[_,]/g, ""));
  const valid = integerOnly
    ? Number.isInteger(parsed) && parsed > 0
    : Number.isFinite(parsed) && parsed > 0;
  if (!valid) {
    throw new CliUsageError(
      `${flag} must be a positive ${integerOnly ? "integer" : "number"} or none`,
      USAGE,
    );
  }
  return parsed;
}

function applyBudgetField(
  payload: Record<string, unknown>,
  key: string,
  value: number | string | null | undefined,
): void {
  if (value === undefined) return;
  if (value === null) delete payload[key];
  else payload[key] = value;
}

async function setBudgets(
  args: string[],
  wantsJson: boolean,
  deps: RuntimeApiDeps,
): Promise<void> {
  const tokenDaily = parseOptionalNumberFlag(args, "--token-daily", true);
  const tokenWeekly = parseOptionalNumberFlag(args, "--token-weekly", true);
  const costDailyEur = parseOptionalNumberFlag(args, "--cost-daily-eur", false);
  const enforcement = takeOption(args, "--enforcement");
  const webhookUrlRaw = takeOption(args, "--webhook-url");
  const alertActions = csv(takeOption(args, "--alert-actions"));
  const readSecret = takeFlag(args, "--webhook-secret-stdin");
  const clearSecret = takeFlag(args, "--clear-webhook-secret");
  rejectArgs(args, USAGE);

  if (enforcement && enforcement !== "alert" && enforcement !== "block") {
    throw new CliUsageError("--enforcement must be alert or block", USAGE);
  }
  if (readSecret && clearSecret) {
    throw new CliUsageError(
      "--webhook-secret-stdin and --clear-webhook-secret cannot be combined",
      USAGE,
    );
  }

  const current = await runtimeRequest<{ config?: Record<string, unknown> }>(
    "/api/budgets",
    {},
    deps,
  );
  const payload: Record<string, unknown> = { ...(current?.config ?? {}) };
  delete payload.hasWebhookSecret;

  applyBudgetField(payload, "tokenDaily", tokenDaily);
  applyBudgetField(payload, "tokenWeekly", tokenWeekly);
  applyBudgetField(payload, "costDailyEur", costDailyEur);
  if (enforcement) payload.enforcementMode = enforcement;
  if (webhookUrlRaw !== undefined) {
    applyBudgetField(
      payload,
      "webhookUrl",
      webhookUrlRaw.toLowerCase() === "none" ? null : webhookUrlRaw,
    );
  }
  if (alertActions !== undefined) payload.alertActions = alertActions;
  if (clearSecret) payload.clearWebhookSecret = true;
  if (readSecret) {
    payload.webhookSecret = await readSecretLine(deps, "webhook secret");
  }

  const result = await runtimeRequest(
    "/api/budgets",
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    deps,
  );
  printData(result, wantsJson, summaryLines(result));
}

async function budgets(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  const sub = args[0];

  if (sub === "deliveries") {
    args.shift();
    rejectArgs(args, USAGE);
    const result = await runtimeRequest("/api/budgets/deliveries", {}, deps);
    printData(result, wantsJson, summaryLines(result));
    return;
  }

  if (sub === "test-webhook") {
    args.shift();
    const webhookUrl = takeOption(args, "--webhook-url");
    rejectArgs(args, USAGE);
    const body = webhookUrl ? { webhookUrl } : {};
    const result = await runtimeRequest(
      "/api/budgets/test-webhook",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      deps,
    );
    printData(result, wantsJson, summaryLines(result));
    return;
  }

  if (sub === "set") {
    args.shift();
    await setBudgets(args, wantsJson, deps);
    return;
  }

  if (sub === "status") args.shift();
  rejectArgs(args, USAGE);
  const result = await runtimeRequest("/api/budgets", {}, deps);
  printData(result, wantsJson, summaryLines(result));
}

export async function handleObserveCommand(
  argv: string[],
  deps: RuntimeApiDeps = {},
): Promise<number> {
  return runCliAction(async () => {
    const [sub = "logs", ...rest] = argv;
    if (sub === "logs") await logs(rest, deps);
    else if (sub === "usage") await usage(rest, deps);
    else if (sub === "budgets") await budgets(rest, deps);
    else if (sub === "storage") await simple("/api/storage", rest, deps);
    else if (sub === "memory") await simple("/api/system/memory", rest, deps);
    else if (sub === "cache") await cache(rest, deps);
    else if (sub === "debug") await simple("/api/debug", rest, deps);
    else if (sub === "claude-inbound")
      await simple("/api/claude/inbound-debug", rest, deps);
    else if (sub === "injection")
      await simple("/api/debug/injection-logs", rest, deps);
    else throw new CliUsageError(`unknown observe command ${sub}`, USAGE);
  });
}

export const OBSERVE_USAGE = USAGE;
