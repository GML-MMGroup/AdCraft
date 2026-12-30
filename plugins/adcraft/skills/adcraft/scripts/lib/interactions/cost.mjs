import { AdcraftError } from "../errors.mjs";
import { assessCost, loadModels, resolveModel } from "../models.mjs";
import { nodeParameters, runCost } from "../ops/draw.mjs";
import { executorFor, projectState } from "../ops/executor.mjs";
import { workflowPath } from "./timeline.mjs";

function existingNode(workflow, id) {
  const node = workflow.nodes.find(n => n.node_id === id);
  if (!node) throw new AdcraftError("node_not_found", "The generation target has changed. Check the canvas before continuing.");
  return node;
}

function automaticStage(state, action) {
  const content = state.interaction?.content;
  const stage = state.session?.journey.stage ?? state.advance?.journey_stage;
  if (["select", "custom", "delegate"].includes(action) && state.proposal) {
    const p = state.proposal;
    if (p.capability_id === "video_direction" || p.proposal_kind === "video") return "video";
    if (p.capability_id === "storyboard_design" || p.proposal_kind === "storyboard") return "storyboard";
    if ((content?.stage ?? stage) === "storyboard_grids") return "storyboard";
  }
  if (action === "accept" && content?.content_kind === "media_review") return "successors";
  if (["advance", "message", "retry", "resume_guidance", "submit", "answer", "skip", "select"].includes(action)) {
    if (stage === "videos") return "video";
    if (stage === "storyboard_grids") return "storyboard";
    if (state.materialization?.status === "failed") {
      if (state.failedProposalKind === "video") return "video";
      if (state.failedProposalKind === "storyboard") return "storyboard";
    }
    if (state.turn?.status === "failed" && state.turn.request?.capability_id === "video_direction") return "video";
  }
  return null;
}

function storyboardSuccessors(state, workflow, drafts, explicit) {
  const successors = drafts.filter(n => !explicit.includes(n)
    && ["storyboard_video", "storyboard_sequence"].includes(n.creative_role));
  const roles = new Set([...explicit, ...successors].map(n => n.creative_role));
  if (state.interaction?.kind === "media_review") {
    roles.add(existingNode(workflow, state.interaction.content.node_id).creative_role);
  }
  if (roles.has("storyboard_sequence") && !roles.has("storyboard_video")) successors.push({ node_type: "video" });
  return successors;
}

function plannedRuns(state, workflow, drafts, stage) {
  const goal = state.session?.goal.explicit_constraints;
  const constraints = { ...goal?.required_video_parameters, ...goal };
  const resolution = constraints.output_resolution ?? constraints.resolution;
  const duration = constraints.duration_seconds;
  const parameters = resolution ? { resolution } : {};
  if (stage === "video") {
    const count = constraints.video_segment_count;
    const seconds = duration > 0 && count > 0 ? duration / count : 5;
    parameters.duration_seconds = Math.max(1, Math.min(15, Math.round(seconds)));
    return [{ node_type: "video", parameters }];
  }

  // Until a storyboard plan exists, use the server's 15-second maximum per sequence.
  // It can run both a grid and a video per sequence, plus their draft source nodes.
  const grids = drafts.filter(n => n.creative_role === "storyboard_sequence");
  const videos = drafts.filter(n => n.creative_role === "storyboard_video");
  const counts = [constraints.storyboard_sequence_count, constraints.video_segment_count].filter(Number.isInteger);
  const segments = Math.max(1, ...counts, Math.ceil((duration || 0) / 15) || 1,
    grids.length, videos.length);
  const inputs = new Set(state.proposal?.proposed_references.filter(r => r.source_kind === "node").map(r => r.source_id));
  // Prompt promotion follows enabled node bindings transitively, including sources of the proposed references.
  const targets = new Set([...inputs, ...grids.map(n => n.node_id), ...videos.map(n => n.node_id)]);
  for (const id of targets) {
    for (const binding of workflow.bindings) {
      const source = binding.source.source_node_id;
      if (binding.enabled === false || binding.target_node_id !== id || !source) continue;
      targets.add(source);
      inputs.add(source);
    }
  }
  const sources = drafts.filter(n => inputs.has(n.node_id) && !grids.includes(n) && !videos.includes(n)
    && ["image", "video", "audio"].includes(n.node_type));
  const nodes = [...sources, ...grids, ...videos];
  if (segments > grids.length) nodes.push({ node_type: "image", count: segments - grids.length });
  if (segments > videos.length) nodes.push({ node_type: "video", count: segments - videos.length, parameters });
  return nodes;
}

function explicitRuns(state, workflow, action) {
  if (state.view.pending.kind === "command_plan") {
    return action === "confirm" ? state.preview.runs : [];
  }
  if (action === "run") {
    const nodes = state.view.pending.node_ids.map(id => existingNode(workflow, id));
    // Admission prices the selection. Here we also need to catch downstream storyboard generation.
    return nodes.some(n => n.creative_role === "storyboard_sequence") ? nodes : [];
  }
  if (state.interaction?.kind === "media_review" && ["retry", "replace"].includes(action)) {
    // The review service patches and starts the same node even in manual mode.
    return [existingNode(workflow, state.interaction.content.node_id)];
  }
  return [];
}

async function automaticRuns(ctx, project, state, workflow, action, explicit) {
  const stage = explicit.some(n => n.creative_role === "storyboard_sequence") ? "successors"
    : explicit.length ? null : automaticStage(state, action);
  if (!stage) return [];
  const api = await ctx.getApi();
  const { data: settings } = await api.get(`${workflowPath(project)}/agent-settings`, { signal: ctx.signal });
  if (settings.media_execution_mode === "manual") return [];
  if (settings.media_execution_mode !== "automatic") {
    throw new AdcraftError("unexpected_response", "Check the project’s media execution mode before continuing.");
  }
  const drafts = workflow.nodes.filter(n => n.status === "draft" && n.execution_mode !== "source_only");
  return stage === "successors" ? storyboardSuccessors(state, workflow, drafts, explicit)
    : plannedRuns(state, workflow, drafts, stage);
}

export async function answerCost(ctx, project, state, workflow, action) {
  const explicit = explicitRuns(state, workflow, action);
  const automatic = await automaticRuns(ctx, project, state, workflow, action, explicit);
  if (!explicit.length && !automatic.length) return null;
  // Count existing storyboard nodes before filtering. Only future nodes inherit the project default.
  const execution = await projectState(ctx, project);
  const nodes = [...explicit, ...automatic].filter(node => executorFor(execution, node.node_id) === "provider");
  if (!nodes.length) return null;
  const catalog = await loadModels(ctx);
  const items = [];
  for (const node of nodes) {
    const parameters = nodeParameters(node, workflow.bindings.filter(b => b.enabled !== false && b.target_node_id === node.node_id));
    const model = await resolveModel(ctx, {
      media: node.node_type, model: node.model_selection_mode === "explicit" ? node.model_ref : undefined,
      duration_seconds: parameters.duration_seconds,
    }, catalog);
    items.push({ model, parameters, count: node.count ?? 1 });
  }
  const cost = action === "run" ? await runCost(ctx, workflow, nodes, items, catalog, null, execution) : assessCost(items);
  return { ...cost, estimate: automatic.some(n => !n.node_id) };
}
