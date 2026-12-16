import type { CatalogPreset } from "./provider-catalog/provider-presets";
import type { ProviderPayloadForm } from "../provider-payload";

type Preset = CatalogPreset;
type FormState = ProviderPayloadForm;

export type AddProviderModalState = {
  preset: Preset | null;
  form: FormState | null;
  saving: boolean;
  error: string;
  oauthMsg: string;
  oauthMsgTone: "ok" | "warn";
  endpointChoice: string;
  oauthTosPending: string | null;
};

export type AddProviderModalAction =
  | {
      type: "choose-preset";
      preset: Preset;
      form: FormState;
      endpointChoice: string;
    }
  | { type: "back" }
  | { type: "set-form"; form: FormState }
  | { type: "set-endpoint-choice"; choice: string }
  | { type: "set-saving"; saving: boolean }
  | { type: "set-error"; error: string }
  | { type: "set-oauth-msg"; msg: string; tone?: "ok" | "warn" }
  | { type: "set-oauth-tos-pending"; providerId: string | null }
  | { type: "use-oauth-login"; form: FormState }
  | { type: "use-api-key-instead"; form: FormState };

export function createInitialAddProviderState(
  initialCustom: boolean,
  customLabel: string,
): AddProviderModalState {
  const customPreset: Preset = {
    id: "custom",
    label: customLabel,
    adapter: "openai-chat",
    baseUrl: "",
    auth: "key",
  };
  return {
    preset: initialCustom ? customPreset : null,
    form: initialCustom
      ? {
          name: "",
          adapter: "openai-chat",
          baseUrl: "",
          authMode: "key",
          apiKey: "",
          apiKeyTransport: undefined,
          defaultModel: "",
          allowPrivateNetwork: false,
        }
      : null,
    saving: false,
    error: "",
    oauthMsg: "",
    oauthMsgTone: "ok",
    endpointChoice: "custom",
    oauthTosPending: null,
  };
}

export function addProviderModalReducer(
  state: AddProviderModalState,
  action: AddProviderModalAction,
): AddProviderModalState {
  switch (action.type) {
    case "choose-preset":
      return {
        ...state,
        preset: action.preset,
        form: action.form,
        endpointChoice: action.endpointChoice,
        error: "",
        oauthMsg: "",
        oauthMsgTone: "ok",
      };
    case "back":
      return {
        ...state,
        preset: null,
        form: null,
        endpointChoice: "custom",
        error: "",
        oauthMsg: "",
        oauthMsgTone: "ok",
      };
    case "set-form":
      return { ...state, form: action.form };
    case "set-endpoint-choice":
      return { ...state, endpointChoice: action.choice };
    case "set-saving":
      return { ...state, saving: action.saving };
    case "set-error":
      return { ...state, error: action.error };
    case "set-oauth-msg":
      return {
        ...state,
        oauthMsg: action.msg,
        oauthMsgTone: action.tone ?? state.oauthMsgTone,
      };
    case "set-oauth-tos-pending":
      return { ...state, oauthTosPending: action.providerId };
    case "use-oauth-login":
      return {
        ...state,
        form: action.form,
        error: "",
        oauthMsg: "",
        oauthMsgTone: "ok",
      };
    case "use-api-key-instead":
      return {
        ...state,
        form: action.form,
        oauthMsg: "",
        oauthMsgTone: "ok",
      };
    default:
      return state;
  }
}
