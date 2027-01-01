import { CanvasNodeConnectionPulse } from "./connection-effects/CanvasNodeConnectionPulse.tsx";
import {
  Handle,
  NodeToolbar,
  Position,
  useUpdateNodeInternals,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import {
  memo,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { PlayIcon } from "../../../icons.tsx";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { AGENT_CANVAS_NODE_LABELS, structuredText } from "../model/nodeDefaults.ts";
import { nodeRunActivity } from "../model/nodeRunActivity.ts";
import { useCodexCanvas, useCodexNode } from "../codex/context.ts";
import { CodexNodeBadge } from "../codex/CodexNodeBadge.tsx";
import { CodexTaskSummary } from "../codex/CodexTaskSummary.tsx";
import { CodexNodeToolbar } from "./CodexNodeToolbar.tsx";
import { FilmExportLabel } from "../editing/FilmStatus.tsx";
import { FilmChecksContext } from "../editing/useFilmChecks.ts";
import type {
  CanvasNodeStatusV2,
  CanvasNodeV2,
  NodeRuntimeV2,
  ProjectAssetSummaryV2,
} from "../../../types-v2.ts";
import { AgentCanvasAudioPlayer } from "./AgentCanvasAudioPlayer.tsx";
import { AgentCanvasMediaGenerationLoader } from "./AgentCanvasMediaGenerationLoader.tsx";
import { AgentCanvasNodeContent } from "./AgentCanvasNodeContent.tsx";
import { AgentCanvasNodeHeader } from "./AgentCanvasNodeHeader.tsx";
import { CanvasVideoPreview } from "./CanvasVideoPreview.tsx";
import { EditingNodeSurface } from "./EditingNodeSurface.tsx";
import { canvasNodeDisplayName } from "./canvasNodeDisplayName.ts";
import { areAgentCanvasNodePropsEqual } from "./agentCanvasNodeRenderModel.ts";
import {
  mediaAssetCanvasPreviewRenditionPath,
  mediaAssetCanvasPreviewSrcSet,
} from "../../../workflow/mediaPreview.ts";
import {
  agentCanvasNodeSize,
  scriptNodeHeightForContent,
  validAgentCanvasMediaDimensions,
  type AgentCanvasMediaDimensions,
} from "./nodeGeometry.ts";
import { CanvasMediaPreview } from "./CanvasMediaPreview.tsx";
import {
  AGENT_CANVAS_HANDLE_CENTER_OFFSET,
  AGENT_CANVAS_HANDLE_HIT_SIZE,
  AGENT_CANVAS_HANDLE_RING_SIZE,
} from "./canvasConnectionGeometry.ts";
import "./AgentCanvasNode.css";

const NODE_STATUS_LABELS = {
  draft: "Draft",
  working: "Working",
  ready: "Ready",
  failed: "Failed",
} as const satisfies Record<CanvasNodeStatusV2, string>;

export interface AgentCanvasNodeCallbacks {
  onRendered?: (workflowId: string, nodeId: string) => void;
  onRun?: (nodeId: string) => void;
  onRetry?: (nodeId: string) => void;
  onExport?: (nodeId: string) => void;
  onOpenEditing?: (nodeId: string) => void;
  onOpenVideoPreview?: (nodeId: string, asset: ProjectAssetSummaryV2) => void;
  renderWorkbench?: (node: CanvasNodeV2, runtime: NodeRuntimeV2 | null) => ReactNode;
}

export interface AgentCanvasNodeData extends Record<string, unknown>, AgentCanvasNodeCallbacks {
  node: CanvasNodeV2;
  outputReferenceNote?: string;
  asset?: ProjectAssetSummaryV2 | null;
  runtime?: NodeRuntimeV2 | null;
  workbenchActive?: boolean;
  readOnlyReference?: boolean;
  runPending?: boolean;
  disabled?: boolean;
  showInputHandle?: boolean;
  showOutputHandle?: boolean;
}

export type AgentCanvasFlowNode = Node<AgentCanvasNodeData, "agentCanvas">;

type AgentCanvasNodeRendererProps = NodeProps<AgentCanvasFlowNode>;

type AgentCanvasNodeShellStyle = CSSProperties & {
  "--agent-canvas-handle-center-offset": string;
  "--agent-canvas-handle-hit-size": string;
  "--agent-canvas-handle-ring-size": string;
};

interface AgentCanvasNodeCardProps extends AgentCanvasNodeCallbacks {
  node: CanvasNodeV2;
  outputReferenceNote?: string;
  asset?: ProjectAssetSummaryV2 | null;
  runtime?: NodeRuntimeV2 | null;
  selected?: boolean;
  runPending?: boolean;
  disabled?: boolean;
  onMediaDimensionsResolved?: (dimensions: { width: number; height: number }) => void;
  onScriptContentHeightResolved?: (height: number) => void;
  mediaDimensions?: { width: number; height: number } | null;
}

function MediaSurface({
  node,
  asset,
  onOpenVideoPreview,
  onMediaDimensionsResolved,
  label,
  revealToken,
}: {
  node: CanvasNodeV2;
  asset?: ProjectAssetSummaryV2 | null;
  onOpenVideoPreview?: AgentCanvasNodeCallbacks["onOpenVideoPreview"];
  onMediaDimensionsResolved?: AgentCanvasNodeCardProps["onMediaDimensionsResolved"];
  label: string;
  revealToken?: string | null;
}) {
  const t = useTranslation();
  const mediaUrl = asset && node.node_type === "image"
    ? mediaAssetCanvasPreviewRenditionPath(asset)
    : "";
  const mediaSrcSet = asset && node.node_type === "image"
    ? mediaAssetCanvasPreviewSrcSet(asset)
    : undefined;
  if (node.node_type === "video" && asset) {
    return (
      <div className="agent-canvas-node__video-stage">
        <CanvasVideoPreview
          asset={asset}
          label={label}
          revealToken={revealToken}
          onMediaDimensionsResolved={onMediaDimensionsResolved}
        />
        {onOpenVideoPreview ? (
          <button
            className="agent-canvas-node__video-play nodrag nopan"
            type="button"
            aria-label={t("Play video output")}
            title={t("Play video")}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onOpenVideoPreview(node.node_id, asset);
            }}
          >
            <PlayIcon />
          </button>
        ) : null}
      </div>
    );
  }

  if (!mediaUrl) {
    return <div className="agent-canvas-node__media-placeholder" aria-hidden="true" />;
  }

  return (
    <CanvasMediaPreview
      className={`agent-canvas-node__media agent-canvas-node__media--${node.node_type === "image" ? "contain" : "cover"}`}
      src={mediaUrl}
      srcSet={mediaSrcSet || undefined}
      alt={asset?.display_name || t("Image output")}
      revealToken={revealToken}
      width={asset?.width ?? undefined}
      height={asset?.height ?? undefined}
      onLoad={(event) => {
        const { naturalWidth, naturalHeight } = event.currentTarget;
        if (naturalWidth > 0 && naturalHeight > 0) {
          onMediaDimensionsResolved?.({ width: naturalWidth, height: naturalHeight });
        }
      }}
    />
  );
}
function NodeSurface({
  node,
  asset,
  status,
  onOpenVideoPreview,
  onOpenEditing,
  onMediaDimensionsResolved,
  onScriptContentHeightResolved,
  label,
  revealToken,
}: Pick<AgentCanvasNodeCardProps, "node" | "asset" | "onOpenVideoPreview" | "onOpenEditing" | "onMediaDimensionsResolved" | "onScriptContentHeightResolved"> & { status: CanvasNodeStatusV2; label: string; revealToken?: string | null }) {
  if (node.node_type === "text" || node.node_type === "script") {
    return (
      <AgentCanvasNodeContent
        node={node}
        onScriptContentHeightResolved={onScriptContentHeightResolved}
      />
    );
  }
  if (node.node_type === "audio") {
    return <AgentCanvasAudioPlayer node={node} status={status} asset={asset} />;
  }
  if (node.node_type === "editing") {
    return <EditingNodeSurface node={node} onOpenEditing={onOpenEditing ? () => onOpenEditing(node.node_id) : undefined} />;
  }
  return (
    <MediaSurface
      node={node}
      asset={asset}
      label={label}
      revealToken={revealToken}
      onOpenVideoPreview={onOpenVideoPreview}
      onMediaDimensionsResolved={onMediaDimensionsResolved}
    />
  );
}

