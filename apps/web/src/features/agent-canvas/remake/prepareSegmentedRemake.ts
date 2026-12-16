import { agentCanvasApi, type RemakePlan } from "../../../api/agentCanvasApi";
import type { useTranslation } from "../../../i18n/useTranslation";
import type { AgentCanvasWorkflowV2, CanvasNodeV2, CanvasPositionV2, ProjectAssetSummaryV2 } from "../../../types-v2";
import { toProjectAssetBrowserItem, type AgentAssetBrowserItem } from "../assets/assetSelection";
import type { useAgentCanvasSession } from "../session/useAgentCanvasSession";

export function newSegmentProgress() {
  return {
    clips: new Map<number, ProjectAssetSummaryV2>(),
    targets: new Map<number, CanvasNodeV2>(),
    saved: new Map<number, CanvasNodeV2>(),
    editor: null as CanvasNodeV2 | null,
    connected: new Set<string>(),
  };
}

interface Options {
  workflow: AgentCanvasWorkflowV2;
  source: AgentAssetBrowserItem;
  plan: RemakePlan;
  operationId: string;
  progress: ReturnType<typeof newSegmentProgress>;
  base: CanvasPositionV2;
  t: ReturnType<typeof useTranslation>;
  create: (type: "video" | "editing", title: string, position: CanvasPositionV2,
    asset?: ProjectAssetSummaryV2, content?: Record<string, unknown>) => Promise<CanvasNodeV2>;
  saveVideo: (target: CanvasNodeV2, video: AgentAssetBrowserItem, parameters: Record<string, unknown>,
    row: number) => Promise<CanvasNodeV2>;
  createBinding: ReturnType<typeof useAgentCanvasSession>["actions"]["createBinding"];
  onProgress?: (message: string) => void;
  isCurrent: () => boolean;
}

export async function prepareSegmentedRemake({
  workflow, source, plan, operationId, progress, base, t, create, saveVideo, createBinding, onProgress, isCurrent,
}: Options) {
  const count = plan.segments.length;
  const version = source.identity.versionId;
  if (!version) throw new Error(t("The reference video could not be read. Choose another file."));
  // Finish all cuts before creating chargeable nodes. Keep completed work on a transport retry.
  for (const [index, segment] of plan.segments.entries()) {
    if (!isCurrent()) return;
    if (progress.clips.has(index)) continue;
    onProgress?.(t("Preparing segment {index}/{count}…", { index: index + 1, count }));
    const { asset } = await agentCanvasApi.remakeClip(workflow.workflow_id, {
      asset_id: source.assetId, version_id: version, index, count, model_ref: plan.model_ref,
    });
    progress.clips.set(index, { ...asset, duration_seconds: segment.end_seconds - segment.start_seconds });
  }
  if (!isCurrent()) return;
  onProgress?.(t("Preparing video generation…"));
  const nodes: CanvasNodeV2[] = [];
  for (const [index, segment] of plan.segments.entries()) {
    if (!isCurrent()) return;
    let saved = progress.saved.get(index);
    if (!saved) {
      const target = progress.targets.get(index) ?? workflow.nodes.find(node =>
        node.node_type === "video" && node.structured_content.remake_operation_id === operationId
        && node.structured_content.remake_index === index)
        ?? await create("video", t("Remake {index}/{count}", { index: index + 1, count }),
          { x: base.x, y: base.y + 440 * index }, undefined,
          { remake_operation_id: operationId, remake_index: index, remake_count: count });
      progress.targets.set(index, target);
      saved = await saveVideo(target, toProjectAssetBrowserItem(progress.clips.get(index)!), {
        duration_seconds: segment.output_seconds, aspect_ratio: plan.aspect_ratio, generate_audio: plan.generate_audio,
      }, index);
      progress.saved.set(index, saved);
    }
    nodes.push(saved);
  }

  if (!isCurrent()) return;
  const previous = workflow.bindings.filter(binding => binding.metadata.remake_operation_id === operationId);
  progress.editor ??= workflow.nodes.find(node => node.node_type === "editing"
    && previous.some(binding => binding.target_node_id === node.node_id))
    ?? await create("editing", t("Assemble remake"),
      { x: base.x + 480, y: base.y + 220 * (count - 1) }, undefined,
      { manifest: { output: { aspect_ratio: plan.aspect_ratio, resolution: plan.output_resolution } } });
  const editor = progress.editor;
  for (const [index, node] of nodes.entries()) {
    if (!isCurrent()) return;
    if (progress.connected.has(node.node_id) || previous.some(binding =>
      binding.target_node_id === editor.node_id && binding.source.kind === "node_output"
      && binding.source.source_node_id === node.node_id)) continue;
    const segment = plan.segments[index];
    const binding = await createBinding({
      target_node_id: editor.node_id, source: { kind: "node_output", source_node_id: node.node_id },
      input_role: "video_reference", order: index, label: t("Remake {index}/{count}", { index: index + 1, count }),
      metadata: { remake_operation_id: operationId, remake_duration_seconds: segment.end_seconds - segment.start_seconds },
    });
    if (!binding) throw new Error(t("The node could not be created."));
    progress.connected.add(node.node_id);
  }
  return { editor, nodes, operationId };
}
