import { describe, expect, test } from "bun:test";
import { localizedCopy } from "./helpers/shipped-locales";

describe("Codex auth modal status feedback", () => {
  test("wires shared OAuth session primitives for manual code feedback and re-auth recovery", async () => {
    const [modal, sessionHook, codexTransport, panel] = await Promise.all([
      Bun.file("gui/src/components/AddCodexAccountModal.tsx").text(),
      Bun.file("gui/src/hooks/useOAuthLoginSession.ts").text(),
      Bun.file("gui/src/hooks/codexOAuthTransport.ts").text(),
      Bun.file("gui/src/components/OAuthLoginSessionPanel.tsx").text(),
    ]);
    expect(modal).toContain("useOAuthLoginSession");
    expect(modal).toContain("createCodexOAuthTransport");
    expect(modal).toContain("<OAuthLoginSessionPanel");
    expect(modal).toContain("flowId={activeSession.flowId}");
    expect(modal).toContain('t("common.retry")');
    expect(sessionHook).toContain('t("prov.pasteOk")');
    expect(sessionHook).toContain('t("modal.networkError")');
    expect(codexTransport).toContain("/api/codex-auth/login/code");
    expect(panel).toContain(
      "const isFlowMissing = flowId !== undefined && !flowId.trim();",
    );
    expect(panel).toContain(
      "disabled={manualCodeBusy || !manualCode.trim() || isFlowMissing}",
    );
    expect(panel).toContain(
      'role={manualCodeFeedback.ok ? "status" : "alert"}',
    );
    expect(panel).toContain(
      'aria-live={manualCodeFeedback.ok ? "polite" : "assertive"}',
    );
  });

  test("defines the new status copy in every shipped GUI locale", () => {
    const resolved = localizedCopy([
      "codexAuth.oauthSubmittingCode",
      "codexAuth.oauthCodeSubmitted",
      "codexAuth.oauthStatusRetrying",
    ]);
    expect(resolved.length).toBeGreaterThan(0);
    for (const { value } of resolved) {
      expect(value.trim().length).toBeGreaterThan(0);
    }
  });
});
