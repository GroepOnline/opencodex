import { useCallback, useMemo, useState } from "react";
import { copyTextToClipboard } from "../oauth-health-display";

export interface Config {
  port: number;
  defaultProvider: string;
  providers: Record<
    string,
    {
      adapter: string;
      baseUrl: string;
      hasApiKey?: boolean;
      credentialSource?: "inline" | "env" | "oauth" | "forward" | "vault";
      hasHeaders?: boolean;
      defaultModel?: string;
      models?: string[];
      liveModels?: boolean;
      authMode?: string;
      keyOptional?: boolean;
      disabled?: boolean;
      note?: string;
      codexAccountMode?: "direct" | "pool";
    }
  >;
}

export interface JsonViewerMessage {
  ok: boolean;
  text: string;
}

const SNAPSHOT_FILENAME = "opencodex-providers-config.json";

function downloadJsonSnapshot(content: string): void {
  const blob = new Blob([content], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = SNAPSHOT_FILENAME;
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      document.body.removeChild(link);
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function useJsonConfigEditor(deps: {
  config: Config | null;
  t: (key: string, values?: Record<string, string>) => string;
}) {
  const { config, t } = deps;
  const [jsonEditorOpen, setJsonEditorOpen] = useState(false);
  const [jsonMessage, setJsonMessage] = useState<JsonViewerMessage | null>(
    null,
  );

  const json = useMemo(
    () => (config ? JSON.stringify(config, null, 2) : ""),
    [config],
  );

  const openJsonEditor = useCallback(() => {
    setJsonMessage(null);
    setJsonEditorOpen(true);
  }, []);

  const closeJsonEditor = useCallback(() => {
    setJsonMessage(null);
    setJsonEditorOpen(false);
  }, []);

  const copyJson = useCallback(async (): Promise<boolean> => {
    if (!json) return false;
    const ok = await copyTextToClipboard(json);
    setJsonMessage(
      ok
        ? { ok: true, text: t("pws.jsonCopied") }
        : { ok: false, text: t("pws.jsonCopyFailed") },
    );
    return ok;
  }, [json, t]);

  const downloadJson = useCallback(() => {
    if (!json) return;
    downloadJsonSnapshot(json);
  }, [json]);

  return {
    json,
    jsonEditorOpen,
    jsonMessage,
    openJsonEditor,
    closeJsonEditor,
    copyJson,
    downloadJson,
  };
}
