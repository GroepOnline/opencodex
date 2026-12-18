import type { Server } from "bun";
import {
  formatErrorResponse,
  type ResponsesTerminalStatus,
} from "../../bridge";
import { probeResponseCache } from "../../cache/response-cache-middleware";
import {
  appendTraceResponse,
  beginTrace,
  runWithTrace,
} from "../../trace/capture";
import { enforceApiKeyModelPolicy as checkModel } from "../api-key-policy";
import { withCors } from "../auth-cors";
import { handleChatCompletions } from "../chat-completions";
import {
  handleClaudeCountTokens,
  handleClaudeMessages,
} from "../claude-messages";
import { handleImages } from "../images";
import { handleLive } from "../live";
import { responseWithDeferredRequestLog } from "../relay";
import {
  addFinalRequestLog,
  captureClientAttribution,
  httpStatusForTerminalStatus,
  nextRequestLogId,
  recordFirstOutput,
  type RequestLogContext,
} from "../request-log";
import {
  disableResponsesRequestTimeout,
  handleResponses,
  handleResponsesCompact,
} from "../responses";
import { handleSearch } from "../search";
import type { WsData } from "../ws-bridge";
import {
  admitDataPlaneRequest,
  logCacheHitRequest,
  type ServerRuntimeContext,
} from "./middleware";

async function handleResponsesCompactRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  requestServer: Server<WsData>,
): Promise<Response> {
  const { config } = ctx;
  const admitted = admitDataPlaneRequest(ctx, req, requestServer, {
    surface: "responses-http",
    authMode: "responses",
    checkDraining: true,
    budget: "openai",
  });
  if (!admitted.ok) return admitted.response;
  const deny = await checkModel(req, admitted.apiKey, "openai");
  if (deny) return withCors(deny, req, config);
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "unknown",
    provider: "unknown",
    ...(admitted.apiKey ? { apiKeyId: admitted.apiKey.id } : {}),
    ...captureClientAttribution(req, requestServer),
  };
  await beginTrace(logCtx, req);
  let response: Response;
  try {
    response = await runWithTrace(logCtx, () =>
      handleResponsesCompact(req, config, logCtx),
    );
  } catch {
    response = formatErrorResponse(
      500,
      "server_error",
      "Unexpected compact request failure",
    );
  }
  if (logCtx.trace) {
    const tracedBody = await response
      .clone()
      .text()
      .catch(() => "");
    if (tracedBody) appendTraceResponse(logCtx.trace, tracedBody);
  }
  addFinalRequestLog(
    requestId,
    start,
    logCtx,
    response.status,
    response.status === 499 ? { closeReason: "client_cancel" } : undefined,
  );
  return withCors(response, req, config);
}

async function handleImagesRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  url: URL,
  requestServer: Server<WsData>,
): Promise<Response> {
  const { config } = ctx;
  disableResponsesRequestTimeout(req, requestServer);
  const admitted = admitDataPlaneRequest(ctx, req, requestServer, {
    surface: "images",
    authMode: "api",
    checkDraining: true,
    budget: "openai",
  });
  if (!admitted.ok) return admitted.response;
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "image_gen",
    provider: "unknown",
    ...(admitted.apiKey ? { apiKeyId: admitted.apiKey.id } : {}),
    ...captureClientAttribution(req, requestServer),
  };
  const endpoint = url.pathname.endsWith("/edits")
    ? ("edits" as const)
    : ("generations" as const);
  let response: Response;
  try {
    response = await handleImages(req, config, endpoint, logCtx);
  } catch {
    response = formatErrorResponse(
      500,
      "server_error",
      "Unexpected images request failure",
    );
  }
  addFinalRequestLog(
    requestId,
    start,
    logCtx,
    response.status,
    response.status === 499 ? { closeReason: "client_cancel" } : undefined,
  );
  return withCors(response, req, config);
}

function artifactContentType(artifactPath: string): string {
  const ext = artifactPath.split(".").pop()?.toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  return "application/octet-stream";
}

async function handleArtifactsRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  url: URL,
  requestServer: Server<WsData>,
): Promise<Response> {
  const { config } = ctx;
  const admitted = admitDataPlaneRequest(ctx, req, requestServer, {
    surface: "failed-auth",
    authMode: "api",
    skipCommit: true,
  });
  if (!admitted.ok) return admitted.response;
  const id = decodeURIComponent(
    url.pathname.slice("/v1/opencodex/artifacts/".length),
  );
  const { resolveArtifactPath } = await import("../../images/artifacts");
  const artifactPath = resolveArtifactPath(id);
  if (!artifactPath) {
    return withCors(
      formatErrorResponse(404, "not_found", "artifact not found"),
      req,
      config,
    );
  }
  const file = Bun.file(artifactPath);
  return withCors(
    new Response(file, {
      status: 200,
      headers: {
        "content-type": artifactContentType(artifactPath),
        "cache-control": "private, max-age=3600",
        "x-content-type-options": "nosniff",
      },
    }),
    req,
    config,
  );
}

