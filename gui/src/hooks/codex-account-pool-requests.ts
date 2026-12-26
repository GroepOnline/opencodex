import { readInsufficientRoleError } from "../fetch-json";

export async function codexPoolRequestError(response: Response): Promise<{
  readonly ok: false;
  readonly reason: "request";
  readonly error?: string;
}> {
  const roleErr = await readInsufficientRoleError(response);
  return {
    ok: false,
    reason: "request",
    ...(roleErr ? { error: roleErr.message } : {}),
  } as const;
}
