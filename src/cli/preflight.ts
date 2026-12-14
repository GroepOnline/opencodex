/**
 * CLI handlers for `ocx preflight`, `ocx verify-receipt`, and `ocx preflight-mcp`.
 */
import {
  runStitchPreflight,
  startPreflightMcpServer,
  verifyReceiptManifest,
} from "../preflight";

function parseFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

export function handlePreflightCommand(args: string[]): number {
  const isJson = args.includes("--json");
  const result = runStitchPreflight({
    repoRoot: parseFlagValue(args, "--repo"),
    baseRef: parseFlagValue(args, "--base"),
    configPath: parseFlagValue(args, "--config"),
    manifestPath: parseFlagValue(args, "--manifest"),
  });

  if (isJson) {
    console.log(JSON.stringify(result, null, 2));
    return result.isOk ? 0 : 1;
  }

  if (result.isOk) {
    console.log(
      `preflight: PASS — wrote ${result.manifestPath} (${result.changedFilesCount} changed file(s), ${result.proofArtifacts.length} proof artifact(s), ${result.checks.length} check(s), skipped=0)`,
    );
    return 0;
  }

  console.error("preflight: FAILED (fail-closed):");
  for (const failure of result.failures) {
    console.error(`  - [${failure.stage}:${failure.id}] ${failure.message}`);
    if (failure.outputTail) {
      console.error(
        `    output:\n${failure.outputTail
          .split("\n")
          .map((l) => `      ${l}`)
          .join("\n")}`,
      );
    }
  }
  if (result.recoveryInstructions.length > 0) {
    console.error("\nRecovery instructions:");
    for (const step of result.recoveryInstructions) {
      console.error(`  * ${step}`);
    }
  }
  return 1;
}

export function handleVerifyReceiptCommand(args: string[]): number {
  const isJson = args.includes("--json");
  const result = verifyReceiptManifest({
    repoRoot: parseFlagValue(args, "--repo"),
    baseRef: parseFlagValue(args, "--base"),
    headRef: parseFlagValue(args, "--head"),
    manifestPath: parseFlagValue(args, "--manifest"),
  });

  if (isJson) {
    console.log(JSON.stringify(result, null, 2));
    return result.isValid ? 0 : 1;
  }

  if (result.isValid) {
    console.log(
      `verify-receipt: PASS (${result.manifestPath} verified ${result.checkedFiles} changed file(s) and ${result.checkedProofArtifacts} proof artifact(s) in ${result.durationMs}ms)`,
    );
    return 0;
  }

  console.error(
    `verify-receipt: FAIL (${result.manifestPath} failed in ${result.durationMs}ms):`,
  );
  for (const err of result.errors) {
    console.error(`  - ${err}`);
  }
  return 1;
}

export async function handlePreflightMcpCommand(): Promise<number> {
  await startPreflightMcpServer();
  return 0;
}
