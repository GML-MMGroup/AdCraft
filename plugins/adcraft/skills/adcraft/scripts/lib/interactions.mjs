import { createHash } from "node:crypto";
import { AdcraftError } from "./errors.mjs";
import { planSummary } from "./interactions/plans.mjs";
import {
  answersFor, guidedPending, guidedSubmission, questionInstructions, questionsFor, validateGuidedInput,
} from "./interactions/guided.mjs";

const action = (name, label, needs = null) => ({ name, label, needs });
const openCanvas = action("open_canvas", "Review on the canvas");
const choices = (options, prompt) => ({
  key: "Q1", prompt, multiple: false, allows_text: false,
  options: options.map((item, i) => ({
    key: String.fromCharCode(65 + i), label: item.title, description: item.public_summary, recommended: item.recommended ?? false,
  })),
});

function card(id, kind, title, prompt, actions, how_to_answer, questions = [], node_ids = []) {
  return { id, kind, title, prompt, questions, actions, node_ids, how_to_answer };
}

function onCanvas(id, kind, title, reason, nodeIds = []) {
  return card(id, kind, title, reason, [openCanvas], 'Use action "open_canvas" to review this in AdCraft.', [], nodeIds);
}

const proposalActions = {
  select_option: ["select", "choices"],
  revise_options: ["revise", "text"],
  exclude_element: ["exclude", null],
  delegate_choice: ["delegate", null],
};

// Only open proposals need an answer. Custom directions go through the guided concept route.
function proposalCard(proposal, recommendations) {
  const actions = new Map();
  for (const descriptor of proposal.actions) {
    if (!descriptor.enabled || !proposalActions[descriptor.action]) continue;
    const [name, needs] = proposalActions[descriptor.action];
    actions.set(name, action(name, descriptor.label, needs));
  }
  const prompt = proposal.proposal_purpose || `Choose a direction for the ${proposal.proposal_kind.replaceAll("_", " ")}.`;
  const title = proposal.capability_display_name || "Creative proposal";
  const refs = proposal.proposed_references;
  const ids = [...new Set([proposal.target_node_id, ...refs.filter(r => r.source_kind === "node").map(r => r.source_id)].filter(Boolean))];
  if (!actions.size) return onCanvas(proposal.proposal_id, "proposal", title,
    "The director has no enabled chat actions for this proposal. Review its status on the canvas.", ids);
  const help = ["Use only a listed action."];
  if ([...actions.values()].some(a => a.needs === "choices")) help.push('Send one option key in choices, e.g. ["B"].');
  if (refs.length && actions.has("select")) {
    help.push(`Selection uses the proposed references (${refs.map(r => r.display_name).join(", ")}). Use "open_canvas" to change them.`);
    actions.set("open_canvas", openCanvas);
  }
  if (actions.has("revise")) help.push('Use "revise" with text to request new options.');
  if (actions.has("delegate")) help.push('Use "delegate" only if the user wants the director to choose.');
  if (actions.has("exclude")) help.push('"exclude" omits this element.');
  return card(proposal.proposal_id, "proposal", title, prompt, [...actions.values()], help.join(" "),
    [choices(proposal.options.map(o => ({ ...o, recommended: recommendations.includes(o.option_id) })), prompt)], ids);
}

function interactionCard({ interaction, proposal, session }) {
  const content = interaction.content;
  if (content.content_kind === "media_review" && session.journey.journey_policy_id === "proposal_submit_auto_result_v1") {
    return onCanvas(interaction.interaction_id, "media_review", interaction.title,
      "This project handles media results automatically and does not accept chat reviews. Check the output on the canvas.",
      [content.node_id]);
  }
  return guidedPending(interaction, proposal);
}

