import type { AgentCanvasWorkflowV2, CanvasNodeV2 } from "../../../types-v2.ts";

export function paidRunKey(workflow: AgentCanvasWorkflowV2, node: CanvasNodeV2, settings: unknown[]) {
  const version = (id: string | null) => workflow.assets.find(asset => asset.asset_id === id)?.version_id;
  const inputs = workflow.bindings.filter(binding => binding.enabled && binding.target_node_id === node.node_id)
    .sort((a, b) => a.order - b.order || a.binding_id.localeCompare(b.binding_id)).map(binding => {
      const source = binding.source;
      const input = [binding.binding_id, source, binding.input_role, binding.order, binding.metadata];
      if (source.kind === "image_asset") return [...input, source.source_asset_version_id ?? version(source.source_asset_id)];
      const from = workflow.nodes.find(item => item.node_id === source.source_node_id);
      return from ? [...input, from.revision, from.output_asset_id, from.output_asset_version_id,
        version(from.output_asset_id), from.structured_content, from.metadata?.pending_text_version] : input;
    });
  return JSON.stringify([workflow.workflow_id, node.node_id, node.revision, node.status, editableValues(node),
    node.model_id, node.model_summary, inputs, settings]);
}

function editableValues(node: CanvasNodeV2): unknown[] {
  return [
    node.node_type,
    node.creative_role,
    node.execution_mode,
    node.title,
    node.generation_prompt ?? null,
    node.model_selection_mode ?? "default",
    node.model_ref ?? null,
    node.parameters,
    node.structured_content,
  ];
}

export function nodeDraftExpectedRevision(base: CanvasNodeV2, current: CanvasNodeV2): number {
  if (base.node_id !== current.node_id || current.revision <= base.revision) return base.revision;
  // Runtime projections can advance while a user edits. Rebase only when all
  // editable values still match the draft's baseline; real edits stay fenced.
  return JSON.stringify(editableValues(base)) === JSON.stringify(editableValues(current))
    ? current.revision
    : base.revision;
}
