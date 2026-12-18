import { OAuthCallbackFlow } from "./callback-server";
import { readOAuthErrorDetail } from "./http-errors";
import type { OAuthController, OAuthCredentials } from "./types";
import { generatePKCE } from "./pkce";
import {
  expiryWithSkew,
  optionalRefreshToken,
  requireAccessToken,
  requireExpiresInSeconds,
} from "./token-response";

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const AUTH_URL = "https://auth.openai.com/oauth/authorize";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const SCOPE =
  "openid profile email offline_access api.connectors.read api.connectors.invoke";
const CALLBACK_PORT = 1455;
const CALLBACK_PATH = "/auth/callback";
const ORIGINATOR = "opencodex";
const TOKEN_REQUEST_TIMEOUT_MS = 30_000;

export function decodeJwtPayload(
  token: string,
): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    return JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    ) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export function extractAccountId(
  idToken?: string,
  accessToken?: string,
): string | undefined {
  for (const token of [idToken, accessToken]) {
    if (!token) continue;
    const payload = decodeJwtPayload(token);
    if (!payload) continue;
    if (typeof payload.chatgpt_account_id === "string")
      return payload.chatgpt_account_id;
    const ns = payload["https://api.openai.com/auth"];
    if (
      ns &&
      typeof ns === "object" &&
      typeof (ns as Record<string, unknown>).chatgpt_account_id === "string"
    ) {
      return (ns as Record<string, unknown>).chatgpt_account_id as string;
    }
    const orgs = payload.organizations;
    if (Array.isArray(orgs) && orgs[0] && typeof orgs[0].id === "string")
      return orgs[0].id as string;
  }
  return undefined;
}

export function extractEmail(
  idToken?: string,
  accessToken?: string,
): string | undefined {
  for (const token of [idToken, accessToken]) {
    if (!token) continue;
    const payload = decodeJwtPayload(token);
    if (!payload) continue;
    if (typeof payload.email === "string") return payload.email.toLowerCase();
  }
  return undefined;
}

function credsFromToken(
  data: Record<string, unknown>,
  refreshFallback?: string,
): OAuthCredentials {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("ChatGPT OAuth returned an unexpected response shape");
  }
  const idToken = typeof data.id_token === "string" ? data.id_token : undefined;
  const accessToken = requireAccessToken("ChatGPT", data.access_token);
  const expiresInSeconds = requireExpiresInSeconds(
    "ChatGPT",
    data.expires_in,
    3600,
  );
  return {
    access: accessToken,
    // A refresh response may omit refresh_token (RFC 6749 §6); keep the one we presented.
    refresh: optionalRefreshToken(data.refresh_token) ?? refreshFallback ?? "",
    expires: expiryWithSkew(Date.now(), expiresInSeconds, 5 * 60 * 1000),
    accountId: extractAccountId(idToken, accessToken),
    email: extractEmail(idToken, accessToken),
  };
}

export class ChatGPTOAuthFlow extends OAuthCallbackFlow {
  #verifier = "";
  forceLogin = false;

  constructor(ctrl: OAuthController) {
    super(ctrl, {
      preferredPort: CALLBACK_PORT,
      callbackPath: CALLBACK_PATH,
      callbackHostname: "localhost",
      callbackBindHostname: "127.0.0.1",
      redirectUri: `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`,
    });
  }

  async generateAuthUrl(
    state: string,
    redirectUri: string,
  ): Promise<{ url: string; instructions?: string }> {
    const pkce = await generatePKCE();
    this.#verifier = pkce.verifier;
    const params = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: redirectUri,
      scope: SCOPE,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      state,
      codex_cli_simplified_flow: "true",
      originator: ORIGINATOR,
    });
    params.set("id_token_add_organizations", "true");
    if (this.forceLogin) params.set("prompt", "login");
    return {
      url: `${AUTH_URL}?${params}`,
      instructions: "Complete ChatGPT login in your browser.",
    };
  }

  async exchangeToken(
    code: string,
    _state: string,
    redirectUri: string,
  ): Promise<OAuthCredentials> {
    if (!this.#verifier)
      throw new Error("ChatGPT PKCE verifier not initialized");
    const resp = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: CLIENT_ID,
        code,
        redirect_uri: redirectUri,
        code_verifier: this.#verifier,
      }).toString(),
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      const errDesc = await safeErrorDescription(resp);
      throw new Error(
        `ChatGPT token exchange failed: ${resp.status} ${errDesc}`,
      );
    }
    return credsFromToken((await resp.json()) as Record<string, unknown>);
  }
}

async function safeErrorDescription(resp: Response): Promise<string> {
  return (await readOAuthErrorDetail(resp)) || `HTTP ${resp.status}`;
}

export async function loginChatGPT(
  ctrl: OAuthController,
  opts?: { forceLogin?: boolean },
): Promise<OAuthCredentials> {
  const flow = new ChatGPTOAuthFlow(ctrl);
  if (opts?.forceLogin) flow.forceLogin = true;
  return flow.login();
}

// Note: uses form-urlencoded per OAuth 2.0 spec (RFC 6749 §6).
// Codex-rs uses JSON for refresh — intentional divergence; both accepted by auth.openai.com.
export async function refreshChatGPTToken(
  refreshToken: string,
): Promise<OAuthCredentials> {
  const resp = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: CLIENT_ID,
      refresh_token: refreshToken,
    }).toString(),
    signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const errDesc = await safeErrorDescription(resp);
    throw new Error(`ChatGPT refresh failed: ${resp.status} ${errDesc}`);
  }
  return credsFromToken(
    (await resp.json()) as Record<string, unknown>,
    refreshToken,
  );
}