export function AgentCanvasNodeCard({
  node,
  asset,
  outputReferenceNote,
  selected = false,
  runPending = false,
  onOpenVideoPreview,
  onOpenEditing,
  onMediaDimensionsResolved,
  onScriptContentHeightResolved,
  mediaDimensions,
}: AgentCanvasNodeCardProps) {
  const t = useTranslation();
  const activity = nodeRunActivity(node);
  const { isCodex } = useCodexCanvas();
  const { exportSource } = useContext(FilmChecksContext);
  const editingExport = isCodex && node.node_type === "video"
    && Boolean(node.metadata.source_export_id || asset?.source_type === "editing_export" || exportSource(node.node_id));
  const { entry, usesCodex, active } = useCodexNode(node.node_id);
  const codexStatus = entry?.queued ? "waiting" : entry?.task?.status;
  const tracked = Boolean(codexStatus && (usesCodex || active));
  const status = !tracked ? (runPending || activity ? "working" : node.status)
    : active ? "working" : node.output_asset_id || codexStatus === "succeeded" ? "ready"
    : codexStatus === "failed" ? "failed" : "draft";
  // An empty note can be ready for editing without a result to mark in green.
  const blankText = usesCodex && status === "ready"
    && (node.node_type === "text" || node.node_type === "script") && !structuredText(node)?.trim();
  const activityLabel = tracked ? undefined : activity === "queued" ? t("Queued")
    : activity === "waiting" ? t("Waiting to generate") : undefined;
  const previousNodeRef = useRef({
    nodeId: node.node_id, status, canonicalWorking: node.status === "working",
    outputAssetId: node.output_asset_id, outputVersionId: node.output_asset_version_id,
  });
  const [generationRevealNodeId, setGenerationRevealNodeId] = useState<string | null>(null);
  const taskTitle = editingExport ? t("Editing export")
    : (usesCodex || active) && (entry?.queued?.title || entry?.task?.title)
      || ((isCodex || usesCodex || active) && node.title !== AGENT_CANVAS_NODE_LABELS[node.node_type] ? node.title : undefined);
  const label = taskTitle || canvasNodeDisplayName(node, t);
  const resolvedMediaDimensions = mediaDimensions
    ?? (validAgentCanvasMediaDimensions(asset)
      ? { width: asset.width, height: asset.height }
      : null);
  const generatingMediaType = !tracked && status === "working"
    && (node.node_type === "image" || node.node_type === "video")
    ? node.node_type
    : null;
  const hasPriorMediaOutput = Boolean(node.output_asset_id && asset);
  const generationRevealToken = generationRevealNodeId === node.node_id && status === "ready"
    ? `${node.node_id}:${node.output_asset_id ?? "pending-output"}`
    : null;
  const usedDeterministicFallback = node.metadata.materialization_mode === "deterministic_fallback"
    && node.metadata.warning_code === "specialist_materialization_fallback";
  const warning = [outputReferenceNote, usedDeterministicFallback && t("Created with a simplified fallback")]
    .filter(Boolean).join(" ");

  useLayoutEffect(() => {
    const previous = previousNodeRef.current;
    const continuingRun = previous.nodeId === node.node_id && previous.status === "working" && status === "working";
    previousNodeRef.current = {
      nodeId: node.node_id,
      status,
      canonicalWorking: node.status === "working" || (continuingRun && previous.canonicalWorking),
      // Keep the output at submission time until the presentation finishes working.
      outputAssetId: continuingRun ? previous.outputAssetId : node.output_asset_id,
      outputVersionId: continuingRun ? previous.outputVersionId : node.output_asset_version_id,
    };
    if (previous.nodeId !== node.node_id) {
      setGenerationRevealNodeId(null);
      return;
    }
    if (previous.status === "working" && status === "ready") {
      const generated = previous.canonicalWorking
        || previous.outputAssetId !== node.output_asset_id
        || previous.outputVersionId !== node.output_asset_version_id;
      setGenerationRevealNodeId(generated ? node.node_id : null);
    } else if (status !== "ready") {
      setGenerationRevealNodeId(null);
    }
  }, [node.node_id, node.output_asset_id, node.output_asset_version_id, node.status, status]);

  return (
    <article
      className={[
        "agent-canvas-node",
        `agent-canvas-node--${node.node_type}`,
        `agent-canvas-node--${status}`,
        selected ? "agent-canvas-node--selected" : "",
      ].filter(Boolean).join(" ")}
      data-testid={`agent-canvas-node-${node.node_id}`}
      data-node-type={node.node_type}
      data-node-status={status}
      aria-label={tracked ? label : t("{label} node, {status}", { label, status: activityLabel ?? t(NODE_STATUS_LABELS[status]) })}
    >
      <AgentCanvasNodeHeader node={node} status={blankText ? "draft" : status} dimensions={resolvedMediaDimensions}
        activityLabel={activityLabel} taskTitle={taskTitle} />
      <div className="agent-canvas-node__surface">
        {tracked && entry && !asset && ["image", "video", "audio"].includes(node.node_type) ? (
          <CodexTaskSummary entry={entry} />
        ) : (!generatingMediaType || hasPriorMediaOutput) ? (
          <NodeSurface
            node={node}
            asset={asset}
            status={tracked && asset?.status === "ready" ? "ready" : tracked && active ? "draft" : status}
            label={label}
            revealToken={generationRevealToken}
            onOpenVideoPreview={onOpenVideoPreview}
            onOpenEditing={onOpenEditing}
            onMediaDimensionsResolved={onMediaDimensionsResolved}
            onScriptContentHeightResolved={onScriptContentHeightResolved}
          />
        ) : null}
        {generatingMediaType ? (
          <AgentCanvasMediaGenerationLoader
            mediaType={generatingMediaType}
            nodeId={node.node_id}
            overMedia={hasPriorMediaOutput}
            statusLabel={activityLabel}
          />
        ) : !tracked && status === "working" && node.node_type !== "audio" ? (
          <div className="agent-canvas-node__working"
            aria-label={t("{type} node is working", { type: t(AGENT_CANVAS_NODE_LABELS[node.node_type]).toLowerCase() })}>
            <span className="agent-canvas-node__working-orbit" aria-hidden="true" />
            <span className="agent-canvas-node__working-sheen" aria-hidden="true" />
          </div>
        ) : null}
      </div>
      {node.node_type !== "editing" && !editingExport && (usesCodex || active) && <CodexNodeBadge node={node} asset={asset} />}
      {node.node_type === "video" && <FilmExportLabel node={node} editingExport={editingExport} />}

      {warning ? (
        <span className="agent-canvas-node__fallback-warning" role="status" title={warning}
          data-reference-warning={outputReferenceNote ? true : undefined}>
          {warning}
        </span>
      ) : null}

    </article>
  );
}

