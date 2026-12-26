import {
  CliUsageError,
  printData,
  rejectArgs,
  runCliAction,
  runtimeRequest,
  takeFlag,
  takeOption,
  type RuntimeApiDeps,
} from "./runtime-api";

const USAGE = `Usage:
  ocx access key [list] [--json]
  ocx access key create [name] [--models <m1,m2>] [--expires-at <iso>] [--budget-usd <amount>] [--rpm-limit <rpm>] [--json]
  ocx access key update <id> [--name <name>] [--models <m1,m2|none>] [--expires-at <iso|none>] [--budget-usd <amount|none>] [--rpm-limit <rpm|none>] [--json]
  ocx access key remove <id> --yes [--json]
  ocx access endpoints [--json]
  ocx access models [--json]
  ocx access test <model> [--protocol <chat|responses|messages>] [--json]`;

function parsePolicyFlags(
  args: string[],
  allowClear: boolean,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  const modelsRaw = takeOption(args, "--models");
  if (modelsRaw !== undefined) {
    const trimmed = modelsRaw.trim();
    if (trimmed.toLowerCase() === "none") {
      if (!allowClear) {
        throw new CliUsageError(
          "--models none is only supported with `ocx access key update`",
          USAGE,
        );
      }
      payload.allowedModels = null;
    } else if (allowClear && trimmed === "") {
      payload.allowedModels = null;
    } else {
      const models = trimmed.split(",").map((m) => m.trim());
      if (models.some((m) => m.length === 0)) {
        throw new CliUsageError(
          "--models must be a comma-separated list of non-empty model IDs",
          USAGE,
        );
      }
      payload.allowedModels = models;
    }
  }
  const expiresRaw = takeOption(args, "--expires-at");
  if (expiresRaw !== undefined) {
    const trimmed = expiresRaw.trim();
    if (trimmed.toLowerCase() === "none") {
      if (!allowClear) {
        throw new CliUsageError(
          "--expires-at none is only supported with `ocx access key update`",
          USAGE,
        );
      }
      payload.expiresAt = null;
    } else if (allowClear && trimmed === "") {
      payload.expiresAt = null;
    } else {
      if (!trimmed || Number.isNaN(Date.parse(trimmed))) {
        throw new CliUsageError(
          "--expires-at must be a valid ISO-8601 timestamp",
          USAGE,
        );
      }
      payload.expiresAt = trimmed;
    }
  }
  const budgetRaw = takeOption(args, "--budget-usd");
  if (budgetRaw !== undefined) {
    const trimmed = budgetRaw.trim();
    if (allowClear && (trimmed.toLowerCase() === "none" || trimmed === "")) {
      payload.budgetUsd = null;
    } else {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new CliUsageError(
          "--budget-usd must be a positive number",
          USAGE,
        );
      }
      payload.budgetUsd = parsed;
    }
  }
  const rpmRaw = takeOption(args, "--rpm-limit");
  if (rpmRaw !== undefined) {
    const trimmed = rpmRaw.trim();
    if (allowClear && (trimmed.toLowerCase() === "none" || trimmed === "")) {
      payload.rpmLimit = null;
    } else {
      const parsed = Number(trimmed);
      if (
        !Number.isFinite(parsed) ||
        !Number.isInteger(parsed) ||
        parsed <= 0
      ) {
        throw new CliUsageError(
          "--rpm-limit must be a positive integer",
          USAGE,
        );
      }
      payload.rpmLimit = parsed;
    }
  }
  return payload;
}

function formatKeyPolicySummary(entry: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(entry.allowedModels) && entry.allowedModels.length > 0) {
    parts.push(`models=${entry.allowedModels.join(",")}`);
  }
  if (typeof entry.budgetUsd === "number") {
    const spent = typeof entry.spentUsd === "number" ? entry.spentUsd : 0;
    parts.push(`budget=$${spent.toFixed(2)}/$${entry.budgetUsd.toFixed(2)}`);
  }
  if (typeof entry.rpmLimit === "number") {
    parts.push(`rpm=${entry.rpmLimit}`);
  }
  if (typeof entry.expiresAt === "string") {
    parts.push(`expires=${entry.expiresAt}`);
  }
  return parts.length > 0 ? `  [${parts.join(" ")}]` : "";
}

