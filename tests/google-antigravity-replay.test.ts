import { afterEach, describe, expect, test } from "bun:test";
import {
  antigravityUsesReplayCache,
  applyAntigravityReplay,
  clearAntigravityReplay,
  DUMMY_THOUGHT_SIGNATURE,
  observeAntigravityReplay,
  __antigravityReplayCacheSizeForTests,
  __resetAntigravityReplayCache,
} from "../src/adapters/google-antigravity-replay";
import { sanitizeAntigravityClaudeSignatures } from "../src/adapters/google-antigravity-wire";

afterEach(() => __resetAntigravityReplayCache());

const SIG = "sig-1234567890abcdef"; // >= 16 chars
const MODEL = "gemini-3-pro";
const SESSION = "-12345";

describe("antigravity reasoning-replay cache", () => {
  // Signatures are keyed by functionCall identity (name + args), so observe/apply use functionCall parts.
  const fcPart = (
    name: string,
    args: unknown,
    sig?: string,
    nested = false,
  ) => {
    const part: Record<string, unknown> = { functionCall: { name, args } };
    if (sig && nested)
      part.extra_content = { google: { thought_signature: sig } };
    else if (sig) part.thoughtSignature = sig;
    return part;
  };

  test("observe then apply re-injects the signature onto the matching functionCall part", () => {
    observeAntigravityReplay(MODEL, SESSION, [fcPart("get_x", { a: 1 }, SIG)]);
    const contents = [
      { role: "user", parts: [{ text: "hi" }] },
      {
        role: "model",
        parts: [{ functionCall: { name: "get_x", args: { a: 1 } } }],
      },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[1].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(SIG);
  });

  test("identical parallel calls keep occurrence-specific signatures", () => {
    const sigA = "sig-parallel-aaaaaaa";
    const sigB = "sig-parallel-bbbbbbb";
    observeAntigravityReplay(MODEL, SESSION, [
      fcPart("get_x", { a: 1 }, sigA),
      fcPart("get_x", { a: 1 }, sigB),
    ]);

    const contents = [
      {
        role: "model",
        parts: [
          { functionCall: { name: "get_x", args: { a: 1 } } },
          { functionCall: { name: "get_x", args: { a: 1 } } },
        ],
      },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(sigA);
    expect(
      (contents[0].parts[1] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(sigB);
  });

  test("identical calls in sequential turns do not overwrite each other", () => {
    const sigFirst = "sig-first-aaaaaaaaa";
    const sigSecond = "sig-second-bbbbbbbb";
    observeAntigravityReplay(MODEL, SESSION, [
      fcPart("get_x", { a: 1 }, sigFirst),
    ]);
    observeAntigravityReplay(MODEL, SESSION, [
      fcPart("get_x", { a: 1 }, sigSecond),
    ]);

    const contents = [
      {
        role: "model",
        parts: [{ functionCall: { name: "get_x", args: { a: 1 } } }],
      },
      { role: "user", parts: [{ text: "result" }] },
      {
        role: "model",
        parts: [{ functionCall: { name: "get_x", args: { a: 1 } } }],
      },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(sigFirst);
    expect(
      (contents[2].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(sigSecond);
  });

  test("ignores signatures shorter than the minimum length (falls back to the dummy)", () => {
    observeAntigravityReplay(MODEL, SESSION, [fcPart("get_x", {}, "short")]);
    const contents = [
      { role: "model", parts: [{ functionCall: { name: "get_x", args: {} } }] },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(DUMMY_THOUGHT_SIGNATURE);
  });

  test("does not clobber an existing signature on the outgoing part", () => {
    observeAntigravityReplay(MODEL, SESSION, [fcPart("get_x", {}, SIG)]);
    const contents = [
      {
        role: "model",
        parts: [
          {
            functionCall: { name: "get_x", args: {} },
            thoughtSignature: "existing-sig-abcdef",
          },
        ],
      },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe("existing-sig-abcdef");
  });

  test("reads the nested extra_content.google.thought_signature alias", () => {
    observeAntigravityReplay(MODEL, SESSION, [fcPart("get_x", {}, SIG, true)]);
    const contents = [
      { role: "model", parts: [{ functionCall: { name: "get_x", args: {} } }] },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(SIG);
  });

  test("clear-on-invalid empties the entry (next turn gets the dummy, not a stale sig)", () => {
    observeAntigravityReplay(MODEL, SESSION, [fcPart("get_x", {}, SIG)]);
    clearAntigravityReplay(MODEL, SESSION);
    const contents = [
      { role: "model", parts: [{ functionCall: { name: "get_x", args: {} } }] },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(DUMMY_THOUGHT_SIGNATURE);
  });

  test("cache miss fills the documented dummy instead of leaving the part bare (regression: upstream 400 'missing thought_signature')", () => {
    // No observe at all: proxy restart / foreign history — every model functionCall part must
    // still carry a signature or Antigravity rejects the whole turn.
    const contents = [
      {
        role: "model",
        parts: [{ functionCall: { name: "Edit", args: { file: "a.ts" } } }],
      },
      { role: "user", parts: [{ text: "result" }] },
      {
        role: "model",
        parts: [{ functionCall: { name: "Read", args: { file: "b.ts" } } }],
      },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(DUMMY_THOUGHT_SIGNATURE);
    expect(
      (contents[2].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(DUMMY_THOUGHT_SIGNATURE);
  });

  test("partial cache hit: known call gets the real signature, unknown call gets the dummy", () => {
    observeAntigravityReplay(MODEL, SESSION, [fcPart("known", { k: 1 }, SIG)]);
    const contents = [
      {
        role: "model",
        parts: [{ functionCall: { name: "known", args: { k: 1 } } }],
      },
      {
        role: "model",
        parts: [{ functionCall: { name: "unknown", args: { u: 2 } } }],
      },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(SIG);
    expect(
      (contents[1].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(DUMMY_THOUGHT_SIGNATURE);
  });

  test("upgrades a previously filled dummy to the real signature once cached", () => {
    observeAntigravityReplay(MODEL, SESSION, [fcPart("get_x", { a: 1 }, SIG)]);
    const contents = [
      {
        role: "model",
        parts: [
          {
            functionCall: { name: "get_x", args: { a: 1 } },
            thoughtSignature: DUMMY_THOUGHT_SIGNATURE,
          },
        ],
      },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(SIG);
  });

  test("text-only model parts are never given a dummy signature", () => {
    const contents = [{ role: "model", parts: [{ text: "plain answer" }] }];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBeUndefined();
  });

  test("retains EVERY signature across a sequential tool loop (regression)", () => {
    // Step 1: FC1 returns sig A.
    observeAntigravityReplay(MODEL, SESSION, [
      fcPart("fc1", { i: 1 }, "sig-aaaaaaaaaaaaaaaa"),
    ]);
    // Step 2: FC2 returns sig B (different identity, same partIndex 0).
    observeAntigravityReplay(MODEL, SESSION, [
      fcPart("fc2", { i: 2 }, "sig-bbbbbbbbbbbbbbbb"),
    ]);
    // Next request history has both model turns; BOTH must get their own signature back.
    const contents = [
      {
        role: "model",
        parts: [{ functionCall: { name: "fc1", args: { i: 1 } } }],
      },
      { role: "user", parts: [{ text: "result1" }] },
      {
        role: "model",
        parts: [{ functionCall: { name: "fc2", args: { i: 2 } } }],
      },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe("sig-aaaaaaaaaaaaaaaa");
    expect(
      (contents[2].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe("sig-bbbbbbbbbbbbbbbb");
  });

  test("nested arg objects do not collide on the identity key (regression)", () => {
    // Same tool name + same top-level key shape, but different NESTED values → distinct signatures.
    observeAntigravityReplay(MODEL, SESSION, [
      fcPart("edit", { outer: { x: 1, y: 2 }, z: 3 }, "sig-nested-aaaa0000"),
    ]);
    observeAntigravityReplay(MODEL, SESSION, [
      fcPart("edit", { outer: { x: 9, y: 8 }, z: 3 }, "sig-nested-bbbb1111"),
    ]);
    const contents = [
      {
        role: "model",
        parts: [
          {
            functionCall: {
              name: "edit",
              args: { outer: { x: 1, y: 2 }, z: 3 },
            },
          },
        ],
      },
      {
        role: "model",
        parts: [
          {
            functionCall: {
              name: "edit",
              args: { outer: { x: 9, y: 8 }, z: 3 },
            },
          },
        ],
      },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe("sig-nested-aaaa0000");
    expect(
      (contents[1].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe("sig-nested-bbbb1111");
  });

  test("key is order-independent for nested object keys (observe vs history key order)", () => {
    observeAntigravityReplay(MODEL, SESSION, [
      fcPart("e", { a: { p: 1, q: 2 } }, "sig-orderindep00000"),
    ]);
    // History serializes the same args with a different key order.
    const contents = [
      {
        role: "model",
        parts: [{ functionCall: { name: "e", args: { a: { q: 2, p: 1 } } } }],
      },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe("sig-orderindep00000");
  });

  test("re-observing the same signature refreshes cache TTL", () => {
    const realDateNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    try {
      observeAntigravityReplay(MODEL, SESSION, [
        fcPart("get_x", { a: 1 }, SIG),
      ]);
      // Advance 50 minutes (within 1h TTL) and re-observe the same signature.
      fakeNow += 50 * 60_000;
      observeAntigravityReplay(MODEL, SESSION, [
        fcPart("get_x", { a: 1 }, SIG),
      ]);
      // Advance another 50 minutes (100m total > 1h initial TTL, but < 1h since refresh).
      fakeNow += 50 * 60_000;
      const contents = [
        {
          role: "model",
          parts: [{ functionCall: { name: "get_x", args: { a: 1 } } }],
        },
      ];
      applyAntigravityReplay(MODEL, SESSION, contents);
      expect(
        (contents[0].parts[0] as { thoughtSignature?: string })
          .thoughtSignature,
      ).toBe(SIG);
    } finally {
      Date.now = realDateNow;
    }
  });

  test("expired entries are not revived when a later response chunk arrives", () => {
    const realDateNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    try {
      observeAntigravityReplay(MODEL, SESSION, [
        fcPart("old_call", { i: 1 }, "sig-old-aaaaaaaaaaaa"),
      ]);
      fakeNow += 61 * 60_000;
      observeAntigravityReplay(MODEL, SESSION, [
        fcPart("new_call", { i: 2 }, "sig-new-bbbbbbbbbbbb"),
      ]);

      const contents = [
        {
          role: "model",
          parts: [{ functionCall: { name: "old_call", args: { i: 1 } } }],
        },
        {
          role: "model",
          parts: [{ functionCall: { name: "new_call", args: { i: 2 } } }],
        },
      ];
      applyAntigravityReplay(MODEL, SESSION, contents);
      expect(
        (contents[0].parts[0] as { thoughtSignature?: string })
          .thoughtSignature,
      ).toBe(DUMMY_THOUGHT_SIGNATURE);
      expect(
        (contents[1].parts[0] as { thoughtSignature?: string })
          .thoughtSignature,
      ).toBe("sig-new-bbbbbbbbbbbb");
    } finally {
      Date.now = realDateNow;
    }
  });

  test("expiry preserves occurrence ordering for repeated calls in full history", () => {
    const realDateNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    try {
      observeAntigravityReplay(MODEL, SESSION, [
        fcPart("same_call", { i: 1 }, "sig-expired-aaaaaaaa"),
      ]);
      fakeNow += 61 * 60_000;
      observeAntigravityReplay(MODEL, SESSION, [
        fcPart("same_call", { i: 1 }, "sig-after-expiry-bb"),
      ]);

      const contents = [
        {
          role: "model",
          parts: [{ functionCall: { name: "same_call", args: { i: 1 } } }],
        },
        { role: "user", parts: [{ text: "result" }] },
        {
          role: "model",
          parts: [{ functionCall: { name: "same_call", args: { i: 1 } } }],
        },
      ];
      applyAntigravityReplay(MODEL, SESSION, contents);
      expect(
        (contents[0].parts[0] as { thoughtSignature?: string })
          .thoughtSignature,
      ).toBe(DUMMY_THOUGHT_SIGNATURE);
      expect(
        (contents[2].parts[0] as { thoughtSignature?: string })
          .thoughtSignature,
      ).toBe("sig-after-expiry-bb");
    } finally {
      Date.now = realDateNow;
    }
  });

  test("overflow evicts the oldest batch while retaining newer entries", () => {
    const realDateNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    try {
      for (let i = 0; i <= 10_240; i++) {
        fakeNow += 1;
        observeAntigravityReplay(MODEL, `evict-${i}`, [
          fcPart("get_x", {}, SIG),
        ]);
      }

      expect(__antigravityReplayCacheSizeForTests()).toBe(10_113);
      const newest = [
        {
          role: "model",
          parts: [{ functionCall: { name: "get_x", args: {} } }],
        },
      ];
      applyAntigravityReplay(MODEL, "evict-10240", newest);
      expect(
        (newest[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
      ).toBe(SIG);
    } finally {
      Date.now = realDateNow;
    }
  });

  test("unsigned calls consume occurrence state before the first signature", () => {
    const sig = "sig-after-unsigned-aaaa";
    observeAntigravityReplay(MODEL, SESSION, [
      { functionCall: { name: "same_call", args: { i: 1 } } },
      { text: "plain text" },
    ]);
    expect(__antigravityReplayCacheSizeForTests()).toBe(1);
    observeAntigravityReplay(MODEL, SESSION, [
      fcPart("same_call", { i: 1 }, sig),
    ]);

    const contents = [
      {
        role: "model",
        parts: [{ functionCall: { name: "same_call", args: { i: 1 } } }],
      },
      {
        role: "model",
        parts: [{ functionCall: { name: "same_call", args: { i: 1 } } }],
      },
    ];
    applyAntigravityReplay(MODEL, SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(DUMMY_THOUGHT_SIGNATURE);
    expect(
      (contents[1].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBe(sig);
  });

  test("compacted history aligns a retained repeated call to its suffix occurrence", () => {
    const sigFirst = "sig-compact-first-aaaa";
    const sigSecond = "sig-compact-second-bbb";
    observeAntigravityReplay(MODEL, SESSION, [
      fcPart("same_call", { i: 1 }, sigFirst),
    ]);
    observeAntigravityReplay(MODEL, SESSION, [
      fcPart("same_call", { i: 1 }, sigSecond),
    ]);

    const compactedContents = [
      {
        role: "model",
        parts: [{ functionCall: { name: "same_call", args: { i: 1 } } }],
      },
    ];
    applyAntigravityReplay(MODEL, SESSION, compactedContents);
    expect(
      (compactedContents[0].parts[0] as { thoughtSignature?: string })
        .thoughtSignature,
    ).toBe(sigSecond);
  });

  test("claude models do not use the replay cache", () => {
    expect(antigravityUsesReplayCache("claude-opus-4.6")).toBe(false);
    expect(antigravityUsesReplayCache("gemini-3-pro")).toBe(true);
    observeAntigravityReplay("claude-opus-4.6", SESSION, [
      fcPart("get_x", {}, SIG),
    ]);
    const contents = [
      { role: "model", parts: [{ functionCall: { name: "get_x", args: {} } }] },
    ];
    applyAntigravityReplay("claude-opus-4.6", SESSION, contents);
    expect(
      (contents[0].parts[0] as { thoughtSignature?: string }).thoughtSignature,
    ).toBeUndefined();
  });
});

describe("claude-on-antigravity inline signature sanitization", () => {
  test("drops thinking blocks lacking a valid signature on model turns", () => {
    const contents = [
      {
        role: "model",
        parts: [{ thought: true, text: "no sig" }, { text: "answer" }],
      },
    ];
    sanitizeAntigravityClaudeSignatures(contents);
    expect(contents[0].parts).toHaveLength(1);
    expect((contents[0].parts[0] as { text?: string }).text).toBe("answer");
  });

  test("keeps thinking blocks that carry a signature", () => {
    const contents = [
      {
        role: "model",
        parts: [{ thought: true, text: "kept", thoughtSignature: SIG }],
      },
    ];
    sanitizeAntigravityClaudeSignatures(contents);
    expect(contents[0].parts).toHaveLength(1);
  });

  test("strips signature fields from non-model (user) parts", () => {
    const contents = [
      {
        role: "user",
        parts: [{ text: "hi", thoughtSignature: SIG, thought_signature: SIG }],
      },
    ];
    sanitizeAntigravityClaudeSignatures(contents);
    const part = contents[0].parts[0] as {
      thoughtSignature?: string;
      thought_signature?: string;
    };
    expect(part.thoughtSignature).toBeUndefined();
    expect(part.thought_signature).toBeUndefined();
  });
});
