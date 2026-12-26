import { useCallback, useEffect, useRef, useState } from "react";

import {
  formatInsufficientRoleMessage,
  parseInsufficientRoleBody,
} from "../fetch-json";
import type { TFn } from "../i18n/shared";
import { buildConfigMergePatch } from "./json-config-patch";

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface Config {
  configRevision?: string;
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
  apiBase: string;
  config: Config | null;
  notify: (msg: string, ok?: boolean) => void;
  fetchConfig: () => Promise<void>;
  fetchProviderQuotas: (refresh?: boolean) => Promise<void>;
  onSaved: () => void;
  t: TFn;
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
  const jsonEditorOpenRef = useRef(false);
  const jsonSavingRef = useRef(false);
  const draftRef = useRef("");

  const updateDraft = useCallback((value: string) => {
    draftRef.current = value;
    setDraft(value);
  }, []);

  useEffect(() => {
    if (config && !jsonEditorOpenRef.current) {
      const serialized = JSON.stringify(config, null, 2);
      draftRef.current = serialized;
      setDraft(serialized);
      setJsonBaseline(serialized);
    }
  }, [config]);

  const saveConfig = useCallback(async (): Promise<boolean> => {
    if (jsonSavingRef.current) return false;
    jsonSavingRef.current = true;
    setJsonSaving(true);
    const submittedDraft = draft;
    let parsed: Record<string, unknown>;
    let baselineParsed: Record<string, unknown>;
    let patch: ReturnType<typeof buildConfigMergePatch>;
    try {
      const candidate = JSON.parse(submittedDraft) as unknown;
      if (!isPlainJsonObject(candidate))
        throw new Error("top-level JSON value must be an object");
      parsed = candidate;
      const baselineCandidate = JSON.parse(jsonBaseline) as unknown;
      if (!isPlainJsonObject(baselineCandidate)) {
        throw new Error("JSON editor baseline must be an object");
      }
      baselineParsed = baselineCandidate;
      patch = buildConfigMergePatch(baselineParsed, parsed);
    } catch {
      notify(t("prov.invalidJson"), false);
      jsonSavingRef.current = false;
      setJsonSaving(false);
      return false;
    }
    try {
      const res = await fetch(`${apiBase}/api/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...patch,
          baseConfigRevision: baselineParsed.configRevision,
        }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        const roleErr = parseInsufficientRoleBody(res.status, data);
        notify(
          roleErr
            ? formatInsufficientRoleMessage(
                roleErr.requiredRole,
                roleErr.role,
                t,
              )
            : data.error || t("prov.saveFailed"),
          false,
        );
        return false;
      }
      const updatedConfig = (await res
        .json()
        .catch(() => undefined)) as unknown;
      const nextBaseline = isPlainJsonObject(updatedConfig)
        ? updatedConfig
        : parsed;
      const hasConcurrentEdits =
        jsonEditorOpenRef.current && draftRef.current !== submittedDraft;
      notify(
        t(hasConcurrentEdits ? "prov.savedConcurrentEdits" : "prov.saved"),
        true,
      );
      setEditing(false);
      if (!hasConcurrentEdits) {
        setJsonEditorOpen(false);
        jsonEditorOpenRef.current = false;
      }
      setJsonLeaveOpen(false);
      setJsonBaseline(JSON.stringify(nextBaseline, null, 2));
      fetchConfig();
      fetchProviderQuotas(true);
      onSaved();
      return true;
    } catch {
      notify(t("prov.saveFailed"), false);
      return false;
    } finally {
      jsonSavingRef.current = false;
      setJsonSaving(false);
    }
  }, [
    apiBase,
    draft,
    jsonBaseline,
    fetchConfig,
    fetchProviderQuotas,
    notify,
    onSaved,
    t,
  ]);

  const openJsonEditor = useCallback(() => {
    const baseline = config ? JSON.stringify(config, null, 2) : draft;
    setJsonBaseline(baseline);
    draftRef.current = baseline;
    setDraft(baseline);
    setJsonLeaveOpen(false);
    setJsonEditorOpen(true);
    jsonEditorOpenRef.current = true;
  }, [config, draft]);

  const discardJsonEditor = useCallback(() => {
    setJsonLeaveOpen(false);
    setJsonEditorOpen(false);
    jsonEditorOpenRef.current = false;
    const baseline = config ? JSON.stringify(config, null, 2) : jsonBaseline;
    setJsonBaseline(baseline);
    draftRef.current = baseline;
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
    draftRef.current = jsonBaseline;
    setDraft(jsonBaseline);
  }, [jsonBaseline]);

  const jsonIsDirty = jsonEditorOpen && draft !== jsonBaseline;

  return {
    editing,
    setEditing,
    draft,
    setDraft: updateDraft,
    jsonEditorOpen,
    jsonBaseline,
    jsonSaving,
    jsonLeaveOpen,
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
