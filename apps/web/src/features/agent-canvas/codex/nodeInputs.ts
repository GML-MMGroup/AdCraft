import type { AgentCanvasWorkflowV2, ProjectAssetSummaryV2 } from "../../../types-v2.ts";
import type { CodexTaskInputV1, NodeVersionV1, ResultOriginV1 } from "./wire.ts";

export type DisplayInput = Pick<CodexTaskInputV1, "title" | "version_id" | "version_no" | "origin">;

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
      const version = source.kind === "image_asset" ? source.source_asset_version_id : node?.output_asset_version_id;
      return {
        title: node?.title || asset?.display_name || label || "—",
        version_id: version ?? asset?.version_id ?? null,
        version_no: null,
        origin: assetOrigin(!version || version === asset?.version_id ? asset : undefined),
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
    if (pinned) return pinned;
    const asset = workflow.assets.find(item =>
      version_id && item.version_id === version_id && item.asset_id === asset_id);
    return { title, version_id, version_no: null, origin: assetOrigin(asset) };
  });
}
