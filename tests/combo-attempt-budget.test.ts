import { afterEach, describe, expect, test } from "bun:test";
import {
  clearComboSelectionState,
  clearComboTargetCooldowns,
} from "../src/combos";
import { createUpstreamAttemptBudget } from "../src/lib/upstream-attempt-budget";
import { clearProviderFamilyCooldownsForTests } from "../src/providers/provider-cooldown";
import type { RequestLogContext } from "../src/server/request-log";
import {
  runComboResponses,
  type HandleResponsesDispatch,
} from "../src/server/responses/combo-handler";
import type { OcxConfig } from "../src/types";

function makeComboConfig(): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "p1",
    providers: {
      p1: {
        adapter: "openai-responses",
        baseUrl: "http://127.0.0.1:1/v1",
        allowPrivateNetwork: true,
        apiKey: "k1",
        models: ["m1"],
      },
      p2: {
        adapter: "openai-responses",
        baseUrl: "http://127.0.0.1:2/v1",
        allowPrivateNetwork: true,
        apiKey: "k2",
        models: ["m2"],
      },
      p3: {
        adapter: "openai-responses",
        baseUrl: "http://127.0.0.1:3/v1",
        allowPrivateNetwork: true,
        apiKey: "k3",
        models: ["m3"],
      },
    },
    combos: {
      budget_combo: {
        strategy: "failover",
        targets: [
          { provider: "p1", model: "m1" },
          { provider: "p2", model: "m2" },
          { provider: "p3", model: "m3" },
        ],
      },
    },
  };
}

describe("runComboResponses shared attemptBudget", () => {
  afterEach(() => {
    clearComboSelectionState();
    clearComboTargetCooldowns();
    clearProviderFamilyCooldownsForTests();
  });

  test("shares caller attemptBudget with child dispatches and stops failover when exhausted", async () => {
    const config = makeComboConfig();
    const budget = createUpstreamAttemptBudget(2);
    const dispatchedProviders: string[] = [];
    const seenBudgets = new Set<unknown>();

    const dispatch: HandleResponsesDispatch = async (
      _req,
      _cfg,
      childLog,
      opts,
    ) => {
      dispatchedProviders.push(childLog.provider ?? "");
      seenBudgets.add(opts?.attemptBudget);
      expect(opts?.attemptBudget).toBe(budget);
      expect(opts?.attemptBudget?.tryBegin()).toBe(true);
      return Response.json(
        { error: { message: `${childLog.provider} unavailable` } },
        { status: 503 },
      );
    };

    const body = { model: "combo/budget_combo", input: "hi", stream: false };
    const req = new Request("http://127.0.0.1:10100/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const logCtx: RequestLogContext = {
      model: "combo/budget_combo",
      provider: "combo",
    };

    const res = await runComboResponses(
      req,
      body,
      "budget_combo",
      config,
      logCtx,
      { attemptBudget: budget },
      dispatch,
    );

    expect(dispatchedProviders).toEqual(["p1", "p2"]);
    expect(seenBudgets.size).toBe(1);
    expect(budget.used).toBe(2);
    expect(budget.remaining).toBe(0);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("p2 unavailable");
  });

  test("returns 502 without dispatching when caller attemptBudget is already exhausted", async () => {
    const config = makeComboConfig();
    const budget = createUpstreamAttemptBudget(1);
    expect(budget.tryBegin()).toBe(true);
    expect(budget.remaining).toBe(0);

    let dispatchCalls = 0;
    const dispatch: HandleResponsesDispatch = async () => {
      dispatchCalls += 1;
      return Response.json({ ok: true });
    };

    const body = { model: "combo/budget_combo", input: "hi", stream: false };
    const req = new Request("http://127.0.0.1:10100/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    const res = await runComboResponses(
      req,
      body,
      "budget_combo",
      config,
      { model: "combo/budget_combo", provider: "combo" },
      { attemptBudget: budget },
      dispatch,
    );

    expect(dispatchCalls).toBe(0);
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("OCX upstream attempt budget exhausted");
  });
});