function AgentCanvasNodeRendererComponent({
  id,
  data,
  selected,
  isConnectable,
}: AgentCanvasNodeRendererProps) {
  const t = useTranslation();
  const { onRendered } = data;
  const { usesCodex, active } = useCodexNode(id);
  const { isCodex } = useCodexCanvas();
  const workflowId = data.node.workflow_id;
  const shellRef = useRef<HTMLDivElement>(null);
  const updateNodeInternals = useUpdateNodeInternals();
  const [intrinsicDimensions, setIntrinsicDimensions] = useState<(
    AgentCanvasMediaDimensions & { assetId: string | null }
  ) | null>(null);
  const [scriptContentHeight, setScriptContentHeight] = useState(0);
  const label = canvasNodeDisplayName(data.node, t);
  const workbench = data.node.node_type === "editing"
    ? null
    : data.renderWorkbench?.(data.node, data.runtime ?? null);
  const assetDimensions = validAgentCanvasMediaDimensions(data.asset)
    ? { width: data.asset.width, height: data.asset.height }
    : intrinsicDimensions?.assetId === (data.asset?.asset_id ?? null)
      ? intrinsicDimensions
      : null;
  const baseNodeSize = agentCanvasNodeSize(data.node.node_type, assetDimensions);
  const nodeSize = data.node.node_type === "script"
    ? { ...baseNodeSize, height: scriptNodeHeightForContent(scriptContentHeight) }
    : baseNodeSize;
  const handleScriptContentHeightResolved = useCallback((height: number) => {
    setScriptContentHeight((current) => current === height ? current : height);
  }, []);
  const shellStyle: AgentCanvasNodeShellStyle = {
    width: nodeSize.width,
    height: nodeSize.height,
    "--agent-canvas-handle-center-offset": `${AGENT_CANVAS_HANDLE_CENTER_OFFSET}px`,
    "--agent-canvas-handle-hit-size": `${AGENT_CANVAS_HANDLE_HIT_SIZE}px`,
    "--agent-canvas-handle-ring-size": `${AGENT_CANVAS_HANDLE_RING_SIZE}px`,
  };

  useLayoutEffect(() => {
    updateNodeInternals(id);
  }, [id, nodeSize.height, nodeSize.width, updateNodeInternals]);

  useLayoutEffect(() => {
    if (!onRendered) return;
    // React Flow hides a mounted node until measurement finishes. Observe a
    // visible frame, then allow its paint before retiring the chat receipt.
    let visibleFrame = false;
    let frame: number;
    const acknowledgePaint = () => {
      const shell = shellRef.current;
      if (!shell?.isConnected) return;
      if (window.getComputedStyle(shell).visibility === "hidden") visibleFrame = false;
      else if (visibleFrame) {
        onRendered(workflowId, id);
        return;
      } else visibleFrame = true;
      frame = window.requestAnimationFrame(acknowledgePaint);
    };
    frame = window.requestAnimationFrame(acknowledgePaint);
    return () => window.cancelAnimationFrame(frame);
  }, [onRendered, workflowId, id]);

  return (
    <div
      ref={shellRef}
      className="agent-canvas-node-shell"
      style={shellStyle}
    >
      {data.showInputHandle !== false ? (
        <Handle
          id="input"
          className="agent-canvas-node__handle agent-canvas-node__handle--input nodrag"
          type="target"
          position={Position.Left}
          isConnectable={isConnectable}
          aria-label={t("{label} node input", { label })}
        />
      ) : null}
      <AgentCanvasNodeCard
        node={data.node}
        outputReferenceNote={data.outputReferenceNote}
        asset={data.asset}
        runtime={data.runtime}
        runPending={data.runPending}
        selected={selected}
        onOpenVideoPreview={data.onOpenVideoPreview}
        onOpenEditing={data.onOpenEditing}
        onMediaDimensionsResolved={validAgentCanvasMediaDimensions(data.asset)
          ? undefined
          : ({ width, height }) => setIntrinsicDimensions({
              assetId: data.asset?.asset_id ?? null,
              width,
              height,
            })}
        onScriptContentHeightResolved={data.node.node_type === "script"
          ? handleScriptContentHeightResolved
          : undefined}
        mediaDimensions={validAgentCanvasMediaDimensions(assetDimensions) ? assetDimensions : null}
      />
      <CanvasNodeConnectionPulse workflowId={data.node.workflow_id} nodeId={id} width={nodeSize.width} height={nodeSize.height}/>
      {workbench && (isCodex || usesCodex || active) ? (
        <CodexNodeToolbar id={id}>{workbench}</CodexNodeToolbar>
      ) : workbench ? (
        <NodeToolbar
          nodeId={id}
          isVisible
          position={Position.Bottom}
          offset={18}
          align="center"
          className="agent-canvas-node-workbench-toolbar nodrag nopan nowheel"
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {workbench}
        </NodeToolbar>
      ) : null}
      {data.showOutputHandle !== false ? (
        <Handle
          id="output"
          className="agent-canvas-node__handle agent-canvas-node__handle--output nodrag"
          type="source"
          position={Position.Right}
          isConnectable={isConnectable}
          aria-label={t("{label} node output", { label })}
        />
      ) : null}
    </div>
  );
}

export const AgentCanvasNodeRenderer = memo(
  AgentCanvasNodeRendererComponent,
  areAgentCanvasNodePropsEqual,
);