async function key(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const action = (args.shift() ?? "list").toLowerCase();
  const wantsJson = takeFlag(args, "--json");
  if (action === "list") {
    rejectArgs(args, USAGE);
    const result = await runtimeRequest<Record<string, unknown>>(
      "/api/keys",
      {},
      deps,
    );
    const keys = Array.isArray(result.keys)
      ? (result.keys as Record<string, unknown>[])
      : [];
    printData(
      result,
      wantsJson,
      keys.length
        ? keys.map(
            (entry) =>
              `${String(entry.id)}  ${String(entry.name)}  ${String(entry.prefix ?? "")}${formatKeyPolicySummary(entry)}`,
          )
        : ["No API access keys configured."],
    );
    return;
  }
  if (action === "create") {
    const policy = parsePolicyFlags(args, false);
    const name = args.shift() ?? "default";
    rejectArgs(args, USAGE);
    const result = await runtimeRequest<Record<string, unknown>>(
      "/api/keys",
      {
        method: "POST",
        body: JSON.stringify({ name, ...policy }),
      },
      deps,
    );
    // The plaintext key is returned once. Keep text output explicit so callers know to store it.
    printData(result, wantsJson, [
      `Created API key ${String(result.name ?? name)} (${String(result.id ?? "")}).`,
      `Key (shown once): ${String(result.key ?? "")}`,
    ]);
    return;
  }
  if (action === "update") {
    const policy = parsePolicyFlags(args, true);
    const nameOpt = takeOption(args, "--name");
    const id = args.shift();
    if (!id) throw new CliUsageError("key id is required", USAGE);
    if (nameOpt !== undefined) {
      if (!nameOpt.trim())
        throw new CliUsageError("--name must be non-empty", USAGE);
      policy.name = nameOpt.trim();
    }
    rejectArgs(args, USAGE);
    if (Object.keys(policy).length === 0) {
      throw new CliUsageError(
        "at least one update flag (--name, --models, --expires-at, --budget-usd, --rpm-limit) is required",
        USAGE,
      );
    }
    const result = await runtimeRequest<Record<string, unknown>>(
      `/api/keys/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(policy),
      },
      deps,
    );
    printData(result, wantsJson, [
      `Updated API key ${String(result.name ?? id)} (${String(result.id ?? id)})${formatKeyPolicySummary(result)}.`,
    ]);
    return;
  }
  if (action === "remove" || action === "delete") {
    const id = args.shift();
    const yes = takeFlag(args, "--yes");
    if (!id) throw new CliUsageError("key id is required", USAGE);
    if (!yes) throw new CliUsageError("remove requires --yes", USAGE);
    rejectArgs(args, USAGE);
    const result = await runtimeRequest(
      "/api/keys",
      { method: "DELETE", body: JSON.stringify({ id }) },
      deps,
    );
    printData(result, wantsJson, [`Removed API key ${id}.`]);
    return;
  }
  throw new CliUsageError(`unknown key command ${action}`, USAGE);
}

async function endpoints(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  rejectArgs(args, USAGE);
  const result = await runtimeRequest<Record<string, unknown>>(
    "/api/keys",
    {},
    deps,
  );
  const view = Object.fromEntries(
    Object.entries(result).filter(
      ([key]) =>
        key.endsWith("Endpoint") || key === "baseUrl" || key === "endpoint",
    ),
  );
  printData(
    view,
    wantsJson,
    Object.entries(view).map(([name, value]) => `${name}: ${String(value)}`),
  );
}

async function models(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  rejectArgs(args, USAGE);
  const result = await runtimeRequest<Record<string, unknown>>(
    "/v1/models",
    {},
    deps,
  );
  const rows = Array.isArray(result.data)
    ? (result.data as Record<string, unknown>[])
    : [];
  printData(
    result,
    wantsJson,
    rows.map((row) =>
      `${String(row.id)}  ${String(row.owned_by ?? "")}`.trimEnd(),
    ),
  );
}

async function testModel(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const model = args.shift();
  const wantsJson = takeFlag(args, "--json");
  const protocol = takeOption(args, "--protocol") ?? "chat";
  if (!model) throw new CliUsageError("model is required", USAGE);
  if (
    !(["chat", "responses", "messages"] as const).includes(
      protocol as "chat" | "responses" | "messages",
    )
  ) {
    throw new CliUsageError(
      "--protocol must be chat, responses, or messages",
      USAGE,
    );
  }
  rejectArgs(args, USAGE);
  const request =
    protocol === "responses"
      ? {
          path: "/v1/responses",
          body: { model, input: "Reply with OK.", max_output_tokens: 16 },
        }
      : protocol === "messages"
        ? {
            path: "/v1/messages",
            body: {
              model,
              messages: [{ role: "user", content: "Reply with OK." }],
              max_tokens: 16,
            },
          }
        : {
            path: "/v1/chat/completions",
            body: {
              model,
              messages: [{ role: "user", content: "Reply with OK." }],
              max_tokens: 16,
              stream: false,
            },
          };
  const result = await runtimeRequest(
    request.path,
    { method: "POST", body: JSON.stringify(request.body) },
    deps,
  );
  printData(result, wantsJson, [`${model}: ${protocol} request succeeded.`]);
}

export async function handleAccessCommand(
  argv: string[],
  deps: RuntimeApiDeps = {},
): Promise<number> {
  return runCliAction(async () => {
    const [sub = "key", ...rest] = argv;
    if (sub === "key" || sub === "keys") await key(rest, deps);
    else if (sub === "endpoints") await endpoints(rest, deps);
    else if (sub === "models") await models(rest, deps);
    else if (sub === "test") await testModel(rest, deps);
    else throw new CliUsageError(`unknown access command ${sub}`, USAGE);
  });
}

export const ACCESS_USAGE = USAGE;
