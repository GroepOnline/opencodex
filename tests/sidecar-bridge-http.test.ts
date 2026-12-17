import { describe, expect, test } from "bun:test";
import type { ProviderAdapter } from "../src/adapters/base";
import { BOUNDED_BODY_TIMEOUT_MS } from "../src/lib/bounded-body";
import {
  BRIDGE_ERROR_BODY_TIMEOUT_MS,
  BRIDGE_HOP_PEEK_TIMEOUT_MS,
  drainIterationGenerator,
  peekBridgeHopMessage,
  prepareHttpIterationEvents,
} from "../src/lib/sidecar-bridge-http";
import { LoopError } from "../src/lib/sidecar-bridge-protocol";
import { consumeIterationStream } from "../src/lib/sidecar-bridge-stream";
import type { AdapterEvent, OcxParsedRequest } from "../src/types";

function makeParsed(): OcxParsedRequest {
  return {
    modelId: "test-model",
    context: { messages: [], tools: [] },
    stream: true,
    options: {},
  } as OcxParsedRequest;
}

function makeAdapter(overrides: Partial<ProviderAdapter>): ProviderAdapter {
  return {
    name: "test-adapter",
    buildRequest: async () => ({
      url: "https://upstream.test/v1/chat",
      method: "POST",
      headers: {},
      body: "{}",
    }),
    fetchResponse: async () => new Response("ok", { status: 200 }),
    parseStream:
      async function* defaultParseStream(): AsyncGenerator<AdapterEvent> {
        yield { type: "done" };
      },
    ...overrides,
  };
}

