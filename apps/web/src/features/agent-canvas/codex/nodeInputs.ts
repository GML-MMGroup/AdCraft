import type { AgentCanvasWorkflowV2, CanvasBindingV2, ProjectAssetSummaryV2 } from "../../../types-v2.ts";
import type { CodexTaskInputV1, NodeVersionV1, ResultOriginV1 } from "./wire.ts";

export type DisplayInput = Pick<CodexTaskInputV1, "title" | "version_id" | "version_no" | "origin">;

// Browser renders use the upload transport. Their binding pins the editing
// node and the exact version that came from it, even without an export ID.
export function editingExportSource(bindings: CanvasBindingV2[], nodeId: string) {
  const binding = bindings.find(item => item.target_node_id === nodeId && item.metadata.origin === "editing_export");
  if (binding?.source.kind !== "node_output") return null;
  const { asset_id, version_id } = binding.metadata;
  return {
    editingNodeId: binding.source.source_node_id,
    assetId: typeof asset_id === "string" ? asset_id : null,
    versionId: typeof version_id === "string" ? version_id : null,
  };
}

function isEditingExport(workflow: AgentCanvasWorkflowV2, assetId?: string | null, versionId?: string | null) {
  return assetId && versionId && workflow.bindings?.some(({ metadata }) =>
    metadata.origin === "editing_export" && metadata.asset_id === assetId && metadata.version_id === versionId);
}

export function taskInput(workflow: AgentCanvasWorkflowV2, input: CodexTaskInputV1): DisplayInput {
  return isEditingExport(workflow, input.asset_id, input.version_id) ? { ...input, origin: "editing_export" } : input;
}

export function assetOrigin(asset?: ProjectAssetSummaryV2): ResultOriginV1 {
  if (!asset) return "unknown";
  switch (asset.source_type) {
    case "upload": return "user_upload";
    case "library": case "editing_export": case "derived": return asset.source_type;
    default: return asset.provider === "codex" ? "codex" : asset.provider ? "provider" : "unknown";
  }
}

export function connectedInputs(workflow: AgentCanvasWorkflowV2, nodeId: string): DisplayInput[] {
  return workflow.bindings
    .filter(binding => binding.enabled && binding.target_node_id === nodeId)
    .sort((a, b) => a.order - b.order)
    .map(({ source, label }) => {
      const node = source.kind === "node_output"
        ? workflow.nodes.find(item => item.node_id === source.source_node_id) : null;
      const assetId = source.kind === "image_asset" ? source.source_asset_id : node?.output_asset_id;
      const asset = workflow.assets.find(item => item.asset_id === assetId);
      const version = (source.kind === "image_asset" ? source.source_asset_version_id : node?.output_asset_version_id)
        ?? asset?.version_id ?? null;
      return {
        title: node?.title || asset?.display_name || label || "—",
        version_id: version,
        version_no: null,
        origin: isEditingExport(workflow, assetId, version) ? "editing_export"
          : assetOrigin(!version || version === asset?.version_id ? asset : undefined),
      };
    });
}

// Historical inputs carry only IDs and titles. Never assign today's source to a different version.
export function versionInputs(
  version: NodeVersionV1,
  workflow: AgentCanvasWorkflowV2,
  briefInputs?: CodexTaskInputV1[],
): DisplayInput[] {
  return version.inputs.map(({ asset_id, version_id, title }) => {
    const pinned = version_id && briefInputs?.find(input =>
      input.asset_id === asset_id && input.version_id === version_id);
    if (pinned) return taskInput(workflow, pinned);
    const asset = workflow.assets.find(item =>
      version_id && item.version_id === version_id && item.asset_id === asset_id);
    return { title, version_id, version_no: null,
      origin: isEditingExport(workflow, asset_id, version_id) ? "editing_export" : assetOrigin(asset) };
  });
}
