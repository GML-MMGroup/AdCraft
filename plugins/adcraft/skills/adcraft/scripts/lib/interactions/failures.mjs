const modelErrors = new Set([
  "model_default_not_configured", "model_selection_invalid", "model_not_found", "model_unavailable",
  "model_capability_mismatch", "model_adapter_unavailable", "model_conformance_required", "model_conformance_revoked",
  "agent_model_incompatible", "agent_model_policy_mismatch", "agent_model_unavailable", "agent_model_capability_mismatch",
  "structured_llm_unavailable", "model_automatic_policy_unsupported", "provider_credentials_missing", "provider_credentials_invalid",
]);

const temporary = {
  provider_rate_limited: "The provider’s rate limit was reached.",
  structured_llm_rate_limited: "The provider’s rate limit was reached.",
  structured_llm_provider_overloaded: "The provider is overloaded.",
  structured_llm_connection_failed: "AdCraft could not connect to the provider.",
  structured_llm_timeout: "The provider timed out.",
  provider_timeout: "The provider timed out.",
  gateway_timeout: "The provider timed out.",
  agent_provider_timeout: "The provider timed out.",
  agent_provider_transport_failed: "The request to the provider failed.",
  agent_deadline_exceeded: "The director ran out of time.",
  agent_run_interrupted: "The director was interrupted before saving a result.",
  agent_runtime_unavailable: "The director service is unavailable.",
};

function modelReason(code) {
  if (code === "provider_credentials_missing") return "The director’s provider key is missing.";
  if (code === "provider_credentials_invalid") return "The provider rejected the director’s key.";
  if (code === "model_default_not_configured") return "The director has no default text model.";
  return "The director cannot use the selected text model.";
}

// Some worker errors contain raw exceptions. Only publish short, plain explanations.
function humanMessage(message, code) {
  const text = message?.trim();
  if (!text || text === code || text.length > 1024 || /[\r\n{}_=\\]|(?:^|\s|:)\/|:\d+:\d+/.test(text)) return null;
  if (/\b(?:trace|stack|exception|authorization|bearer|basic |token|password|secret|cookie|api key|provider key|key\s*:|(?:sk|ms|pk)-)/i.test(text)
      || /[a-f0-9]{8}-[a-f0-9]{4}-|[\w+/-]{32,}/i.test(text)) return null;
  return text;
}

export function originalChat(turn) {
  if (turn.turn_kind !== "message") return null;
  const { text, mentioned_node_ids, mentioned_image_asset_ids } = turn.request;
  if (!text?.trim()) return null;
  return {
    message: text,
    ...(mentioned_node_ids?.length && { mention_node_ids: mentioned_node_ids }),
    ...(mentioned_image_asset_ids?.length && { references: mentioned_image_asset_ids }),
  };
}

export function safeCode(code) {
  return typeof code === "string" && /^[a-z][a-z0-9_]{0,119}$/.test(code) && !/[0-9a-f]{16}/.test(code) ? code : null;
}

export function turnFailure(turn, project, { chatInput, retryRefused, saved }) {
  const code = safeCode(turn.error_code ?? turn.operation_failure?.code);
  const setup = modelErrors.has(code);
  const balance = code === "agent_provider_insufficient_balance";
  const failure = turn.actionable_failure;
  const stalled = code === "proposal_option_not_found" || code === "guidance_orphaned_stall";
  const retry = !saved && !stalled && !setup && !balance && !retryRefused && turn.retryable
    && (!failure || (failure.user_action === "retry" && failure.retry_scope === "turn"));
  const chat = chatInput ?? originalChat(turn);
  const transient = Object.hasOwn(temporary, code);
  let reason = humanMessage(turn.error_message ?? turn.operation_failure?.message, code);
  if (setup) reason = modelReason(code);
  else if (code === "proposal_option_not_found") {
    reason = "The director could not find the chosen option.";
  } else if (code === "guidance_orphaned_stall") {
    reason = "The director is waiting for a question that has already closed.";
  } else if (balance) reason = "The provider has insufficient credit. Top up your account or switch providers.";
  else if (!reason || reason === "Agent provider transport failed." || reason === "Agent runtime failed.") {
    reason = transient ? temporary[code] : "The director could not finish this step.";
  }
  const next = [];
  const instructions = [reason];
  if (setup || balance) {
    const why = setup ? "In API Space, enter a valid provider key and choose a default text model for Agent."
      : "Check the provider or choose another default text model for Agent.";
    instructions.push(why);
    next.push({ tool: "adcraft_open", arguments: { page: "models" }, why });
  }
  if (saved || stalled) {
    const why = stalled
      ? "Review any saved drafts on the canvas. To restart guided planning, use a new project."
      : "Review the saved work on the canvas. Repeating this request could duplicate it.";
    instructions.push(why);
    next.push({ tool: "adcraft_open", arguments: { project_id: project.id, page: "canvas" }, why });
  } else if (retry) {
    instructions.push(transient ? "Wait a moment, then retry this step." : "You can retry this step.");
  } else if (chat) {
    const why = transient ? "Wait a moment, then send the message again."
      : setup || balance ? "Then send the same message again in this project."
      : "Make any needed changes, then send the message again.";
    instructions.push(why);
    next.push({ tool: "adcraft_chat", arguments: { ...chat, project_id: project.id }, why });
  } else {
    if (transient) instructions.push("Wait a moment before continuing.");
    instructions.push("Check the canvas for saved work, then send the director updated instructions.");
  }
  return { code, reason, prompt: instructions.join(" "), retry, next };
}