function planCard(plan, { ids, targets, unsafe, lookup }) {
  const reject = action("reject", "Decline these changes");
  if (targets.includes(undefined)) return card(plan.plan_id, "command_plan", "Review canvas changes",
    "A target of this plan is missing. Ask the director for a new plan.", [openCanvas, reject],
    'Use "open_canvas" to check the current canvas or "reject" to decline this plan.', [], ids);
  const label = ref => lookup(ref)?.title || ref.node_id || ref.asset_id;
  const promptFor = ref => {
    const node = lookup(ref);
    const text = node.generation_prompt || node.summary_prompt;
    if (!text || text === node.title) return "";
    return " — " + (text.length > 1600 ? text.slice(0, 1600) + "… (prompt shortened)" : text);
  };
  const names = plan.operations.map(op => {
    switch (op.operation_type) {
      case "create_draft_node": return `Create ${op.node_type} draft “${label(op)}”${promptFor(op)}`;
      case "request_node_run": {
        if (op.node.node_id) return `Start generation for ${label(op.node)}${promptFor(op.node)}`;
        const step = plan.operations.findIndex(item => item.operation_id === op.node.operation_id) + 1;
        return `Start generation for “${label(op.node)}” (step ${step})`;
      }
      case "create_binding": return `Connect ${label(op.source)} to ${label(op.target)} as ${op.binding_kind.replaceAll("_", " ")}`;
      case "patch_editable_node": return `Edit ${label(op.node)}`;
      case "delete_node": return `Delete ${label(op.node)}`;
      case "patch_binding": return `Change connection ${op.binding_id}`;
      case "delete_binding": return `Remove connection ${op.binding_id}`;
    }
  });
  const prompt = [planSummary(plan.target_summary), ...names.map((name, i) => `${i + 1}. ${name}`)].filter(Boolean).join("\n");
  return card(plan.plan_id, "command_plan", "Confirm canvas changes", prompt,
    [unsafe ? openCanvas : action("confirm", "Apply these changes"), reject],
    unsafe
      ? 'This plan can overwrite or delete existing work. Use "open_canvas" to inspect and approve it there, or "reject" to decline.'
      : 'Ask the user to approve this exact plan. Use "confirm" to apply it or "reject" to decline.', [], ids);
}

function guidanceCard(actions) {
  const first = actions[0];
  if (first.action === "set_creative_authority") {
    const prompt = "Who should choose the creative direction?";
    return card(first.action_id, "guided_action", "Creative control", prompt, [action("select", "Choose who leads", "choices")],
      'Send action "select" and one key in choices, e.g. ["A"]. Let the user choose who leads.',
      [choices(actions.map(a => ({ title: a.label, public_summary: a.authority === "user"
        ? "The user supplies the creative direction." : "The director makes creative choices." })), prompt)]);
  }
  return card(first.action_id, "guided_action", first.label, first.reason,
    [action(first.action, first.label)], `Use action "${first.action}" only if the user requests it.`);
}

function failedCard(turn, { prompt, retry, next }) {
  if (!retry && next.length) return null;
  if (!retry) return onCanvas(turn.turn_id, "failed_turn", "Director turn failed", prompt);
  return card(turn.turn_id, "failed_turn", "Retry the director’s last step?", prompt, [action("retry", "Retry this turn")],
    'Ask the user before using "retry". The director will repeat the failed step with the same input.');
}

function milestoneCard({ advance, awaiting, session }) {
  const id = awaiting?.awaiting_id ?? advance.source_id;
  const stage = (advance?.journey_stage ?? awaiting.stage).replaceAll("_", " ");
  const title = `Continue production at ${stage}?`;
  if (advance) return card(id, "milestone_idle", title, session?.goal.summary || title,
    [action("advance", "Continue to the next creative step")],
    'Use "advance" to continue the current plan after the user agrees. To change the plan, send their words with adcraft_chat.');
  if (awaiting.resume_policy === "next_user_message") {
    return card(id, "milestone_idle", title, "What would you like the director to do next?",
      [action("message", "Give the director guidance", "text")],
      'Use action "message" and put the user’s full instruction in text.');
  }
  return onCanvas(id, "milestone_idle", title,
    "AdCraft requires an explicit resume and has not supplied an advance command. Resume the project on the canvas.");
}

// A message can restart stalled storyboard prompt preparation. Chat has no confirm_cost field,
// so offer the same message as an answer only while the server is still at that checkpoint.
export function storyboardResume(session, canvasOnly = false) {
  const journey = session?.journey;
  if (session?.status !== "active" || journey.stage !== "storyboard_grids" || journey.stage_status === "working"
      || session.awaiting?.requires_user_action || session.interaction || session.active_proposal_id) return null;
  const id = `resume_${session.session_id}_${journey.stage_revision}_${session.revision}`;
  const title = "Resume storyboard production?";
  if (canvasOnly) return onCanvas(id + "_canvas", "milestone_idle", title,
    "This message can restart automatic video generation. Send it on the canvas because the answer tool cannot carry these mentions, files or long text.");
  return card(id, "milestone_idle", title,
    "Sending this message may restart automatic storyboard and video generation.",
    [action("message", "Send this message and resume production", "text")],
    'After approval, call adcraft_answer with the exact arguments in next, including cost_id and the original text.');
}

