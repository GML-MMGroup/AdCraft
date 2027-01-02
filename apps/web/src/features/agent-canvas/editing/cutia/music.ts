import type { TimelineTrack } from "../../../../../vendor/cutia/src/types/timeline";
import type { AgentCanvasWorkflowV2, CanvasNodeV2 } from "../../../../types-v2.ts";
import { normalizeEditingNodeContentV2 } from "../../model/normalizers.ts";
import { buildEditingInputs } from "../editingModel.ts";

export function musicFades(workflow: AgentCanvasWorkflowV2, node: CanvasNodeV2) {
  if (!node.structured_content?.manifest) return;
  const { bgm } = buildEditingInputs(workflow, node.node_id, normalizeEditingNodeContentV2(node.structured_content));
  if (!bgm?.entry.enabled) return;
  const { fade_in_seconds: fadeIn, fade_out_seconds: fadeOut } = bgm.entry;
  if (!fadeIn && !fadeOut) return;
  return { referenceId: bgm.node?.node_id ?? bgm.referenceId, assetId: bgm.asset?.asset_id, fadeIn, fadeOut };
}

// The manifest describes one soundtrack, even when Cutia loops or splits it.
// Use timeline time so moving, trimming and seeking do not restart the fades.
export function musicGains(tracks: TimelineTrack[], fades: NonNullable<ReturnType<typeof musicFades>>) {
  const pieces = tracks.flatMap(track => track.type !== "audio" ? [] : track.elements.filter(item => {
    if (item.referenceId) return item.referenceId === fades.referenceId;
    // Older cuts used the asset ID on the music track. Splitting replaces the right piece's ID.
    return item.id.startsWith("bgm:") || (track.id === "bgm" && "mediaId" in item && item.mediaId === fades.assetId);
  }));
  const start = Math.min(...pieces.map(item => item.startTime));
  const end = Math.max(...pieces.map(item => item.startTime + item.duration));
  const fadeStart = Math.max(start, end - fades.fadeOut);
  return new Map(pieces.map(item => [item.id, (elapsed: number) => {
    const time = item.startTime + elapsed;
    const up = fades.fadeIn ? Math.min(1, (time - start) / fades.fadeIn) : 1;
    const down = fades.fadeOut ? 1 - Math.max(0, time - fadeStart) / fades.fadeOut : 1;
    return up * Math.max(0, down);
  }]));
}
