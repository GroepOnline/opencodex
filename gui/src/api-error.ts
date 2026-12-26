import { readResponseErrorMessage } from "./fetch-json";

/** Prefer a structured local-management API error while keeping a translated fallback. */
export async function apiErrorMessage(
  response: Response,
  fallback: string,
): Promise<string> {
  return readResponseErrorMessage(response, fallback);
}