function nextCard(state) {
  const { interaction, proposal, bundle, plan, actions, awaiting, advance, turn } = state;
  if (state.saved && (!interaction || state.stuck)) return null;
  if (state.brand?.pending) return state.brand.pending;
  if (state.stuck) return onCanvas(interaction.interaction_id, "stuck", "Review the saved work",
    "This step is stuck in AdCraft. The project changed and AdCraft can no longer accept this question’s answers. Review the saved work on the canvas.");
  if (state.canvasReason) {
    return onCanvas(interaction?.interaction_id ?? awaiting.awaiting_id, interaction?.kind ?? awaiting.kind,
      interaction?.title ?? "Review the waiting nodes", state.canvasReason,
      interaction ? [interaction.content.node_id ?? interaction.content.target_node_id] : awaiting.node_ids);
  }
  if (interaction) return interactionCard(state);
  if (state.brand) return onCanvas("brand", "brand_review", "Review the brand project",
    "Brand decisions are still open. Review the remaining steps on the canvas before starting production.");
  if (awaiting?.kind === "manual_node_run") {
    return card(awaiting.awaiting_id, "manual_node_run", "Generate the waiting drafts?",
      "The director is waiting for these canvas nodes to finish. Review them with adcraft_canvas first.",
      [action("run", state.retryFailed ? "Run drafts and retry failed nodes" : "Run the listed nodes"), openCanvas],
      'After approval use "run" to generate exactly node_ids, or "open_canvas" to review and run them by hand.',
      [], awaiting.node_ids);
  }
  if (awaiting?.interaction_id) return onCanvas(awaiting.interaction_id, awaiting.kind, "Review the current question",
    "AdCraft is waiting for an interaction but did not return its fields. Check the latest card on the canvas.");
  if (bundle) return card(bundle.bundle_id, "decision_bundle", bundle.title, bundle.introduction,
    [action("submit", "Submit all answers", "choices"), action("skip", "Skip this entire set of decisions")],
    `Use "submit" for a complete set of answers, or "skip" for the entire set. ${questionInstructions(bundle.questions)}`,
    questionsFor(bundle.questions));
  if (plan) return planCard(plan, state.preview);
  if (turn && state.failure) return failedCard(turn, state.failure);
  if (proposal) return proposalCard(proposal, state.recommendations);
  if (actions.length) return guidanceCard(actions);
  if (advance || awaiting?.kind === "milestone_idle") return milestoneCard(state);
  return null;
}

export function pendingFor(state, project) {
  const pending = nextCard(state);
  if (!pending) return null;
  // Revisions may advance without changing the choices. Invalidate old letters only when the card or mapping changes.
  const content = state.interaction?.content;
  const rows = content?.questions ?? content?.rows ?? state.bundle?.questions;
  const identity = [pending, content?.options?.map(o => o.option_id), content?.form_id, content?.question_id,
    content?.target_node_revision, content?.node_revision, content?.asset_version_id, content?.occurrence_id,
    rows?.map(q => [q.question_id, q.options.map(o => o.option_id)]), state.proposal?.options.map(o => o.option_id),
    state.proposal?.proposed_references, state.actions.map(a => a.action_id), state.plan?.operation_fingerprint,
    state.preview?.targets.map(n => n?.revision), state.waitingRevisions, content?.context_digest,
    state.brand?.panel.treatment_document?.content_digest, state.brand?.panel.continuation?.attempt_count,
    content?.proposal_id, state.proposal?.target_node_revision];
  const tag = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
  pending.id = pending.kind === "failed_turn" ? `failure_${tag}` : `${pending.id}.${tag}`;
  pending.how_to_answer = `Ask the user, then call adcraft_answer with project_id "${project.id}", pending_id "${pending.id}" and the chosen action. ${pending.how_to_answer}`;
  return pending;
}

