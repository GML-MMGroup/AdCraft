import { isV2ApiError } from "../../../api/agentCanvasApi.ts";
import type { ModelDefaultPurpose } from "../../../api/providerRegistry.ts";
import { uiMessages, type UiMessageKey } from "../../../i18n/uiMessages.ts";
import type { useTranslation } from "../../../i18n/useTranslation.ts";

const MISSING_DEFAULT = {
  image: "No default image model is configured. Choose one in API Space → Default models.",
  video: "No default video model is configured. Choose one in API Space → Default models.",
  audio: "No default audio model is configured. Choose one in API Space → Default models.",
  text: "No default text model is configured. Choose one in API Space → Default models.",
  agent: "No default Agent model is configured. Choose one in API Space → Default models.",
} satisfies Record<ModelDefaultPurpose, UiMessageKey>;

export function localizeCanvasError(message: string, t: ReturnType<typeof useTranslation>): string {
  return Object.hasOwn(uiMessages, message) ? t(message as UiMessageKey) : message;
}

const FRIENDLY_ERRORS: Record<string, string> = {
  editing_audio_role_invalid: "Editing needs a background music node. Add audio up to one hour long from Project assets.",
  editing_duplicate_bgm: "Disconnect the current background music before connecting another track.",
  canvas_binding_cycle: "This connection would create a dependency cycle.",
  canvas_cycle_detected: "This connection would create a dependency cycle.",
  canvas_connection_cycle: "This connection would create a dependency cycle.",
  canvas_connection_not_allowed: "These node types cannot be connected.",
  canvas_connection_incompatible: "These node types cannot be connected.",
  canvas_connection_duplicate: "These nodes are already connected.",
  canvas_binding_role_invalid: "This input role is not valid for the selected nodes.",
  canvas_input_role_invalid: "This input role is not valid for the selected nodes.",
  canvas_reference_limit_exceeded: "This node has reached the provider's reference limit.",
  provider_inputs_unsupported: "The selected provider cannot use these inputs.",
  provider_reference_delivery_unavailable: "The provider cannot currently receive this reference.",
  upstream_inputs_not_ready: "Required upstream nodes must be Ready before this node can run.",
  world_setting_projection_unavailable: "World Setting context is temporarily unavailable. Retry this node.",
  model_not_found: "The selected model is no longer in the local catalog.",
  model_unavailable: "The selected model is currently unavailable.",
  model_capability_mismatch: "The selected model cannot run this node with its current inputs.",
  provider_credentials_missing: "This model provider has no configured credential.",
  provider_credentials_invalid: "This model provider credential is not valid.",
  agent_model_incompatible: "The Agent default cannot perform this action.",
  model_catalog_sync_failed: "The provider model catalog could not be synchronized.",
  model_selection_invalid: "Choose a valid model selection before running this node.",
  provider_gateway_config_stale: "Provider gateway configuration is out of date. Synchronize models before retrying.",
  provider_gateway_unavailable: "The configured provider gateway is unavailable.",
  model_adapter_unavailable: "The selected model has no executable adapter.",
  model_conformance_required: "The selected model has not completed compatibility verification.",
  model_conformance_revoked: "Compatibility approval for the selected model has been revoked.",
  model_parameter_incompatible: "One or more parameters are not supported by the selected model.",
  reference_input_mode_unsupported: "The selected model cannot use the current reference input mode.",
  reference_count_exceeded: "The current references exceed the selected model's limit.",
  node_prompt_empty: "Enter a prompt before running this node.",
  node_prompt_preparation_incomplete: "Prompt preparation is still in progress. Try running this node again when it is ready.",
};

export function canvasAuthoringErrorMessage(error: unknown): string {
  if (!isV2ApiError(error)) {
    return error instanceof Error ? error.message : "The canvas operation could not be completed.";
  }
  if (error.code === "model_default_not_configured" || error.code === "model_not_configured") {
    const key = error.details.default_key;
    return typeof key === "string" && Object.hasOwn(MISSING_DEFAULT, key)
      ? MISSING_DEFAULT[key as ModelDefaultPurpose]
      : "No default model is configured for this node type. Choose one in API Space → Default models.";
  }
  if (error.code === "binding_model_incompatible") {
    const models = Array.isArray(error.details.compatible_model_ids)
      ? error.details.compatible_model_ids.filter((value): value is string => typeof value === "string")
      : [];
    return models.length
      ? `The selected model cannot use this input. Choose ${models.join(", ")}.`
      : "The selected model cannot use this input. Choose a compatible model.";
  }
  return (error.code && FRIENDLY_ERRORS[error.code]) || error.message;
}