async function handleSearchRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  requestServer: Server<WsData>,
): Promise<Response> {
  const { config } = ctx;
  disableResponsesRequestTimeout(req, requestServer);
  const admitted = admitDataPlaneRequest(ctx, req, requestServer, {
    surface: "search",
    authMode: "api",
    checkDraining: true,
    budget: "openai",
  });
  if (!admitted.ok) return admitted.response;
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "web_search",
    provider: "unknown",
    ...(admitted.apiKey ? { apiKeyId: admitted.apiKey.id } : {}),
    ...captureClientAttribution(req, requestServer),
  };
  const response = await handleSearch(req, config, logCtx);
  addFinalRequestLog(
    requestId,
    start,
    logCtx,
    response.status,
    response.status === 499 ? { closeReason: "client_cancel" } : undefined,
  );
  return withCors(response, req, config);
}

async function handleResponsesHttpRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  requestServer: Server<WsData>,
): Promise<Response> {
  const { config } = ctx;
  disableResponsesRequestTimeout(req, requestServer);
  const admitted = admitDataPlaneRequest(ctx, req, requestServer, {
    surface: "responses-http",
    authMode: "responses",
    checkDraining: true,
    budget: "openai",
  });
  if (!admitted.ok) return admitted.response;
  const deny = await checkModel(req, admitted.apiKey, "openai");
  if (deny) return withCors(deny, req, config);
  const responsesCacheProbe = await probeResponseCache(
    req,
    config,
    "responses",
  );
  if (responsesCacheProbe && "hit" in responsesCacheProbe) {
    await logCacheHitRequest(
      responsesCacheProbe,
      captureClientAttribution(req, requestServer),
    );
    return withCors(responsesCacheProbe.hit, req, config);
  }
  const responsesWorkReq = responsesCacheProbe?.request ?? req;
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "unknown",
    provider: "unknown",
    ...(admitted.apiKey ? { apiKeyId: admitted.apiKey.id } : {}),
    ...captureClientAttribution(req, requestServer),
  };
  await beginTrace(logCtx, responsesWorkReq);
  let logged = false;
  const finalizeNativePassthroughLog = (
    status: number,
    meta: {
      terminalStatus?: ResponsesTerminalStatus;
      closeReason: "terminal" | "client_cancel";
    },
  ) => {
    if (logged) return;
    logged = true;
    addFinalRequestLog(requestId, start, logCtx, status, meta);
  };
  const response = await runWithTrace(logCtx, () =>
    handleResponses(responsesWorkReq, config, logCtx, {
      abortSignal: req.signal,
      onFirstOutput: () => recordFirstOutput(logCtx, start),
      onNativePassthroughTerminal: (status) => {
        finalizeNativePassthroughLog(httpStatusForTerminalStatus(status), {
          terminalStatus: status,
          closeReason: "terminal",
        });
      },
      onNativePassthroughCancel: () => {
        finalizeNativePassthroughLog(499, {
          closeReason: "client_cancel",
        });
      },
    }),
  );
  responsesCacheProbe?.store(response, requestId);
  return withCors(
    responseWithDeferredRequestLog(response, requestId, start, logCtx),
    req,
    config,
  );
}

async function handleClaudeCountTokensRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  requestServer: Server<WsData>,
): Promise<Response> {
  const { config } = ctx;
  const admitted = admitDataPlaneRequest(ctx, req, requestServer, {
    surface: "claude-messages",
    authMode: "anthropic",
    checkDraining: true,
  });
  if (!admitted.ok) return admitted.response;
  const deny = await checkModel(req, admitted.apiKey, "anthropic");
  if (deny) return withCors(deny, req, config);
  const response = await handleClaudeCountTokens(req, config);
  return withCors(response, req, config);
}

