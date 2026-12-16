import { isGuidedSourceImage } from "../model/nodeExecutionMode.ts";
import type { CanvasNodeV2, ChatTimelineItemV2, GuidedProductAssetVersionRefV1 } from "../../../types-v2.ts";

export interface SourceImageHistoryEntry {
  entry_type: "source_images";
  key: string;
  sequence: number;
  role: "character" | "scene";
  subject: string | null;
  nodeId: string;
  images: GuidedProductAssetVersionRefV1[];
}

function isImageVersion(value: unknown): value is GuidedProductAssetVersionRefV1 {
  return typeof value === "object" && value !== null
    && "asset_id" in value && typeof value.asset_id === "string" && !!value.asset_id
    && "version_id" in value && typeof value.version_id === "string" && !!value.version_id;
}

function selectedVersions(node: CanvasNodeV2): GuidedProductAssetVersionRefV1[] {
  const { source_asset_versions, provenance, output_asset_id, asset_version_id } = node.metadata;
  if (Array.isArray(source_asset_versions) && source_asset_versions.length && source_asset_versions.every(isImageVersion)) {
    return source_asset_versions;
  }
  // Project-only selections store the originals in the compilation provenance.
  if (provenance && typeof provenance === "object" && "ordered_inputs" in provenance
    && Array.isArray(provenance.ordered_inputs) && provenance.ordered_inputs.length && provenance.ordered_inputs.every(isImageVersion)) {
    return provenance.ordered_inputs;
  }
  if (isImageVersion(provenance)) return [provenance];
  const output = { asset_id: output_asset_id, version_id: asset_version_id };
  return isImageVersion(output) ? [output] : [];
}

/** Using an existing image materializes a source node without emitting a designer turn. */
export function projectSourceImageHistory(nodes: CanvasNodeV2[], items: ChatTimelineItemV2[]): SourceImageHistoryEntry[] {
  const sources = nodes.filter(node => isGuidedSourceImage(node) && node.creative_role !== "product")
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  if (!sources.length) return [];
  // Repaired Brand answers can have old timestamps at the end of the timeline.
  const anchors = items.filter(item => !(item.item_type === "message" && item.metadata?.brand_decision_log_id));
  return sources.flatMap((node): SourceImageHistoryEntry[] => {
    const images = selectedVersions(node);
    if (!images.length) return [];
    const createdAt = Date.parse(node.created_at);
    const next = anchors.find(item => Date.parse(item.item_type === "expert_activity" ? item.started_at : item.created_at) > createdAt);
    const identity = node.structured_content.subject_identity;
    return [{
      entry_type: "source_images", key: `source-images:${node.node_id}`, nodeId: node.node_id,
      role: node.creative_role === "character" ? "character" : "scene",
      subject: typeof identity === "string" && identity.trim() ? identity : null,
      images, sequence: next ? next.sequence - 0.5 : (anchors.at(-1)?.sequence ?? 0) + 0.5,
    }];
  });
}
