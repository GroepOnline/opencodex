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

export function useJsonConfigEditor(deps: {
  config: Config | null;
  notify: (msg: string, ok?: boolean) => void;
  t: (key: string, values?: Record<string, string>) => string;
}) {
  const { config, notify, t } = deps;
  const [jsonEditorOpen, setJsonEditorOpen] = useState(false);

  const draft = useMemo(
    () => (config ? JSON.stringify(config, null, 2) : ""),
    [config],
  );

  const openJsonEditor = useCallback(() => {
    setJsonEditorOpen(true);
  }, []);

  const closeJsonEditor = useCallback(() => {
    setJsonEditorOpen(false);
  }, []);

  const copyJson = useCallback(async (): Promise<boolean> => {
    if (!draft) return false;
    const copied = await copyTextToClipboard(draft);
    if (copied) {
      notify(t("pws.jsonCopied"), true);
      return true;
    }
    notify(t("pws.jsonCopyUnavailable"), false);
    return false;
  }, [draft, notify, t]);

  const downloadJson = useCallback(() => {
    if (
      !draft ||
      typeof document === "undefined" ||
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function"
    ) {
      return;
    }
    const url = URL.createObjectURL(
      new Blob([`${draft}\n`], { type: "application/json" }),
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "opencodex-config.json";
    anchor.click();
    URL.revokeObjectURL(url);
  }, [draft]);

  return {
    draft,
    jsonEditorOpen,
    openJsonEditor,
    closeJsonEditor,
    copyJson,
    downloadJson,
  };
}