function invalid(message) {
  throw new AdcraftError("invalid_answer", message, { hint: "Follow the current question’s how_to_answer instructions." });
}

function optionIndex(pending, input) {
  const key = input.choices?.[0]?.replace(/^Q1=/, "");
  const index = pending.questions[0].options.findIndex(o => o.key === key);
  if (input.choices?.length !== 1 || index < 0) invalid("Send exactly one listed option key in choices.");
  return index;
}

export function answerAction(state, pending, input) {
  if (state.interaction && !state.brand?.pending && !["open_canvas", "revise"].includes(input.action)
      && !pending.actions.every(a => a.name === "open_canvas")) {
    return validateGuidedInput(state.interaction, input, state.proposal);
  }
  const name = input.action ?? (input.choices?.length ? pending.actions.find(a => a.needs === "choices")?.name
    : input.text ? pending.actions.find(a => a.needs === "text")?.name : null);
  const selected = pending.actions.find(a => a.name === name);
  if (!selected) invalid("Choose an action listed on the current question.");
  if (input.files?.length) invalid("This action does not accept files.");
  if (selected.needs !== "choices" && input.choices?.length) invalid("This action does not accept choices.");
  if (selected.needs === "text") {
    if (!input.text?.trim()) invalid("Include the user’s instruction in text.");
  } else if (input.text && name !== "submit") invalid("This action does not accept text.");
  return name;
}

function proposalRequest(proposal, pending, input) {
  const type = Object.keys(proposalActions).find(key => proposalActions[key][0] === input.action);
  const option = proposalActions[type][1] === "choices" ? proposal.options[optionIndex(pending, input)] : null;
  const descriptor = proposal.actions.find(d => d.enabled && d.action === type && (!d.option_id || d.option_id === option?.option_id));
  if (!descriptor) invalid("That proposal action is not available for this choice.");
  const json = { action: type, action_id: descriptor.action_id, expected_session_revision: descriptor.expected_session_revision };
  if (option) json.option_id = option.option_id;
  if (type === "select_option") json.accepted_references = proposal.proposed_references;
  if (type === "revise_options") json.instruction = input.text;
  return { route: `proposals/${encodeURIComponent(proposal.proposal_id)}/actions`, json };
}

export function answerRequest(state, pending, input, references, workflow) {
  const { interaction, proposal, plan, actions, bundle, advance, turn, session } = state;
  const { action } = input;
  if (interaction && action !== "revise") return {
    route: `interactions/${encodeURIComponent(interaction.interaction_id)}/submit`,
    json: guidedSubmission(interaction, input, references, proposal),
  };
  switch (pending.kind) {
    case "proposal":
    case "concept_choice":
      return proposalRequest(proposal, pending, input);
    case "decision_bundle":
      return {
        route: `decision-bundles/${encodeURIComponent(bundle.bundle_id)}/answers`,
        json: action === "skip" ? { action: "skip_bundle", expected_revision: bundle.revision }
          : { action, expected_revision: bundle.revision, answers: answersFor(bundle.questions, input) },
      };
    case "command_plan":
      return { route: `command-plans/${encodeURIComponent(plan.plan_id)}/actions`, json: { action } };
    case "guided_action": {
      const selected = actions[action === "select" ? optionIndex(pending, input) : 0];
      const json = { confirmed: true };
      if (selected.action === "set_creative_authority") Object.assign(json, {
        action: selected.action, authority: selected.authority, expected_session_revision: selected.expected_session_revision,
      });
      return { route: `guided-actions/${encodeURIComponent(selected.action_id)}/apply`, json };
    }
    case "milestone_idle":
      return action === "advance"
        ? { route: "guidance/advance", json: { precondition: advance },
            idempotencyKey: `guidance-advance:${workflow.workflow_id}:${advance.authority_digest}` }
        : { route: "messages", json: { text: input.text, mentioned_node_ids: [], mentioned_image_asset_ids: [] } };
    case "failed_turn":
      return { route: `turns/${encodeURIComponent(turn.turn_id)}/retry`,
        json: { expected_session_revision: session?.revision ?? 0, expected_workflow_revision: workflow.revision } };
    default:
      invalid("This step needs to be completed on the canvas.");
  }
}
