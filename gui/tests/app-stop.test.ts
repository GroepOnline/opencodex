import { describe, expect, test } from "bun:test";
import { requestProxyStop } from "../src/stop-proxy";

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("App proxy stop", () => {
  test("releases the pending UI and exposes a non-2xx server message", async () => {
    const outcome = await requestProxyStop("", {
      fetchFn: (async () =>
        response(
          {
            success: false,
            message: "native Codex restore failed",
          },
          500,
        )) as typeof fetch,
      formatFailure: (status) => `Failed to stop proxy (HTTP ${status}).`,
    });

    expect(outcome).toEqual({
      accepted: false,
      message: "native Codex restore failed",
    });
  });

  test("rejects an HTTP 200 cleanup failure and exposes its server message", async () => {
    const outcome = await requestProxyStop("", {
      fetchFn: (async () =>
        response({
          success: false,
          message: "native Codex cleanup failed",
        })) as typeof fetch,
      formatFailure: (status) => `Failed to stop proxy (HTTP ${status}).`,
    });

    expect(outcome).toEqual({
      accepted: false,
      message: "native Codex cleanup failed",
    });
  });

  test("treats a stop timeout like a dropped connection", async () => {
    const outcome = await requestProxyStop("", {
      fetchFn: (async () => {
        throw new DOMException("The operation timed out.", "AbortError");
      }) as typeof fetch,
      timeoutMs: 1,
    });

    expect(outcome).toEqual({ accepted: true });
  });

  test("uses the localized fallback when the server omits a message", async () => {
    const outcome = await requestProxyStop("", {
      fetchFn: (async () => response({}, 503)) as typeof fetch,
      formatFailure: (status) => `HTTP ${status} stop failed`,
    });

    expect(outcome).toEqual({
      accepted: false,
      message: "HTTP 503 stop failed",
    });
  });

  test("marks structured 403 insufficient_role responses as permissionDenied so DangerZone suppresses alert()", async () => {
    const outcome = await requestProxyStop("", {
      fetchFn: (async () =>
        response(
          {
            error: "Insufficient management role",
            code: "insufficient_role",
            role: "operator",
            requiredRole: "owner",
          },
          403,
        )) as typeof fetch,
      formatFailure: (status) => `HTTP ${status} stop failed`,
    });

    expect(outcome).toEqual({
      accepted: false,
      message: "Insufficient management role",
      permissionDenied: true,
    });
  });

  test("the danger-zone stop clears stopping state and alerts for every rejected outcome", async () => {
    const app = await Bun.file(
      new URL(
        "../src/features/system/components/DangerZone.tsx",
        import.meta.url,
      ),
    ).text();
    const handleStopIdx = app.indexOf("const handleStop");
    expect(handleStopIdx).toBeGreaterThanOrEqual(0);
    // Find the closing brace of handleStop by scanning for the function end
    let depth = 0;
    let handlerEndIdx = handleStopIdx;
    let foundStart = false;
    for (let i = handleStopIdx; i < app.length; i++) {
      if (app[i] === "{") {
        foundStart = true;
        depth++;
      } else if (app[i] === "}") {
        depth--;
        if (foundStart && depth === 0) {
          handlerEndIdx = i + 1;
          break;
        }
      }
    }
    const handler = app.slice(handleStopIdx, handlerEndIdx);

    expect(handler).toContain("await requestProxyStop(API_BASE");
    expect(handler).toContain("if (!outcome.accepted)");
    expect(handler).toContain("setStopping(false)");
    expect(handler).toContain("alert(outcome.message)");
    // The destructive action sits behind a real alertdialog in the danger zone;
    // a bare window.confirm gate is no longer the contract.
    expect(handler).not.toContain("confirm(");
  });
});