async function handleClaudeMessagesRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  requestServer: Server<WsData>,
): Promise<Response> {
  const { config } = ctx;
  disableResponsesRequestTimeout(req, requestServer);
  const admitted = admitDataPlaneRequest(ctx, req, requestServer, {
    surface: "claude-messages",
    authMode: "anthropic",
    checkDraining: true,
    budget: "anthropic",
  });
  if (!admitted.ok) return admitted.response;
  const deny = await checkModel(req, admitted.apiKey, "anthropic");
  if (deny) return withCors(deny, req, config);
  const messagesCacheProbe = await probeResponseCache(req, config, "messages");
  if (messagesCacheProbe && "hit" in messagesCacheProbe) {
    await logCacheHitRequest(
      messagesCacheProbe,
      captureClientAttribution(req, requestServer),
    );
    return withCors(messagesCacheProbe.hit, req, config);
  }
  const messagesWorkReq = messagesCacheProbe?.request ?? req;
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "unknown",
    provider: "unknown",
    ...(admitted.apiKey ? { apiKeyId: admitted.apiKey.id } : {}),
    ...captureClientAttribution(req, requestServer),
  };
  await beginTrace(logCtx, messagesWorkReq);
  const response = await runWithTrace(logCtx, () =>
    handleClaudeMessages(messagesWorkReq, config, logCtx, {
      requestId,
      start,
    }),
  );
  messagesCacheProbe?.store(response, requestId);
  return withCors(response, req, config);
}

async function handleChatCompletionsRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  requestServer: Server<WsData>,
): Promise<Response> {
  const { config } = ctx;
  disableResponsesRequestTimeout(req, requestServer);
  const admitted = admitDataPlaneRequest(ctx, req, requestServer, {
    surface: "chat-completions",
    authMode: "responses",
    checkDraining: true,
    budget: "openai",
  });
  if (!admitted.ok) return admitted.response;
  const deny = await checkModel(req, admitted.apiKey, "openai");
  if (deny) return withCors(deny, req, config);
  const chatCacheProbe = await probeResponseCache(
    req,
    config,
    "chat-completions",
  );
  if (chatCacheProbe && "hit" in chatCacheProbe) {
    await logCacheHitRequest(
      chatCacheProbe,
      captureClientAttribution(req, requestServer),
    );
    return withCors(chatCacheProbe.hit, req, config);
  }
  const chatWorkReq = chatCacheProbe?.request ?? req;
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "unknown",
    provider: "unknown",
    ...(admitted.apiKey ? { apiKeyId: admitted.apiKey.id } : {}),
    ...captureClientAttribution(req, requestServer),
  };
  await beginTrace(logCtx, chatWorkReq);
  const response = await runWithTrace(logCtx, () =>
    handleChatCompletions(chatWorkReq, config, logCtx, {
      requestId,
      start,
    }),
  );
  chatCacheProbe?.store(response, requestId);
  return withCors(response, req, config);
}

async function handleLiveHttpRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  requestServer: Server<WsData>,
): Promise<Response> {
  const { config } = ctx;
  disableResponsesRequestTimeout(req, requestServer);
  const admitted = admitDataPlaneRequest(ctx, req, requestServer, {
    surface: "live",
    authMode: "api",
    checkDraining: true,
    budget: "openai",
  });
  if (!admitted.ok) return admitted.response;
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "gpt-live",
    provider: "unknown",
    ...(admitted.apiKey ? { apiKeyId: admitted.apiKey.id } : {}),
    ...captureClientAttribution(req, requestServer),
  };
  await beginTrace(logCtx, req);
  const response = await runWithTrace(logCtx, () =>
    handleLive(req, config, logCtx),
  );
  addFinalRequestLog(
    requestId,
    start,
    logCtx,
    response.status,
    response.status === 499 ? { closeReason: "client_cancel" } : undefined,
  );
  return withCors(response, req, config);
}

export async function dispatchDataPlaneHttpRoute(
  ctx: ServerRuntimeContext,
  req: Request,
  url: URL,
  requestServer: Server<WsData>,
): Promise<Response | null> {
  if (
    req.method === "GET" &&
    url.pathname.startsWith("/v1/opencodex/artifacts/")
  ) {
    return handleArtifactsRoute(ctx, req, url, requestServer);
  }
  if (req.method !== "POST") return null;
  if (url.pathname === "/v1/responses/compact") {
    return handleResponsesCompactRoute(ctx, req, requestServer);
  }
  if (
    url.pathname === "/v1/images/generations" ||
    url.pathname === "/v1/images/edits"
  ) {
    return handleImagesRoute(ctx, req, url, requestServer);
  }
  if (url.pathname === "/v1/alpha/search") {
    return handleSearchRoute(ctx, req, requestServer);
  }
  if (url.pathname === "/v1/responses") {
    return handleResponsesHttpRoute(ctx, req, requestServer);
  }
  if (url.pathname === "/v1/messages/count_tokens") {
    return handleClaudeCountTokensRoute(ctx, req, requestServer);
  }
  if (url.pathname === "/v1/messages") {
    return handleClaudeMessagesRoute(ctx, req, requestServer);
  }
  if (url.pathname === "/v1/chat/completions") {
    return handleChatCompletionsRoute(ctx, req, requestServer);
  }
  if (url.pathname === "/v1/live" || url.pathname === "/v1/realtime/calls") {
    return handleLiveHttpRoute(ctx, req, requestServer);
  }
  return null;
}
