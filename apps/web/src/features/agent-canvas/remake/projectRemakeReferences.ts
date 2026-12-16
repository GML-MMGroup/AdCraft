import type { AgentCanvasWorkflowV2, CanvasNodeV2, CanvasPositionV2 } from "../../../types-v2";
import { uiMessages } from "../../../i18n/uiMessages";
import type { AgentCanvasFlowNode } from "../canvas/AgentCanvasNode";
import { findAvailableCanvasPosition } from "../canvas/canvasGraphModel";
import { AGENT_CANVAS_NODE_VERTICAL_GAP, UNKNOWN_IMAGE_NODE_SIZE, agentCanvasNodeSize } from "../canvas/nodeGeometry";
import { AGENT_CANVAS_ROLE_CONTRACT_VERSION } from "../model/nodeDefaults";
import { remakeSlots } from "./remakePrompt";

const noReferences = { cards: [] as AgentCanvasFlowNode[], sources: new Map<string, string>() };

export function remakeImagePosition(base: CanvasPositionV2, segmented: boolean, imageIndex: number) {
  return {
    x: base.x - (segmented ? 960 : 480),
    y: base.y + 270 + imageIndex * (UNKNOWN_IMAGE_NODE_SIZE.height + AGENT_CANVAS_NODE_VERTICAL_GAP),
  };
}

// Earlier direct remakes pinned library versions on bindings without creating source
// nodes. Keep these cards out of the editable workflow, including during active runs.
export function projectRemakeReferences(workflow: AgentCanvasWorkflowV2 | null) {
  const direct = workflow?.bindings.filter(b =>
    b.enabled && b.input_role === "image_reference" && b.source.kind === "image_asset");
  if (!workflow || !direct?.length) return noReferences;

  const cards: AgentCanvasFlowNode[] = [];
  const sources = new Map<string, string>();
  const occupied = [...workflow.nodes];
  for (const binding of direct) {
    const { source } = binding;
    if (source.kind !== "image_asset" || !source.source_asset_version_id) continue;
    const target = workflow.nodes.find(n => n.node_id === binding.target_node_id);
    if (target?.creative_role !== "general_video") continue;
    const segmented = Boolean(target.structured_content.remake_operation_id);
    if (!segmented && target.title !== "Remake a video" && target.title !== uiMessages["Remake a video"]) continue;
    const asset = workflow.assets.find(a => a.asset_id === source.source_asset_id
      && a.version_id === source.source_asset_version_id && a.media_type === "image" && a.status === "ready");
    if (!asset) continue;
    const existing = occupied.find(n => n.node_type === "image" && n.status === "ready"
      && n.output_asset_id === asset.asset_id && n.output_asset_version_id === asset.version_id);
    if (existing) {
      sources.set(binding.binding_id, existing.node_id);
      continue;
    }
    const id = `remake-ref-${binding.binding_id}`;
    const index = workflow.bindings.filter(b => b.enabled && b.target_node_id === target.node_id
      && b.input_role === "image_reference" && b.order < binding.order).length;
    const position = findAvailableCanvasPosition(occupied, remakeImagePosition(target.position, segmented, index),
      { assets: workflow.assets, candidateNodeType: "image", candidateDimensions: asset });
    const node: CanvasNodeV2 = {
      node_id: id, workflow_id: workflow.workflow_id, node_type: "image", creative_role: "general_image",
      role_contract_version: AGENT_CANVAS_ROLE_CONTRACT_VERSION, title: binding.label || asset.display_name,
      status: "ready", execution_mode: "source_only", position, revision: 1,
      output_asset_id: asset.asset_id, output_asset_version_id: asset.version_id,
      structured_content: { remake_reference_role: remakeSlots[binding.order] },
      summary_prompt: null, generation_prompt: null, prompt_presentation: null, prompt_preparation: null,
      model_id: null, model_selection_mode: "default", model_ref: null, model_summary: null,
      parameters: {}, metadata: {}, parameter_provenance: {}, prompt_context_snapshot_id: null,
      latest_attempt: null, error: null, created_at: binding.created_at, updated_at: binding.updated_at,
    };
    occupied.push(node);
    sources.set(binding.binding_id, id);
    cards.push({
      id, type: "agentCanvas", position, style: agentCanvasNodeSize("image", asset),
      selectable: false, draggable: false, deletable: false, connectable: false, focusable: false,
      data: { node, asset, showInputHandle: false, readOnlyReference: true },
    });
  }
  return { cards, sources };
}
