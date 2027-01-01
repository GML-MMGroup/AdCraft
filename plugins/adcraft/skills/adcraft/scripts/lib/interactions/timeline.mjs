import { AdcraftError } from "../errors.mjs";
import { pendingFor } from "../interactions.mjs";
import { originalChat, safeCode, turnFailure } from "./failures.mjs";
import { checkPlanRuns, planState, planSummary, previewPlan } from "./plans.mjs";
import { readBrand } from "./brand.mjs";

export function workflowPath(project) {
  return `/api/v2/workflows/${encodeURIComponent(project.workflow_id)}`;
}

async function timelinePages(get) {
  let cursor = 0;
  const items = [];
  for (;;) {
    const page = await get("timeline", { after_seq: cursor, limit: 200 });
    items.push(...page.items);
    if (page.items.length < 200 || !(page.next_cursor > cursor)) return { ...page, items };
    cursor = page.next_cursor;
  }
}

async function optional(read) {
  try {
    return await read();
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

function currentWait(session) {
  const wait = session?.awaiting;
  const journey = session?.journey;
  if (["manual_node_run", "media_review"].includes(wait?.kind)
      && wait.stage !== journey.stage && wait.stage_revision < journey.stage_revision) return null;
  return wait;
}

async function currentCards(get, timeline, session) {
  const { items } = timeline;
  let awaiting = currentWait(session);
  const card = session?.interaction;
  let interaction = card?.status === "open" && (!awaiting?.interaction_id || awaiting.interaction_id === card.interaction_id)
    && !(card.kind === "media_review" && session.awaiting && !awaiting) ? card : null;
  const pointer = items.findLast(i => i.entry_type === "concept_proposal")?.metadata;
  const proposalId = interaction ? interaction.content.proposal_id : session?.active_proposal_id ?? pointer?.proposal_id;
  const bundleRef = items.findLast(i => i.entry_type === "decision_bundle")?.metadata;
  const [proposal, bundle] = await Promise.all([
    proposalId && !awaiting?.node_ids?.length ? optional(() => get(`proposals/${encodeURIComponent(proposalId)}`)) : null,
    !interaction && bundleRef?.bundle_id && (!bundleRef.status || bundleRef.status === "open")
      ? optional(() => get(`decision-bundles/${encodeURIComponent(bundleRef.bundle_id)}`)) : null,
  ]);
  const materialization = proposal?.materialization;
  // A requirements edit can rebase the question but supersede its proposal at the same time.
  const stuck = interaction && (interaction.expected_session_revision !== session.revision ||
    (awaiting?.interaction_id === interaction.interaction_id && proposal?.availability === "superseded"));
  if (!stuck && interaction && proposal && (proposal.availability !== "open" || materialization)) {
    interaction = null;
    awaiting = null;
  }
  const recommendations = pointer?.proposal_id === proposal?.proposal_id
    ? (pointer?.options ?? []).filter(o => o.recommended).map(o => o.option_id) : [];
  const recover = materialization?.status === "failed"
    && ["revise", "redesign"].includes(materialization.error?.actionable_failure?.user_action);
  const openProposal = proposal?.availability === "open" && !materialization ? proposal : null;
  return {
    interaction, awaiting, stuck, ...planState(items), materialization, proposalTurnId: proposal?.turn_id,
    recommendations, failedProposalKind: materialization?.status === "failed" ? proposal.proposal_kind : null,
    proposal: recover ? { ...proposal, actions: proposal.actions.filter(a => a.action === "revise_options") } : openProposal,
    bundle: bundle?.status === "open" ? bundle : null,
    actions: (timeline.current_session_actions ?? []).filter(a => a.state === "pending" && a.action !== "stop_guidance"),
    advance: timeline.guidance_advance_precondition,
  };
}

function inspectMedia(state, workflow) {
  const { interaction, awaiting } = state;
  if (interaction?.kind === "reference_source") {
    const ref = interaction.content;
    const node = workflow.nodes.find(n => n.node_id === ref.target_node_id);
    if (!node || node.revision !== ref.target_node_revision || node.status !== "draft"
        || node.creative_role !== (ref.reference_kind === "scene_main" ? "scene" : "character")
        || node.execution_mode === "source_only" || node.prompt_preparation?.status !== "queued"
        || (ref.occurrence_id && node.metadata?.occurrence_id !== ref.occurrence_id)) {
      state.canvasReason = "The draft for this reference has changed. Check the target on the canvas before uploading an image.";
    }
  } else if (interaction?.kind === "media_review") {
    const media = interaction.content;
    const node = workflow.nodes.find(n => n.node_id === media.node_id);
    if (!node || node.revision !== media.node_revision || node.output_asset_id !== media.asset_id
        || node.output_asset_version_id !== media.asset_version_id) {
      state.canvasReason = "The reviewed output has changed. Inspect the current version on the canvas before continuing.";
    }
  } else if (awaiting?.kind === "manual_node_run") {
    const nodes = awaiting.node_ids.map(id => workflow.nodes.find(n => n.node_id === id));
    if (nodes.some(n => !n || n.node_type === "editing" || n.execution_mode === "source_only")) {
      state.canvasReason = "One of the waiting nodes is missing or cannot be generated directly. Check the project on the canvas.";
      return;
    }
    const drafts = nodes.filter(n => ["draft", "failed"].includes(n.status));
    state.waitingRevisions = drafts.map(n => n.revision);
    state.retryFailed = drafts.some(n => n.status === "failed");
    state.awaiting = { ...awaiting, node_ids: drafts.map(n => n.node_id) };
  }
}

function turnOf(item, cards) {
  if (cards && item.entry_type === "concept_proposal" && item.metadata?.proposal_id === cards.proposal?.proposal_id) {
    return item.metadata?.turn_id ?? cards.proposalTurnId;
  }
  if (cards && item.entry_type === "decision_bundle" && item.metadata?.bundle_id === cards.bundle?.bundle_id) {
    return item.metadata?.turn_id ?? cards.bundle?.source_turn_id;
  }
  return item.metadata?.turn_id ?? item.metadata?.source_turn_id ?? item.action_receipt?.action_id ?? item.command_plan?.source_turn_id;
}

function replyText(items, cards) {
  const text = [];
  let previousType;
  for (const item of items) {
    if (item.speaker === "user") continue;
    if (item.metadata?.status === "failed" || item.action_receipt?.status === "failed") continue;
    if (item.entry_type === "message" && item.speaker !== "adcraft_video_agent") continue;
    if (!["message", "script_artifact", "action_receipt", "concept_proposal", "decision_bundle", "command_plan"].includes(item.entry_type)) continue;
    const block = planSummary(item.content || item.action_receipt?.summary);
    if (!block?.trim()) continue;
    // These notices also appear after skipping a reference or preparing ungenerated drafts.
    if (block === "The selected reference is applied and authoring has resumed."
        || block === "The Editing node is ready with the Ready Videos and BGM.") continue;
    // An open question already says what these notices ask for.
    if (cards.interaction && (block === "Run the current Drafts before continuing guided production."
        || block === "Choose a main product image to continue: upload one or generate one with the Agent.")) continue;
    // Some receipts repeat the assistant's exact message. Preserve genuine repeated message paragraphs.
    if (text.at(-1) !== block || (previousType === "message" && item.entry_type === "message")) text.push(block);
    previousType = item.entry_type;
  }
  return text.join("\n\n");
}

const running = turn => ["queued", "running"].includes(turn?.status);
const inFlight = delivery => ["queued", "leased", "retry_wait"].includes(delivery.status);

function working(turnId, reply = "") {
  return { view: { state: "working", reply, pending: null, turn_id: turnId ?? null } };
}

function needsFilm(session) {
  if (!session || session.status === "completed") return false;
  const { completion, journey } = session;
  return (completion?.editing_preparation === "prepared" || journey.stage === "editing")
    && !["queued", "exporting", "completed"].includes(completion?.export_status);
}

async function followTurns(timeline, cards, readTurn, { turn, continuationId, after }) {
  const turnId = turn?.turn_id;
  const { items, continuations = [] } = timeline;
  const session = timeline.guidance_session;
  const delivery = continuations.find(d => d.continuation_id === continuationId);
  const latest = items.findLast(i => i.metadata?.turn_id);
  // An earlier agent reply can arrive after a second user message.
  if (!turnId && after == null) {
    const lastUserId = items.findLast(i => i.speaker === "user" && i.metadata?.turn_id)?.metadata.turn_id;
    if (lastUserId && lastUserId !== latest?.metadata.turn_id
        && !items.some(i => i.speaker === "adcraft_video_agent" && turnOf(i, cards) === lastUserId)) {
      const outstanding = await optional(() => readTurn(lastUserId));
      if (running(outstanding)) return working(lastUserId);
    }
  }
  const action = session?.journey.active_action;
  const root = turnId ?? delivery?.continuation_turn_id ?? (after == null ? latest?.metadata.turn_id : null);
  const ids = new Set(root ? [root] : []);
  for (const d of continuations) {
    if (ids.has(d.source_turn_id)) ids.add(d.continuation_turn_id);
  }
  const user = root && items.find(i => i.speaker === "user" && i.metadata?.turn_id === root);
  const cursor = after ?? user?.sequence_no ?? (root ? null : timeline.next_cursor - 1);
  const parts = items.filter(item => {
    if (cursor != null && item.sequence_no <= cursor) return false;
    const owner = turnOf(item, cards);
    return !ids.size || ids.has(owner) || (cursor != null && !owner);
  });
  const reply = replyText(parts, cards);
  const related = id => (!turnId && !delivery) || ids.has(id);
  const active = continuations.findLast(d => inFlight(d) && related(d.continuation_turn_id));
  if (active) return working(active.continuation_turn_id, reply);
  const material = related(cards.materialization?.turn_id) ? cards.materialization : null;
  if (["queued", "working"].includes(material?.status)) return working(material.turn_id, reply);
  const failed = continuations.findLast(d => related(d.continuation_turn_id));
  const relatedFailure = failed?.status === "failed" && (ids.has(failed.continuation_turn_id) || !latest);
  const inferred = (material?.status === "failed" && material.turn_id)
    || (relatedFailure && failed.continuation_turn_id)
    || (turnId ?? (action?.turn_id && related(action.turn_id) ? action.turn_id : root));
  if (inferred && inferred !== turnId && (!turn || turn.status !== "failed")) {
    turn = await optional(() => readTurn(inferred)) ?? turn;
  }
  if (running(turn)) return working(turn.turn_id, reply);

  if (turn?.status === "failed" && !turn.actionable_failure) {
    const disposition = turn.operation_failure?.actionable_failure ?? material?.error?.actionable_failure
      ?? items.findLast(i => turnOf(i) === turn.turn_id && i.actionable_failure)?.actionable_failure;
    turn = { ...turn, actionable_failure: disposition };
  }
  const stageWorking = session?.journey.stage_status === "working" && (!action?.turn_id || related(action.turn_id));
  const waitingForDelivery = continuationId && !delivery && !reply;
  if (turn?.status === "failed") {
    // Keep earlier successful edits, but never echo raw worker errors from the timeline.
    const receipts = parts.filter(i => ["applied", "applied_with_run_error"].includes(i.action_receipt?.status));
    const drafts = receipts.some(i => i.action_receipt.created_node_ids?.length);
    const saved = replyText(receipts, cards) || (drafts ? "AdCraft saved a draft on the canvas." : "");
    return { turn, reply: saved, saved: receipts.length > 0, material };
  }
  return { turn, reply, material, waiting: stageWorking || waitingForDelivery };
}

export async function directorSnapshot(ctx, project, {
  turnId, continuationId, after, workflow, chatInput, refusedTurnId, deadline = Date.now() + 15_000,
} = {}) {
  const api = await ctx.getApi();
  const base = workflowPath(project);
  const get = async (route, query) => {
    if (ctx.signal?.aborted) throw new AdcraftError("cancelled", "The operation was cancelled.");
    const timeoutMs = Math.max(1, deadline - Date.now());
    const { data } = await api.get(`${base}/chat/${route}`, { query, timeoutMs, signal: ctx.signal });
    return data;
  };
  const readTurn = id => {
    if (id === "." || id === "..") throw new AdcraftError("invalid_turn", "Use a turn_id from adcraft_chat or adcraft_answer.");
    return get(`turns/${encodeURIComponent(id)}`);
  };
  const requested = turnId ? await readTurn(turnId) : null;
  if (running(requested)) return working(turnId);

  // Timeline includes the live guidance session on every page.
  const timeline = await timelinePages(get);
  const session = timeline.guidance_session;
  const action = session?.journey.active_action;
  const [cards, brand] = await Promise.all([
    currentCards(get, timeline, session),
    readBrand(api, project, { signal: ctx.signal, timeoutMs: Math.max(1, deadline - Date.now()) }),
  ]);
  if (brand?.working) return working(turnId);
  const progress = await followTurns(timeline, cards, readTurn, { turn: requested, continuationId, after });
  if (progress.view) return progress;
  const { turn, reply, saved, material, waiting } = progress;
  if (turn?.error_code === "agent_command_plan_expired" && cards.plan && cards.plan.plan_id === turn.request?.plan_id) {
    cards.expiredPlan = cards.plan;
    cards.plan = null;
  }
  const state = { ...cards, brand, session, turn, saved, cursor: timeline.next_cursor };
  if (cards.plan || cards.awaiting?.kind === "manual_node_run" || ["media_review", "reference_source"].includes(cards.interaction?.kind)) {
    const current = workflow ?? (await api.get(base, {
      signal: ctx.signal, timeoutMs: Math.max(1, deadline - Date.now()),
    })).data;
    inspectMedia(state, current);
    if (cards.plan) state.preview = previewPlan(cards.plan, current);
    if (state.awaiting?.kind === "manual_node_run" && !state.awaiting.node_ids.length) return working(null, reply);
  }
  if (material?.status === "failed" && state.proposal && state.proposal.actions.some(a => a.enabled)) {
    state.turn = null;
  }
  if (!brand?.pending && turn?.status === "failed" && !(cards.expiredPlan && turn.error_code === "agent_command_plan_expired")) {
    state.failure = turnFailure(turn, project, {
      chatInput: turn.turn_id === turnId ? chatInput : null, retryRefused: turn.turn_id === refusedTurnId, saved,
    });
  }
  if (!brand?.pending && turn?.status !== "failed" && session?.journey.stage_status !== "failed" && (session?.interaction?.status === "submitted"
      || timeline.current_session_actions?.some(a => a.state === "applying"))) {
    return working(action?.turn_id, reply);
  }
  const pending = pendingFor(state, project);
  if (!pending && waiting) return working(action?.turn_id, reply);
  const { failure } = state;
  const status = failure && (!pending || (pending.kind === "failed_turn" && !failure.retry)) ? "failed"
    : pending ? "needs_input" : "ready";
  const view = { state: status, reply, pending, turn_id: null };
  if (!reply && !failure && !turnId && after == null) {
    for (let i = timeline.items.length - 1; i >= 0 && !view.reply; i--) {
      const item = timeline.items[i];
      if (item.speaker === "user") break;
      if (item.speaker === "adcraft_video_agent" && ["message", "script_artifact"].includes(item.entry_type)) {
        view.reply = replyText([item], cards);
      }
    }
  }
  if (pending?.kind === "stuck") {
    view.reply = pending.prompt;
    view.next = [{ tool: "adcraft_open", arguments: { page: "canvas", project_id: project.id }, why: "Review the saved work." }];
  } else if (pending?.kind === "brand_retry") {
    view.error_code = safeCode(brand.panel.continuation.error_code);
    view.reply = pending.title + ". " + pending.prompt;
  } else if (failure) {
    view.error_code = failure.code;
    view.reply = [reply, failure.prompt].filter(Boolean).join("\n\n");
    if (failure.next.length) view.next = failure.next;
  } else if (status === "ready" && cards.expiredPlan) {
    const source = cards.expiredPlan.source_turn_id;
    const message = timeline.items.findLast(i => i.speaker === "user" && turnOf(i) === source);
    const original = turn?.turn_id === source ? turn : await optional(() => readTurn(source));
    const args = chatInput ?? (original && originalChat(original)) ?? (message && { message: message.content });
    view.reply = "This plan expired. Ask the director for a fresh plan before approving changes.";
    if (args) view.next = [{ tool: "adcraft_chat", arguments: { ...args, project_id: project.id }, why: view.reply }];
  } else if (status === "ready" && needsFilm(session)) {
    view.next = [{ tool: "adcraft_canvas", arguments: { project_id: project.id },
      why: "Check which drafts you can generate now. Once the clips and soundtrack are ready, export the film." }];
  }
  if (turnId && turn?.turn_kind === "command_action" && turn.request.action === "confirm") {
    state.runIds = await checkPlanRuns(ctx, project, turn.request.plan_id, timeline.items, view);
  }
  return { ...state, view };
}
