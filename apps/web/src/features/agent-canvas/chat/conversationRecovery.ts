import { isV2ApiError } from "../../../api/agentCanvasApi.ts";
import type { UiMessageKey } from "../../../i18n/uiMessages.ts";
import type { AgentCanvasChatTurnV2 } from "../../../types-v2.ts";

function mediaReferenceMessage(code: string | null | undefined): UiMessageKey | null {
  switch (code) {
    case "media_reference_stale":
    case "proposal_reference_revision_stale":
      return "This media changed or is unavailable. Select it again.";
    case "media_reference_invalid":
      return "Remove duplicate or invalid references and select again.";
    case "guided_reference_model_incompatible":
      return "This model cannot use these references. Select fewer items or switch models.";
    case "capability_reference_plan_invalid":
      return "Remove media that this task cannot use, then send your request again.";
    default:
      return null;
  }
}

export function turnMediaReferenceMessage(
  turn?: AgentCanvasChatTurnV2 | null, activityCode?: string | null,
): UiMessageKey | null {
  const selected = turn?.request?.media_references;
  // Planning and proposal errors can also come from automatically chosen inputs.
  for (const code of [turn?.operation_failure?.code, activityCode, turn?.error_code]) {
    if (!code?.startsWith("media_reference_") && !(Array.isArray(selected) && selected.length)) continue;
    const message = mediaReferenceMessage(code);
    if (message) return message;
  }
  return null;
}

export type ConversationRecoveryScope =
  | "interaction"
  | "composer"
  | "context"
  | "timeline"
  | "workflow";

export interface ConversationRecoveryView {
  scope: ConversationRecoveryScope;
  title: string;
  message: string;
  technicalDetail: string | null;
  action: "retry" | "refresh" | "review" | "none";
}

const STALE_AUTHORITY_CODES = new Set([
  "brand_context_stale",
  "guided_interaction_stale",
  "guided_action_stale",
  "guided_action_superseded",
  "guidance_advance_stale",
  "guidance_revision_conflict",
  "journey_revision_conflict",
  "proposal_action_stale",
]);

function technicalDetail(error: unknown): string | null {
  if (isV2ApiError(error)) {
    const diagnostics: Record<string, unknown> = {
      status: error.status,
      code: error.code ?? null,
      message: error.message,
    };
    if (error.stage) diagnostics.stage = error.stage;
    if (error.details && Object.keys(error.details).length) diagnostics.details = error.details;
    if (error.violations?.length) diagnostics.violations = error.violations;
    if (error.suggestedActions?.length) diagnostics.suggested_actions = error.suggestedActions;
    return JSON.stringify(diagnostics, null, 2);
  }
  return error instanceof Error ? error.message : null;
}

function scopeCopy(scope: Exclude<ConversationRecoveryScope, "interaction">) {
  if (scope === "composer") {
    return {
      title: "Response could not be submitted",
      message: "Your message is still here. Try sending it again.",
    };
  }
  if (scope === "context") {
    return {
      title: "Context could not be updated",
      message: "Your current message context was preserved.",
    };
  }
  if (scope === "timeline") {
    return {
      title: "Conversation could not be refreshed",
      message: "The last available conversation is still shown.",
    };
  }
  return {
    title: "Agent workspace could not be refreshed",
    message: "Your current workspace state was preserved.",
  };
}

export function conversationRecoveryFromError(
  scope: Exclude<ConversationRecoveryScope, "interaction">,
  error: unknown,
  options: { retryable?: boolean } = {},
): ConversationRecoveryView {
  const copy = scopeCopy(scope);
  const detail = technicalDetail(error);

  if (scope === "composer" && isV2ApiError(error)) {
    const message = mediaReferenceMessage(error.code);
    if (message) return { scope, ...copy, message, technicalDetail: detail, action: "none" };
  }

  if (isV2ApiError(error) && error.code === "guidance_orphaned_stall") {
    return {
      scope,
      title: "Guided step requires recovery",
      message: "The guided operation is no longer active. Backend recovery is required before production can proceed.",
      technicalDetail: detail,
      action: "none",
    };
  }

  if (isV2ApiError(error) && error.code && STALE_AUTHORITY_CODES.has(error.code)) {
    return {
      scope,
      title: "Conversation state changed",
      message: "Review the latest state before trying again.",
      technicalDetail: detail,
      action: "review",
    };
  }

  const isPermissionFailure = isV2ApiError(error) && (error.status === 401 || error.status === 403);
  const isContractFailure = isV2ApiError(error) && error.status === 422;
  let action: ConversationRecoveryView["action"] = "none";
  if (!isPermissionFailure && !isContractFailure) {
    if (scope === "timeline" && options.retryable) action = "retry";
    else if (scope === "timeline" || scope === "workflow") action = "refresh";
    else if (options.retryable) action = "retry";
  }

  return {
    scope,
    ...copy,
    message: isContractFailure && scope === "composer"
      ? "Review your message and context before sending again."
      : copy.message,
    technicalDetail: detail,
    action,
  };
}