describe("sidecar-bridge-http", () => {
  test("exports bounded default timeouts for error body reads and 429/529 hop peeks", () => {
    expect(BRIDGE_ERROR_BODY_TIMEOUT_MS).toBe(BOUNDED_BODY_TIMEOUT_MS);
    expect(BRIDGE_HOP_PEEK_TIMEOUT_MS).toBeGreaterThanOrEqual(150);
    expect(BRIDGE_HOP_PEEK_TIMEOUT_MS).toBeLessThanOrEqual(250);
  });

  test("stalled upstream error body times out under explicit bound, cancels stream, and returns status-only LoopError", async () => {
    let bodyCancelled = false;
    let formatterCalled = false;
    const stalledErrorResponse = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          bodyCancelled = true;
        },
      }),
      { status: 500, headers: { "content-type": "application/json" } },
    );
    const adapter = makeAdapter({
      fetchResponse: async () => stalledErrorResponse,
      formatErrorBody: () => {
        formatterCalled = true;
        return "formatted";
      },
    });

    const started = performance.now();
    let caught: unknown;
    try {
      await drainIterationGenerator(
        prepareHttpIterationEvents({
          iterParsed: makeParsed(),
          adapter,
          signal: new AbortController().signal,
          connectTimeoutMs: 5_000,
          errorBodyTimeoutMs: 40,
          label: "image-bridge",
          headers: new Headers(),
        }),
      );
    } catch (error) {
      caught = error;
    }

    expect(performance.now() - started).toBeLessThan(500);
    expect(bodyCancelled).toBe(true);
    expect(formatterCalled).toBe(false);
    expect(caught).toBeInstanceOf(LoopError);
    expect((caught as LoopError).status).toBe(500);
    expect((caught as LoopError).message).toBe("Provider error 500");
  });

  test("delayed 429 hard-cap JSON body arriving after headers is captured for on429 rotation", async () => {
    const delayedPayload = JSON.stringify({
      error: {
        message: "INFERENCE_CAP reached, resets at 2026-12-18T00:00:00Z",
      },
    });
    const delayed429 = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          setTimeout(() => {
            controller.enqueue(new TextEncoder().encode(delayedPayload));
            controller.close();
          }, 60);
        },
      }),
      { status: 429, headers: { "retry-after": "120" } },
    );

    const seenHops: { status: number; message?: string }[] = [];
    const rotatedAdapter = makeAdapter({
      name: "rotated",
      fetchResponse: async () => new Response("ok", { status: 200 }),
    });
    const initialAdapter = makeAdapter({
      name: "initial",
      fetchResponse: async () => delayed429,
    });

    const prepared = await drainIterationGenerator(
      prepareHttpIterationEvents({
        iterParsed: makeParsed(),
        adapter: initialAdapter,
        signal: new AbortController().signal,
        connectTimeoutMs: 5_000,
        label: "web-search",
        headers: new Headers(),
        on429: (_retryAfter, hop) => {
          if (hop) seenHops.push({ status: hop.status, message: hop.message });
          return rotatedAdapter;
        },
      }),
    );

    expect(prepared.responseAdapter).toBe(rotatedAdapter);
    expect(seenHops).toEqual([{ status: 429, message: delayedPayload }]);
  });

  test("stalled 429 body still times out promptly during hop peek without blocking rotation", async () => {
    let cancelCalls = 0;
    const stalled429 = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelCalls++;
        },
      }),
      { status: 429 },
    );

    const started = performance.now();
    const peeked = await peekBridgeHopMessage(stalled429);
    const elapsed = performance.now() - started;

    expect(peeked).toBeUndefined();
    expect(elapsed).toBeGreaterThanOrEqual(BRIDGE_HOP_PEEK_TIMEOUT_MS - 30);
    expect(elapsed).toBeLessThan(BRIDGE_HOP_PEEK_TIMEOUT_MS + 300);

    // Ensure rotation also proceeds cleanly when body stalls.
    const rotatedAdapter = makeAdapter({
      name: "rotated-after-stall",
      fetchResponse: async () => new Response("ok", { status: 200 }),
    });
    const stalledAdapter = makeAdapter({
      name: "stalled-429",
      fetchResponse: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              cancelCalls++;
            },
          }),
          { status: 429 },
        ),
    });

    const seenHops: { status: number; message?: string }[] = [];
    const rotationStart = performance.now();
    const prepared = await drainIterationGenerator(
      prepareHttpIterationEvents({
        iterParsed: makeParsed(),
        adapter: stalledAdapter,
        signal: new AbortController().signal,
        connectTimeoutMs: 5_000,
        label: "web-search",
        headers: new Headers(),
        on429: (_retryAfter, hop) => {
          if (hop) seenHops.push({ status: hop.status, message: hop.message });
          return rotatedAdapter;
        },
      }),
    );

    expect(performance.now() - rotationStart).toBeLessThan(
      BRIDGE_HOP_PEEK_TIMEOUT_MS + 400,
    );
    expect(prepared.responseAdapter).toBe(rotatedAdapter);
    expect(seenHops).toEqual([{ status: 429, message: undefined }]);
    expect(cancelCalls).toBeGreaterThanOrEqual(1);
  });
});

describe("sidecar-bridge-stream", () => {
  test("isPassthroughCommentary forwards commentary deltas immediately while buffering final text", async () => {
    const adapter = makeAdapter({
      parseStream:
        async function* commentaryParseStream(): AsyncGenerator<AdapterEvent> {
          yield {
            type: "text_delta",
            text: "checking...",
            phase: "commentary",
          };
          yield { type: "text_delta", text: "final answer" };
          yield { type: "done" };
        },
    });
    const prepared = {
      response: new Response("data: {}\n\n", { status: 200 }),
      responseAdapter: adapter,
    };

    const yielded: AdapterEvent[] = [];
    const gen = consumeIterationStream(prepared, {
      signal: new AbortController().signal,
      inactivityTimeoutMs: 5_000,
      label: "web-search",
      isPassthroughCommentary: true,
    });
    let next = await gen.next();
    while (!next.done) {
      yielded.push(next.value);
      next = await gen.next();
    }

    expect(yielded).toEqual([
      { type: "text_delta", text: "checking...", phase: "commentary" },
    ]);
    expect(next.value).toEqual([
      { type: "text_delta", text: "final answer" },
      { type: "done" },
    ]);
  });
});
