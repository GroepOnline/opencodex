import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readConfigDiagnostics,
  validateConfigCandidate,
} from "../src/config/diagnostics";
import { getDefaultConfig } from "../src/config/paths";
import { VIDEO_GEN_TOOL_NAME } from "../src/images";
import { UPSTREAM_SUCCESS_BODY_MAX_BYTES } from "../src/lib/bounded-body";
import { sessionCookie } from "../src/server/oidc/error-page";
import type { RequestLogContext } from "../src/server/request-log";
import { handlePassthroughJsonResponse } from "../src/server/responses/passthrough-stream";
import {
  dispatchSidecarBridges,
  prepareMediaBridgeTools,
} from "../src/server/responses/sidecar-bridges";
import type { OcxConfig, OcxParsedRequest } from "../src/types";

const prevRedirectUri = Bun.env.OIDC_REDIRECT_URI;
const prevOpencodexHome = process.env.OPENCODEX_HOME;

afterEach(() => {
  if (prevRedirectUri === undefined) delete Bun.env.OIDC_REDIRECT_URI;
  else Bun.env.OIDC_REDIRECT_URI = prevRedirectUri;
  if (prevOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = prevOpencodexHome;
});

describe("PR #507 review regression tests", () => {
  test("handlePassthroughJsonResponse returns fixed generic 502 without leaking internal error.message (CWE-209)", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    const totalChunks = UPSTREAM_SUCCESS_BODY_MAX_BYTES / chunk.byteLength + 4;
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= totalChunks) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    const upstreamResponse = new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const logCtx: RequestLogContext = { model: "gpt-5", provider: "openai" };
    const res = await handlePassthroughJsonResponse({
      upstreamResponse,
      upstream: new AbortController(),
      headers: new Headers({ "content-type": "application/json" }),
      logCtx,
      imageGenCallAliases: new Map(),
    });
    expect(res.status).toBe(502);
    const payload = (await res.json()) as {
      error?: { message?: string; type?: string };
    };
    expect(payload.error?.message).toBe(
      `Upstream response body exceeded ${UPSTREAM_SUCCESS_BODY_MAX_BYTES} byte limit`,
    );
  });

  test("sessionCookie enforces Secure on non-loopback HTTP and HTTPS, omitting only on explicit loopback HTTP (CWE-614)", () => {
    delete Bun.env.OIDC_REDIRECT_URI;

    const nonLoopbackHttp = new Request(
      "http://app.example.com/oauth/callback",
      {
        headers: { Host: "app.example.com" },
      },
    );
    expect(sessionCookie(nonLoopbackHttp, "tok", 60)).toContain("; Secure");

    const httpsReq = new Request("https://app.example.com/oauth/callback");
    expect(sessionCookie(httpsReq, "tok", 60)).toContain("; Secure");

    const loopbackHttp = new Request("http://127.0.0.1:8080/oauth/callback", {
      headers: { Host: "127.0.0.1:8080" },
    });
    expect(sessionCookie(loopbackHttp, "tok", 60)).not.toContain("; Secure");

    Bun.env.OIDC_REDIRECT_URI = "https://app.example.com/oauth/callback";
    expect(sessionCookie(loopbackHttp, "tok", 60)).toContain("; Secure");
  });

  test("prepareMediaBridgeTools remaps video tool_choice name and allowedTools to VIDEO_GEN_TOOL_NAME", () => {
    const parsed = {
      modelId: "gpt-5",
      stream: true,
      context: {
        messages: [],
        tools: [
          {
            name: "custom_video",
            description: "video",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
      options: {
        toolChoice: { name: "custom_video" },
      },
    } as unknown as OcxParsedRequest;

    const vidPlan = {
      toolNames: new Set(["custom_video"]),
      timeoutMs: 30_000,
    } as unknown as Parameters<typeof prepareMediaBridgeTools>[2];

    prepareMediaBridgeTools(parsed, undefined, vidPlan);
    expect(parsed.options.toolChoice).toEqual({
      name: VIDEO_GEN_TOOL_NAME,
    });

    parsed.options.toolChoice = {
      mode: "auto",
      allowedTools: ["video_generation", "custom_video", "other_tool"],
    };
    prepareMediaBridgeTools(parsed, undefined, vidPlan);
    expect(
      (parsed.options.toolChoice as { allowedTools: string[] }).allowedTools,
    ).toEqual([VIDEO_GEN_TOOL_NAME, "other_tool"]);
  });

  test("dispatchSidecarBridges returns 400 for non-streaming video-only requests", async () => {
    const config: OcxConfig = {
      ...getDefaultConfig(),
      images: {
        videoBridgeEnabled: true,
      },
      providers: {
        ...getDefaultConfig().providers,
        xai: {
          adapter: "openai-chat",
          baseUrl: "https://api.x.ai/v1",
          apiKey: "xai-test-key",
          models: ["grok-3"],
        },
      },
    };
    const parsed = {
      modelId: "grok-3",
      stream: false,
      context: {
        messages: [{ role: "user", content: "generate a video" }],
        tools: [
          {
            name: "video_generation",
            videoGeneration: true,
            description: "video",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
      options: {},
    } as unknown as OcxParsedRequest;

    const res = await dispatchSidecarBridges({
      config,
      persistConfig: config,
      route: {
        providerName: "xai",
        modelId: "grok-3",
        provider: config.providers.xai!,
      },
      parsed,
      adapter: { name: "openai-chat" } as never,
      logCtx: { model: "grok-3", provider: "xai" },
      options: {},
      selectedForwardHeaders: new Headers(),
      routedCompaction: false,
      persistHardCap: async () => undefined,
      continuationStateForResponse: () => undefined,
    });
    expect(res).not.toBeNull();
    expect(res?.status).toBe(400);
    expect(await res?.text()).toContain("video bridge requires stream=true");
  });

  test("validateConfigCandidate rejects syncCodexSubagentDefaults without valid injectionModel/injectionEffort", () => {
    const base = getDefaultConfig();

    const missingModel = validateConfigCandidate({
      ...base,
      syncCodexSubagentDefaults: true,
      injectionModel: "   ",
    });
    expect(missingModel.ok).toBe(false);
    if (!missingModel.ok) {
      expect(missingModel.error).toContain("syncCodexSubagentDefaults");
    }

    const badEffort = validateConfigCandidate({
      ...base,
      syncCodexSubagentDefaults: true,
      injectionModel: "openai/gpt-5",
      injectionEffort: "invalid-effort",
    });
    expect(badEffort.ok).toBe(false);
    if (!badEffort.ok) {
      expect(badEffort.error).toContain("injectionEffort");
    }

    const valid = validateConfigCandidate({
      ...base,
      syncCodexSubagentDefaults: true,
      injectionModel: "openai/gpt-5",
      injectionEffort: "high",
    });
    expect(valid.ok).toBe(true);
  });

  test("readConfigDiagnostics reports retryResult errors remaining after defaults merge", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "ocx-diag-retry-"));
    try {
      process.env.OPENCODEX_HOME = tmpDir;
      // Omit required default fields (fixed by mergeConfigDefaults) while setting an invalid port.
      writeFileSync(
        join(tmpDir, "config.json"),
        JSON.stringify({ port: "not-a-number" }),
        "utf8",
      );
      const diag = readConfigDiagnostics();
      expect(diag.source).toBe("fallback");
      expect(diag.error).toContain("port");
      expect(diag.error).not.toContain("defaultProvider");
      expect(diag.error).not.toContain("providers:");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
