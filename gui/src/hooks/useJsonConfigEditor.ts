import { useCallback, useEffect, useRef, useState } from "react";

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

export interface JsonEditorMessage {
  ok: boolean;
  text: string;
}

interface NonSecretPatchErrorBody {
  error?: string;
  code?: string;
  field?: string;
  key?: string;
}

function mapNonSecretPatchError(
  data: NonSecretPatchErrorBody | null,
  t: (key: string, values?: Record<string, string>) => string,
): string {
  if (!data || typeof data !== "object") return t("prov.saveFailed");
  const field = data.key || data.field || "";
  switch (data.code) {
    case "secret_field_forbidden":
      return t("pws.jsonErrorSecretField", { field: field || "apiKey" });
    case "unknown_field":
      return t("pws.jsonErrorUnknownField", { field: data.field || field });
    case "read_only_field":
      return t("pws.jsonErrorReadOnlyField", { field: data.field || field });
    case "invalid_default_provider":
      return t("pws.jsonErrorInvalidDefaultProvider");
    case "invalid_provider_destination":
      return t("pws.jsonErrorInvalidDestination", {
        detail: data.error || t("prov.saveFailed"),
      });
    case "invalid_field_type":
    case "invalid_provider_config":
    case "invalid_provider_name":
    case "namespace_collision":
    case "invalid_payload":
    case "invalid_json":
    case "concurrent_provider_conflict":
      return t("pws.jsonErrorValidation", {
        detail: data.error || t("prov.saveFailed"),
      });
    default:
      return t("prov.saveFailed");
  }
}

export function useJsonConfigEditor(deps: {
  apiBase: string;
  config: Config | null;
  notify: (msg: string, ok?: boolean) => void;
  fetchConfig: () => Promise<void>;
  fetchProviderQuotas: (refresh?: boolean) => Promise<void>;
  onSaved: () => void;
  t: (key: string, values?: Record<string, string>) => string;
}) {
  const {
    apiBase,
    config,
    notify,
    fetchConfig,
    fetchProviderQuotas,
    onSaved,
    t,
  } = deps;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [jsonEditorOpen, setJsonEditorOpen] = useState(false);
  const [jsonBaseline, setJsonBaseline] = useState("");
  const [jsonSaving, setJsonSaving] = useState(false);
  const [jsonLeaveOpen, setJsonLeaveOpen] = useState(false);
  const [jsonMessage, setJsonMessage] = useState<JsonEditorMessage | null>(
    null,
  );
  const jsonEditorOpenRef = useRef(false);
  const draftRef = useRef(draft);
  const jsonSavingRef = useRef(false);
  const jsonCloseAfterSaveRef = useRef(false);

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    if (config && !jsonEditorOpenRef.current)
      setDraft(JSON.stringify(config, null, 2));
  }, [config]);

  const saveConfig = useCallback(
    async (options?: { closeOnSuccess?: boolean }): Promise<boolean> => {
      const closeOnSuccess = options?.closeOnSuccess === true;
      if (jsonSavingRef.current) {
        if (closeOnSuccess) jsonCloseAfterSaveRef.current = true;
        return false;
      }
      jsonCloseAfterSaveRef.current = false;
      jsonSavingRef.current = true;
      setJsonSaving(true);
      setJsonMessage(null);
      const submittedDraft = draft;
      try {
        let parsed: unknown;
        try {
          parsed = JSON.parse(submittedDraft);
        } catch {
          const text = t("pws.jsonErrorInvalidSyntax");
          setJsonMessage({ ok: false, text });
          notify(text, false);
          setJsonLeaveOpen(false);
          jsonCloseAfterSaveRef.current = false;
          return false;
        }

        let res: Response;
        try {
          res = await fetch(`${apiBase}/api/config/non-secret`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(parsed),
          });
        } catch {
          const text = t("pws.jsonErrorNetwork");
          setJsonMessage({ ok: false, text });
          notify(text, false);
          setJsonLeaveOpen(false);
          jsonCloseAfterSaveRef.current = false;
          return false;
        }

        if (!res.ok) {
          const data = (await res
            .json()
            .catch(() => null)) as NonSecretPatchErrorBody | null;
          const text = mapNonSecretPatchError(data, t);
          setJsonMessage({ ok: false, text });
          notify(text, false);
          setJsonLeaveOpen(false);
          jsonCloseAfterSaveRef.current = false;
          return false;
        }

        const body = (await res.json().catch(() => null)) as {
          config?: unknown;
        } | null;
        const savedFormatted = JSON.stringify(body?.config ?? parsed, null, 2);
        const savedMsg = t("pws.jsonSaved");
        setJsonBaseline(savedFormatted);
        if (draftRef.current === submittedDraft) {
          setDraft(savedFormatted);
        }
        setJsonLeaveOpen(false);
        setEditing(false);
        const shouldClose = closeOnSuccess || jsonCloseAfterSaveRef.current;
        jsonCloseAfterSaveRef.current = false;
        if (shouldClose) {
          setJsonEditorOpen(false);
          jsonEditorOpenRef.current = false;
          setJsonMessage(null);
          notify(savedMsg, true);
        } else {
          setJsonMessage({ ok: true, text: savedMsg });
        }
        void fetchConfig();
        void fetchProviderQuotas(true);
        onSaved();
        return true;
      } finally {
        jsonSavingRef.current = false;
        setJsonSaving(false);
      }
    },
    [apiBase, draft, fetchConfig, fetchProviderQuotas, notify, onSaved, t],
  );

  const openJsonEditor = useCallback(() => {
    const baseline = config ? JSON.stringify(config, null, 2) : draft;
    setJsonBaseline(baseline);
    setDraft(baseline);
    setJsonLeaveOpen(false);
    setJsonMessage(null);
    setJsonEditorOpen(true);
    jsonEditorOpenRef.current = true;
  }, [config, draft]);

  const discardJsonEditor = useCallback(() => {
    setJsonLeaveOpen(false);
    setJsonEditorOpen(false);
    setJsonMessage(null);
    jsonEditorOpenRef.current = false;
    const baseline = config ? JSON.stringify(config, null, 2) : jsonBaseline;
    setJsonBaseline(baseline);
    setDraft(baseline);
  }, [config, jsonBaseline]);

  const requestCloseJsonEditor = useCallback(() => {
    if (jsonEditorOpen && draft !== jsonBaseline) {
      setJsonLeaveOpen(true);
      return;
    }
    discardJsonEditor();
  }, [discardJsonEditor, draft, jsonBaseline, jsonEditorOpen]);

  const restoreJsonEditor = useCallback(() => {
    setDraft(jsonBaseline);
    setJsonMessage(null);
  }, [jsonBaseline]);

  const jsonIsDirty = jsonEditorOpen && draft !== jsonBaseline;

  return {
    editing,
    setEditing,
    draft,
    setDraft,
    jsonEditorOpen,
    jsonBaseline,
    jsonSaving,
    jsonLeaveOpen,
    jsonMessage,
    jsonEditorOpenRef,
    saveConfig,
    openJsonEditor,
    discardJsonEditor,
    requestCloseJsonEditor,
    restoreJsonEditor,
    jsonIsDirty,
    setJsonLeaveOpen,
  };
}
