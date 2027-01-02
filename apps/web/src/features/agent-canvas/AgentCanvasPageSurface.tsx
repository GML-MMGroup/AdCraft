import { beginUpload } from "../../api/uploadProgress.ts";
import { useSearchParams } from "react-router-dom";
import { useTranslation } from "../../i18n/useTranslation";
import { useUiLocale } from "../../i18n/locale.tsx";
import { outputReferenceNote } from "./model/outputReferenceNote.ts";
import { ConnectionEffectContext } from "./canvas/connection-effects/connectionEffectContext.ts";
import { canvasConnectionColor } from "./canvas/connection-effects/connectionColor.ts";
import { PrimaryNavigation } from "../../components/Layout";
import { WorkflowAssetLibraryPreview } from "./assets/WorkflowAssetLibraryPreview";
import { ResizableBrandPanel } from "./brand/ResizableBrandPanel";
import type { ComposerDrop, DragImage } from "./chat/useMediaMentions.ts";
import { useToolbarHover } from "./useToolbarHover";
import { useModeLaunch } from "../mode-selection/ModeLaunchContext";
import {
  applyNodeChanges,
  Controls,
  ReactFlow,
  type AriaLabelConfig,
  type Connection,
  type Edge,
  type NodeChange,
  type OnConnectEnd,
  type ReactFlowInstance,
  type Viewport,
  useEdgesState,
  useNodesState,
} from "@xyflow/react";
import {
  lazy,
  startTransition,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { agentCanvasApi } from "../../api/agentCanvasApi.ts";
import { useApp } from "../../AppContextValue.ts";
import { createOperationKey } from "../../api/operationKey.ts";
import {
  AssetsIcon,
  DocumentIcon,
  LayoutIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  VideoRemakeIcon,
} from "../../icons.tsx";
import type {
  AgentCanvasWorkflowV2,
  CanvasBindingInputRoleV2,
  CanvasConnectionPolicyV2,
  CanvasLayoutPositionV2,
  CanvasNodeV2,
  CanvasPositionV2,
  CanvasRuntimeEventV2,
  NodeRuntimeV2,
  ProjectAssetSummaryV2,
  SaveAgentCanvasImageToLibraryRequestV2,
} from "../../types-v2.ts";
import type {
  AgentAssetReferenceSelection,
  AgentAssetSourceNodeSelection,
} from "./assets/AgentAssetBrowser.tsx";
import { projectAssetName, toImageBindingSource } from "./assets/assetSelection.ts";
import { useCanvasMediaUpload } from "./assets/useCanvasMediaUpload.ts";
import {
  AgentCanvasNodeRenderer,
  type AgentCanvasFlowNode,
  type AgentCanvasNodeCallbacks,
} from "./canvas/AgentCanvasNode.tsx";
import { AgentCanvasConnectedNodeMenu } from "./canvas/AgentCanvasConnectedNodeMenu.tsx";
import { AgentCanvasContextMenu } from "./canvas/AgentCanvasContextMenu.tsx";
import { AgentCanvasLayoutConfirmation } from "./canvas/AgentCanvasLayoutConfirmation.tsx";
import { CanvasTemplateShowcase } from "./canvas/CanvasTemplateShowcase";
import { AgentCanvasNodePicker } from "./canvas/AgentCanvasNodePicker.tsx";
import { AgentCanvasPointerBackgrounds } from "./canvas/AgentCanvasPointerBackgrounds.tsx";
import { AgentCanvasConnectionLine } from "./canvas/AgentCanvasConnectionLine.tsx";
import { AgentCanvasDroppedConnection } from "./canvas/AgentCanvasDroppedConnection.tsx";
import { droppedCanvasConnection, droppedCanvasNodePosition, type DroppedCanvasConnection } from "./canvas/droppedCanvasConnection.ts";
import { AgentCanvasEdge } from "./canvas/AgentCanvasEdge.tsx";
import {
  AGENT_CANVAS_CONNECTION_RADIUS,
  AGENT_CANVAS_EDGE_TYPE,
} from "./canvas/canvasConnectionGeometry.ts";
import {
  agentCanvasLayoutNodeFromFlowNode,
  computeAgentCanvasAutoLayout,
  enabledNodeLayoutEdges,
} from "./canvas/canvasAutoLayout.ts";
import { canvasAuthoringErrorMessage, localizeCanvasError } from "./canvas/canvasErrorMessage.ts";
import { useCanvasPointerSpotlight } from "./canvas/canvasPointerSpotlight.ts";
import {
  createCanvasEdgeZoomController,
  type CanvasEdgeZoomController,
} from "./canvas/canvasEdgeRendering.ts";
import { FrozenCanvasEdgesOverlay } from "./canvas/FrozenCanvasEdgesOverlay.tsx";
import { CanvasEdgeFlowAnimator } from "./canvas/connection-effects/CanvasEdgeFlowAnimator.tsx";
import {
  CanvasPreviewPrefetcher,
  type CanvasPreviewPrefetchHandle,
} from "./canvas/CanvasPreviewPrefetcher.tsx";
import {
  captureFrozenCanvasEdges,
  partitionCanvasEdges,
  type FrozenCanvasEdgeSnapshot,
} from "./canvas/frozenCanvasEdges.ts";
import { shouldPersistAgentCanvasViewport } from "./canvas/canvasViewportPersistence.ts";
import { BrandDecisionPanel } from "./brand/BrandDecisionPanel.tsx";
import type { BrandDecisionPanelV1 } from "./brand/brandDecisions.ts";
import { brandTreatmentStepsComplete } from "./brand/brandTreatmentStepsComplete.ts";
import {
  installAgentCanvasWorkflowViewport,
  readAgentCanvasViewport,
  writeAgentCanvasViewport,
} from "./canvas/agentCanvasViewport.ts";
import {
  beginNodeDrag,
  cancelNodeDrag,
  deferNodeSnapshotDuringDrag,
  finishNodeDrag,
} from "./canvas/draggingNodeState.ts";
import {
  findAvailableCanvasPosition,
  highlightNodeRelatedCanvasEdges,
  needsInitialCanvasLayout,
  patchAgentCanvasFlowNodes,
  reconcileCanvasFlowSnapshot,
  reconcileSelectableCanvasEdges,
  runtimeChangedCanvasNodeIds,
  reuseCanvasArray,
  toAgentCanvasFlowEdgesForNodeIds,
  toAgentCanvasFlowNodes,
} from "./canvas/canvasGraphModel.ts";
import {
  AGENT_CANVAS_NODE_HORIZONTAL_GAP,
  agentCanvasNodePlacementSize,
} from "./canvas/nodeGeometry.ts";
import { connectionRuleForPair } from "./canvas/connectionPolicy.ts";
import { useOptimisticCanvasConnections } from "./canvas/useOptimisticCanvasConnections.ts";
import { deleteCanvasEntities } from "./canvas/deleteCanvasEntities.ts";
import {
  AGENT_CANVAS_FOCUS_MAX_ZOOM,
  useAgentCanvasNodeFocus,
} from "./canvas/useAgentCanvasNodeFocus.ts";
import { useAgentCanvasNodeRevealQueue } from "./canvas/useAgentCanvasNodeRevealQueue.ts";
import { EMPTY_RENDERED_CANVAS_NODE_IDS } from "./chat/useCanvasReceiptVisibility.ts";
import { useAgentCanvasLayoutPreview } from "./canvas/useAgentCanvasLayoutPreview.ts";
import {
  AGENT_CANVAS_ROLE_CONTRACT_VERSION,
  createDefaultCanvasNodeRequest,
  sourceAssetSemanticRole,
  sourceAssetStructuredContent,
  type AgentCanvasVisibleNodeTypeV2,
} from "./model/nodeDefaults.ts";
import { hasPromptReadyDraft } from "./model/promptPreparation.ts";
import { useAgentCanvasProviderModels } from "./model/useAgentCanvasProviderModels.ts";
import {
  providerBalanceNoticeFromNode,
  providerBalanceNoticeFromNodeRuntime,
  providerBalanceNoticeFromRuntimeEvent,
  providerBalanceNoticeFromText,
} from "./notifications/providerBalanceNotice.ts";
import {
  reportProviderBalanceError,
  reportProviderBalanceNotice,
} from "./notifications/providerBalanceNoticeStore.ts";
import { isGuidedSourceImage } from "./model/nodeExecutionMode.ts";
import { useAgentCanvasRuntime } from "./runtime/useAgentCanvasRuntime.ts";
import { AgentCanvasExecutionModeControl } from "./settings/AgentCanvasExecutionModeControl.tsx";
import { useAgentCanvasExecutionSettings } from "./settings/useAgentCanvasExecutionSettings.ts";
import { CodexStatusStrip } from "./codex/CodexStatusStrip.tsx";
import { CodexCanvasContext } from "./codex/context.ts";
import { FilmChecksContext, useFilmChecks } from "./editing/useFilmChecks.ts";
import { useCodexProject } from "./codex/useCodexProject.ts";
import { codexErrorMessage } from "./codex/errors.ts";
import { setNodeExecutor } from "./codex/api.ts";
import {
  releaseWorkflowRefreshNodeFromEvent,
  reserveWorkflowRefreshNodes,
} from "./workflowRefreshReveal.ts";
import { useAgentCanvasHistoryKeyboard } from "./history/useAgentCanvasHistoryKeyboard.ts";
import { useAgentCanvasSession } from "./session/useAgentCanvasSession.ts";
import type { AgentCanvasInlineWorkbenchProps } from "./workbench/workbenchTypes.ts";
import { projectRemakeReferences } from "./remake/projectRemakeReferences";
import { ScenePromptFailureNoticeHost } from "./notifications/ScenePromptFailureNoticeHost.tsx";

const nodeTypes = { agentCanvas: AgentCanvasNodeRenderer };
const edgeTypes = { [AGENT_CANVAS_EDGE_TYPE]: AgentCanvasEdge };

const VideoRemakeDialog = lazy(() => import("./remake/VideoRemakeDialog").then(module => ({ default: module.VideoRemakeDialog })));

const AgentAssetBrowser = lazy(() => import("./assets/AgentAssetBrowser.tsx").then((module) => ({
  default: module.AgentAssetBrowser,
})));
function dragPoint(event: MouseEvent | TouchEvent) {
  return "changedTouches" in event ? event.changedTouches[0] ?? null : event;
}

const AgentCanvasChatPanel = lazy(() => import("./chat/AgentCanvasChatPanel.tsx").then((module) => ({
  default: module.AgentCanvasChatPanel,
})));
const AgentCanvasEditingPanel = lazy(() => import("./editing/AgentCanvasEditingPanel.tsx").then((module) => ({
  default: module.AgentCanvasEditingPanel,
})));
const AgentCanvasInlineWorkbench = lazy(() => import("./workbench/AgentCanvasInlineWorkbench.tsx").then((module) => ({
  default: module.AgentCanvasInlineWorkbench,
})));
const AgentCanvasVideoPreviewDialog = lazy(() => import("./canvas/AgentCanvasVideoPreviewDialog.tsx").then((module) => ({
  default: module.AgentCanvasVideoPreviewDialog,
})));

function reducedMotionPreference(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

type CanvasInteractionReason = "viewport" | "node-drag";

export function AgentCanvasPage() {
  const t = useTranslation();
  const locale = useUiLocale();
  const { refreshProjects, savedProjects, renameProject } = useApp();
  const session = useAgentCanvasSession();
  const pointerSpotlight = useCanvasPointerSpotlight<HTMLDivElement>();
  const {
    resume: resumePointerSpotlight,
    suspend: suspendPointerSpotlight,
  } = pointerSpotlight;
  const workflow = session.state.workflow;
  const launchReady = useModeLaunch()?.ready;
  const launchWorkflowId = workflow?.workflow_id;
  useEffect(() => {
    if (launchWorkflowId && session.state.workspaceHydrated) launchReady?.();
  }, [launchWorkflowId, session.state.workspaceHydrated, launchReady]);
  const {
    applyWorkflow,
    clearAuthoringError,
    createBinding,
    createConnectedNode,
    createNode: createCanvasNode,
    importEditingExport,
    deleteBinding,
    deleteNode,
    mergeNode,
    mergePublishedAsset,
    moveNodes,
    patchNode,
    patchBinding,
    persistLayoutPreviewPositions,
    placeActionReceiptNodes,
    setSelectedNodeId,
    rollbackNodePositions,
    updateNodePositions,
  } = session.actions;
  const reserveRevealNodeIdsRef = useRef<(nodeIds: readonly string[]) => void>(() => undefined);
  const releaseRevealNodeIdsRef = useRef<(nodeIds: readonly string[]) => void>(() => undefined);
  const immediateRevealNodeIdsRef = useRef(new Set<string>());
  const [submittingRemake, setSubmittingRemake] = useState(false);
  const [remakeProgress, setRemakeProgress] = useState("");
  useLayoutEffect(() => {
    immediateRevealNodeIdsRef.current.clear();
    setSubmittingRemake(false);
  }, [workflow?.workflow_id]);
  const runtimeCallbacks = useMemo(() => ({
    applyWorkflow,
    mergePublishedAsset,
    mergeNode,
    onRuntimeEvent: (event: CanvasRuntimeEventV2) => {
      reportProviderBalanceNotice(providerBalanceNoticeFromRuntimeEvent(event));
      releaseWorkflowRefreshNodeFromEvent(
        event,
        immediateRevealNodeIdsRef.current,
        releaseRevealNodeIdsRef.current,
      );
    },
    beforeWorkflowApply: (nextWorkflow: AgentCanvasWorkflowV2) => {
      // Reserve nodes that first appear through a workflow refresh before the
      // canonical sync layout effect can render them at backend coordinates.
      reserveWorkflowRefreshNodes(
        workflowNodesRef.current,
        nextWorkflow.nodes,
        immediateRevealNodeIdsRef.current,
        reserveRevealNodeIdsRef.current,
      );
    },
  }), [
    applyWorkflow,
    mergeNode,
    mergePublishedAsset,
  ]);
  const live = useAgentCanvasRuntime(workflow, runtimeCallbacks, patchNode);
  const workflowId = workflow?.workflow_id ?? "";
  const execution = useAgentCanvasExecutionSettings(workflowId, live.state.settingsRevision);
  const { reload: reloadSettings } = execution;
  const settingsFailed = !execution.settings && execution.error !== null;
  const settingsPending = !execution.settings && !settingsFailed;
  const project = useCodexProject(workflow, execution.settings, live.state.codexEvent, live.state.settingsRevision);
  // Without the settings nothing runs from this page. The chat stays open, the server checks its messages.
  const codex = useMemo(() => settingsFailed
    ? { ...project, executorStatus: "unavailable" as const, refresh: reloadSettings } : project,
  [project, settingsFailed, reloadSettings]);
  const { isCodex, usesCodex, executorStatus, refresh: refreshCodex } = codex;
  const executorsReady = !settingsPending && executorStatus === "ready";
  const films = useFilmChecks(workflow, isCodex);
  const selected = session.state.selectedNode;
  const providerModels = useAgentCanvasProviderModels(workflow,
    executorsReady && selected && !usesCodex(selected.node_id) ? selected : null);
  const hasRunnableDraft = executorsReady && workflow && hasPromptReadyDraft(
    workflow.nodes.filter(node => usesCodex(node.node_id) === isCodex), usesCodex);
  const language = locale.startsWith("zh") ? "zh" : "en";
  const flowLabels = useMemo<Partial<AriaLabelConfig>>(() => language === "zh" ? {
    "controls.ariaLabel": "画布控制",
    "controls.zoomIn.ariaLabel": "放大",
    "controls.zoomOut.ariaLabel": "缩小",
    "controls.fitView.ariaLabel": "适应视图",
    "node.a11yDescription.default": "按回车键或空格键选择节点，按方向键移动，按 Delete 删除，按 Esc 取消。",
    "node.a11yDescription.ariaLiveMessage": ({ x, y }) => `已移动选中的节点，当前位置为（${x}，${y}）。`,
    "edge.a11yDescription.default": "按回车键或空格键选择连线，按 Delete 删除，按 Esc 取消。",
  } : {}, [language]);
  const {
    cancelRun,
    clearAutoRunNotice,
    refreshRuntime,
    refreshAssets,
    refreshWorkflow,
    runAll,
    runNode: submitNode,
    beginNodeRun,
  } = live.actions;
  const runNode = useCallback<AgentCanvasInlineWorkbenchProps["onRun"]>(async (node, requireExecutor, confirmedInputs) => {
    if (!executorsReady) return;
    await submitNode(node, {
      requireExecutor,
      ...(isCodex && requireExecutor === "provider" && confirmedInputs && { confirmedInputs }),
    });
    // A dependency queue has no task event until its inputs become ready.
    if (requireExecutor === "codex") refreshCodex();
  }, [executorsReady, isCodex, submitNode, refreshCodex]);
  const [nodes, setNodes] = useNodesState<AgentCanvasFlowNode>([]);
  const references = useMemo(() => projectRemakeReferences(workflow), [workflow]);
  const renderedNodes = useMemo(() => references.cards.length
    ? [...nodes, ...references.cards] : nodes, [nodes, references.cards]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [searchParams, setSearchParams] = useSearchParams();
  const openRemake = (open: boolean) => setSearchParams(current => {
    const next = new URLSearchParams(current);
    if (open) next.set("tool", "video-remake");
    else next.delete("tool");
    return next;
  }, { replace: true });
  const [assetsOpen, setAssetsOpen] = useState(false);
  const [addMenu, setAddMenu] = useState<"hover" | "pinned" | null>(null);
  const addMenuOpen = addMenu !== null;
  const previewAddMenu = useCallback((open: boolean) => {
    setAddMenu(current => current === "pinned" ? current : open ? "hover" : null);
  }, []);
  const addHover = useToolbarHover(previewAddMenu);
  const [openedWorkflow, setOpenedWorkflow] = useState<{ id: string; hadNodes: boolean } | null>(null);
  const briefPanelId = useId();
  const [briefPreview, setBriefPreview] = useState(false);
  const briefHover = useToolbarHover(setBriefPreview);
  const [chatPreference, setChatCollapsed] = useState<boolean | null>(null);
  if (workflow && workflow.workflow_id !== openedWorkflow?.id) {
    setOpenedWorkflow({ id: workflow.workflow_id, hadNodes: workflow.nodes.length > 0 });
    setBriefPreview(false);
    setAddMenu(null);
    setChatCollapsed(null);
  }
  const [canvasInteracting, setCanvasInteracting] = useState(false);
  const [dragEdgeProjection, setDragEdgeProjection] = useState<{
    liveEdgeIds: ReadonlySet<string>;
    frozenSnapshots: readonly FrozenCanvasEdgeSnapshot[];
  } | null>(null);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [videoPreview, setVideoPreview] = useState<{
    asset: ProjectAssetSummaryV2;
    title: string;
  } | null>(null);
  const [contextMenu, setContextMenu] = useState<(
    | {
      kind: "canvas";
      menuPosition: CanvasPositionV2;
      canvasPosition: CanvasPositionV2;
    }
    | {
      kind: "node";
      menuPosition: CanvasPositionV2;
      nodeId: string;
    }
  ) | null>(null);
  const [surfaceError, setSurfaceError] = useState<string | null>(null);
  const [brandDecisions, setBrandDecisions] = useState<BrandDecisionPanelV1 | null>(null);
  const [brandDecisionsRefreshing, setBrandDecisionsRefreshing] = useState(false);
  const [brandDecisionsResolved, setBrandDecisionsResolved] = useState(false);
  const [brandSkillsWorkflowId, setBrandSkillsWorkflowId] = useState<string | null>(null);
  const brandWorkflowId = workflow?.workflow_id ?? null;
  const refreshBrandDecisions = useCallback(async () => {
    if (!brandWorkflowId) return null;
    setBrandDecisionsRefreshing(true);
    try {
      const decisions = await agentCanvasApi.brandDecisions(brandWorkflowId);
      setBrandDecisions(decisions);
      return decisions.journey.stage;
    } catch {
      // A transient read failure must not erase confirmed Brand decisions.
      return null;
    } finally {
      setBrandDecisionsRefreshing(false);
      setBrandDecisionsResolved(true);
    }
  }, [brandWorkflowId]);
  useEffect(() => {
    if (!brandWorkflowId) {
      setBrandDecisions(null);
      setBrandDecisionsResolved(true);
      return undefined;
    }
    let cancelled = false;
    setBrandDecisionsResolved(false);
    setBrandDecisionsRefreshing(true);
    agentCanvasApi.brandDecisions(brandWorkflowId)
      .then((response) => {
        if (!cancelled) setBrandDecisions(response);
      })
      .catch(() => {
        if (!cancelled) setBrandDecisions(null);
      })
      .finally(() => {
        if (!cancelled) {
          setBrandDecisionsRefreshing(false);
          setBrandDecisionsResolved(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [brandWorkflowId]);
  const connectionEffects = useContext(ConnectionEffectContext);
  useEffect(() => () => connectionEffects?.clear(), [connectionEffects, workflow?.workflow_id]);
  const { displayEdges, submit: submitOptimisticConnection, cancelForNodes: cancelPendingNodeConnections, nextOrder: nextConnectionOrder } = useOptimisticCanvasConnections({
    workflow,
    edges,
    createBinding,
    onError: (error) => setSurfaceError(canvasAuthoringErrorMessage(error)),
    onStarted: (request, connectionId) => {
      if (!workflow || request.source.kind !== "node_output") return;
      connectionEffects?.publish(workflow.workflow_id, request.target_node_id, connectionId,
        canvasConnectionColor(request.source.source_node_id));
    },
  });
  const [connectionPolicy, setConnectionPolicy] = useState<CanvasConnectionPolicyV2 | null>(null);
  const [connectedNodeMenu, setConnectedNodeMenu] = useState<DroppedCanvasConnection | null>(null);
  const creatingConnectedNodeRef = useRef(false);
  const ignoreConnectionReleaseClickRef = useRef(false);
  const closeConnectedNodeMenu = useCallback(() => setConnectedNodeMenu(null), []);
  const flowRef = useRef<ReactFlowInstance<AgentCanvasFlowNode, Edge> | null>(null);
  const edgeZoomControllerRef = useRef<CanvasEdgeZoomController | null>(null);
  const previewPrefetchRef = useRef<CanvasPreviewPrefetchHandle | null>(null);
  const activeWorkflowIdRef = useRef(workflow?.workflow_id ?? "no-workflow");
  const workflowNodesRef = useRef(workflow?.nodes ?? []);
  const composerDropRef = useRef<ComposerDrop>(null);
  const draggedImageRef = useRef<DragImage | null>(null);
  const dragStartPositionsRef = useRef<CanvasLayoutPositionV2[]>([]);
  const canonicalNodesRef = useRef<readonly AgentCanvasFlowNode[]>([]);
  const visibleCanonicalNodesRef = useRef<readonly AgentCanvasFlowNode[]>([]);
  const visibleCanonicalNodeIdsRef = useRef<readonly string[]>([]);
  const presentedNodesRef = useRef<readonly AgentCanvasFlowNode[]>([]);
  const canonicalEdgesRef = useRef<readonly Edge[]>([]);
  const presentedEdgesRef = useRef<readonly Edge[]>([]);
  const canonicalProjectionInputsRef = useRef<{
    workflowId: string;
    nodes: readonly CanvasNodeV2[];
    assets: readonly ProjectAssetSummaryV2[];
    callbacks: AgentCanvasNodeCallbacks;
    activeWorkbenchNodeId: string | null;
    runtime: typeof live.state.runtime;
  } | null>(null);
  const initialLayoutRepairWorkflowIdsRef = useRef(new Set<string>());
  const installedViewportWorkflowIdRef = useRef<string | null>(null);
  const viewportInstallFrameRef = useRef<number | null>(null);
  const layoutButtonRef = useRef<HTMLButtonElement>(null);
  const activeDraggedNodeIdsRef = useRef(new Set<string>());
  const canvasInteractionReasonsRef = useRef(new Set<CanvasInteractionReason>());
  const dragCancellationPendingRef = useRef(false);

  if (edgeZoomControllerRef.current === null) {
    edgeZoomControllerRef.current = createCanvasEdgeZoomController({
      getElement: () => pointerSpotlight.hostRef.current,
    });
  }

  useEffect(() => () => {
    edgeZoomControllerRef.current?.dispose();
  }, []);
  const latestPresentedNodesRef = useRef<readonly AgentCanvasFlowNode[]>([]);
  const pendingPresentedNodesRef = useRef<readonly AgentCanvasFlowNode[] | null>(null);
  const flowNodesRef = useRef<readonly AgentCanvasFlowNode[]>(nodes);
  const pendingDragNodeChangesRef = useRef(new Map<string, NodeChange<AgentCanvasFlowNode>>());
  const pendingDragNodeFrameRef = useRef<number | null>(null);
  const referenceUploadInputRef = useRef<HTMLInputElement>(null);
  activeWorkflowIdRef.current = workflow?.workflow_id ?? "no-workflow";
  workflowNodesRef.current = workflow?.nodes ?? [];
  useEffect(() => {
    flowNodesRef.current = nodes;
  }, [nodes]);
  const visibleFrozenSnapshots = useMemo(() => {
    const visibleIds = new Set(displayEdges.map((edge) => edge.id));
    return dragEdgeProjection?.frozenSnapshots.filter((snapshot) => visibleIds.has(snapshot.id)) ?? [];
  }, [dragEdgeProjection, displayEdges]);
  const renderedEdges = useMemo(() => {
    if (!visibleFrozenSnapshots.length) return displayEdges;
    const frozenIds = new Set(visibleFrozenSnapshots.map((snapshot) => snapshot.id));
    return displayEdges.filter((edge) => !frozenIds.has(edge.id));
  }, [visibleFrozenSnapshots, displayEdges]);
  const setCanvasInteractionReason = useCallback((
    reason: CanvasInteractionReason,
    active: boolean,
  ) => {
    const reasons = canvasInteractionReasonsRef.current;
    const wasInteracting = reasons.size > 0;
    if (active) reasons.add(reason);
    else reasons.delete(reason);
    const nextInteracting = reasons.size > 0;
    if (nextInteracting && !wasInteracting) suspendPointerSpotlight();
    if (!nextInteracting && wasInteracting) resumePointerSpotlight();
    setCanvasInteracting((current) => current === nextInteracting ? current : nextInteracting);
  }, [resumePointerSpotlight, suspendPointerSpotlight]);
  const beginCanvasInteraction = useCallback((reason: CanvasInteractionReason) => {
    setCanvasInteractionReason(reason, true);
  }, [setCanvasInteractionReason]);
  const endCanvasInteraction = useCallback((reason: CanvasInteractionReason) => {
    setCanvasInteractionReason(reason, false);
  }, [setCanvasInteractionReason]);
  const clearCanvasInteractions = useCallback(() => {
    if (canvasInteractionReasonsRef.current.size) resumePointerSpotlight();
    canvasInteractionReasonsRef.current.clear();
    previewPrefetchRef.current?.setPaused(false);
    setCanvasInteracting(false);
  }, [resumePointerSpotlight]);
  const scheduleLayoutButtonFocus = useCallback(() => {
    window.requestAnimationFrame(() => layoutButtonRef.current?.focus());
  }, []);
  const restoreLayoutViewport = useCallback((viewport: Viewport, previewWorkflowId: string) => {
    if (activeWorkflowIdRef.current !== previewWorkflowId) return;
    return flowRef.current?.setViewport(viewport);
  }, []);
  const layoutPreview = useAgentCanvasLayoutPreview({
    workflowId: workflow?.workflow_id ?? "no-workflow",
    persistPositions: persistLayoutPreviewPositions,
    restoreViewport: restoreLayoutViewport,
    rollbackPositions: rollbackNodePositions,
    // The hook invokes this only for explicit Undo/Keep, so project navigation keeps its focus target.
    onUserResolution: scheduleLayoutButtonFocus,
  });
  const {
    active: layoutPreviewActive,
    begin: beginLayoutPreview,
    cancel: cancelLayoutPreview,
    keep: persistLayoutPreview,
    overlay: overlayLayoutPreview,
  } = layoutPreview;
  useAgentCanvasHistoryKeyboard(session.history, layoutPreviewActive);
  const undoLayoutPreview = useCallback(() => cancelLayoutPreview("explicit"), [cancelLayoutPreview]);
  const dismissLayoutPreview = useCallback(() => cancelLayoutPreview("implicit"), [cancelLayoutPreview]);
  const keepLayoutPreview = useCallback(() => {
    void persistLayoutPreview();
  }, [persistLayoutPreview]);
  const {
    focusedNodeId,
    highlightedNodeIds,
    focusNode: focusCanvasNode,
    revealNodes: revealCanvasNodes,
    exitFocus: exitCanvasNodeFocus,
    scheduleExitForNodeSelection,
  } = useAgentCanvasNodeFocus({
    flowRef,
    scopeKey: workflow?.workflow_id ?? "no-workflow",
  });
  const focusNode = useCallback((nodeId: string) => {
    setSelectedNodeId(nodeId);
    void flowRef.current?.fitView({
      nodes: [{ id: nodeId }],
      padding: 0.55,
      duration: reducedMotionPreference() ? 0 : 420,
      maxZoom: 1.15,
    });
  }, [setSelectedNodeId]);
  const revealQueue = useAgentCanvasNodeRevealQueue({
    workflowId: workflow?.workflow_id ?? null,
    flowRef,
    onFocusNode: focusNode,
    reducedMotion: reducedMotionPreference(),
  });
  const {
    activeNodeId: progressiveActiveNodeId,
    enqueue: enqueueReveal,
    interrupt: interruptReveal,
    releaseNodeIds: releaseRevealNodeIds,
    reserveNodeIds: reserveRevealNodeIds,
    syncCanonicalNodeIds: syncRevealCanonicalNodeIds,
    visibleNodeIds: visibleRevealNodeIds,
  } = revealQueue;
  reserveRevealNodeIdsRef.current = reserveRevealNodeIds;
  releaseRevealNodeIdsRef.current = releaseRevealNodeIds;
  const revealAvailableCanvasNodes = useCallback((nodeIds: string[]) => {
    const visibleNodeIds = new Set(flowNodesRef.current.map((node) => node.id));
    revealCanvasNodes(nodeIds.filter((nodeId) => visibleNodeIds.has(nodeId)));
  }, [revealCanvasNodes]);

  // Register receipt-owned nodes before the Workflow refresh triggered by the
  // same event can make them visible. Edges remain hidden because they are
  // derived exclusively from visible node ids.
  useEffect(() => {
    live.state.chatEvents.forEach((event) => {
      if (event.event_type !== "action_receipt_created") return;
      const createdNodeIds = event.payload?.created_node_ids;
      if (!Array.isArray(createdNodeIds)) return;
      const ids = createdNodeIds.filter((id): id is string => typeof id === "string");
      if (ids.length) reserveRevealNodeIds(ids);
    });
  }, [live.state.chatEvents, reserveRevealNodeIds]);

  // A provider credential that cannot pay shows up either on the node
  // projection (submit and poll failures keep the provider message) or on the
  // live runtime snapshot, so both sources feed the same notice store.
  useEffect(() => {
    if (!workflow) return;
    const nodesById = new Map(workflow.nodes.map((node) => [node.node_id, node]));
    workflow.nodes.forEach((node) => {
      reportProviderBalanceNotice(providerBalanceNoticeFromNode(node));
    });
    const nodeRuntime = live.state.runtime?.node_runtime;
    if (!nodeRuntime) return;
    Object.values(nodeRuntime).forEach((runtime) => {
      const node = nodesById.get(runtime.node_id);
      if (!node) return;
      reportProviderBalanceNotice(
        providerBalanceNoticeFromNodeRuntime(node, runtime.error),
      );
    });
  }, [live.state.runtime, workflow]);

  // Fallback scan: any failure text the surface shows can be the only surviving
  // trace of a provider billing rejection.
  useEffect(() => {
    [
      surfaceError,
      session.state.authoringError,
      live.state.runtimeError,
    ].forEach((text) => {
      reportProviderBalanceNotice(providerBalanceNoticeFromText(text));
    });
  }, [live.state.runtimeError, session.state.authoringError, surfaceError]);

  useEffect(() => {
    let active = true;
    void agentCanvasApi.agentCanvasConnectionPolicy()
      .then((policy) => {
        if (active) setConnectionPolicy(policy);
      })
      .catch((error) => {
        if (active) setSurfaceError(canvasAuthoringErrorMessage(error));
      });
    return () => {
      active = false;
    };
  }, []);

  const openEditing = useCallback((nodeId: string) => {
    setEditingNodeId(nodeId);
    setSelectedNodeId(nodeId);
  }, [setSelectedNodeId]);

  const addRenderedEditingAssetToCanvas = useCallback(async (asset: ProjectAssetSummaryV2) => {
    if (!workflow || !editingNodeId) {
      throw new Error(t("Select an Editing node before importing an export."));
    }
    const editingNode = workflow.nodes.find((candidate) => (
      candidate.node_id === editingNodeId && candidate.node_type === "editing"
    ));
    if (!editingNode) throw new Error(t("The Editing node is no longer available."));
    const editingAsset = editingNode.output_asset_id
      ? workflow.assets.find((asset) => asset.asset_id === editingNode.output_asset_id) ?? null
      : null;
    const sourceSize = agentCanvasNodePlacementSize(
      editingNode.node_type,
      editingAsset ? { width: editingAsset.width, height: editingAsset.height } : null,
    );
    const videoSize = agentCanvasNodePlacementSize("video");
    const position = findAvailableCanvasPosition(
      workflow.nodes,
      {
        x: editingNode.position.x + sourceSize.width + AGENT_CANVAS_NODE_HORIZONTAL_GAP,
        y: editingNode.position.y,
      },
      {
        assets: workflow.assets,
        candidateNodeType: "video",
        candidateDimensions: videoSize,
      },
    );
    setSurfaceError(null);
    try {
      if (!asset.version_id) throw new Error(t("The exported video could not be added to canvas."));
      await importEditingExport(editingNodeId, {
        editor_asset_id: asset.asset_id,
        editor_version_id: asset.version_id,
        title: asset.display_name || "Exported video",
        position,
      });
      setEditingNodeId(null);
    } catch (error) {
      setSurfaceError(error instanceof Error ? error.message : t("The exported video could not be added to canvas."));
      throw error;
    }
  }, [editingNodeId, importEditingExport, t, workflow]);

  const closeVideoPreview = useCallback(() => {
    setVideoPreview(null);
  }, []);

  const uploadSelectedNodeReferences = useCallback(async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    const targetNode = session.state.selectedNode;
    if (!workflow || !targetNode || !files.length) return;
    if (targetNode.node_type === "editing") {
      setSurfaceError(t("Use connected Video and Audio nodes as Editing inputs."));
      return;
    }
    const imageFiles = files.filter((file) => file.type.startsWith("image/"));
    if (imageFiles.length !== files.length) {
      setSurfaceError(t("Only image files can be attached as prompt references."));
      return;
    }
    const batch = beginUpload(imageFiles);
    setSurfaceError(null);
    try {
      const startOrder = workflow.bindings.filter((binding) => (
        binding.target_node_id === targetNode.node_id
      )).length;
      for (const [index, file] of imageFiles.entries()) {
        const formData = new FormData();
        formData.append("file", file);
        formData.append("metadata", JSON.stringify({
          media_type: "image",
          title: file.name.replace(/\.[^.]+$/, "") || file.name,
          semantic_role: null,
          metadata: {},
        }));
        const uploaded = await agentCanvasApi.uploadAgentCanvasAsset(
          workflow.workflow_id,
          formData,
          createOperationKey("node-reference-upload"),
          batch.file(index),
        );
        if (!uploaded.asset.version_id) {
          throw new Error(`Uploaded image ${uploaded.asset.display_name} has no immutable AssetVersion.`);
        }
        await createBinding({
          source: {
            kind: "image_asset",
            source_asset_id: uploaded.asset.asset_id,
            source_asset_version_id: uploaded.asset.version_id,
          },
          target_node_id: targetNode.node_id,
          input_role: "image_reference",
          enabled: true,
          order: startOrder + index,
        });
      }
      await refreshWorkflow();
    } catch (error) {
      setSurfaceError(error instanceof Error ? error.message : t("Reference upload failed."));
    } finally {
      batch.finish();
    }
  }, [createBinding, refreshWorkflow, session.state.selectedNode, t, workflow]);

  const saveImageToLibrary = useCallback(async (
    assetId: string,
    request: SaveAgentCanvasImageToLibraryRequestV2,
  ) => {
    await agentCanvasApi.saveAgentCanvasImageToLibrary(
      assetId,
      request,
      createOperationKey("save-image-to-library"),
    );
  }, []);

  const workbenchRuntime = session.state.selectedNodeId ? live.state.runtime : null;
  const renderWorkbench = useCallback((node: CanvasNodeV2, runtime: NodeRuntimeV2 | null) => {
    if (!workflow || session.state.selectedNodeId !== node.node_id) return null;
    return (
      <Suspense fallback={null}>
        <AgentCanvasInlineWorkbench
          workflow={workflow}
          node={node}
          runtime={runtime}
          runtimeSnapshot={workbenchRuntime}
          patchNode={patchNode}
          patchBinding={patchBinding}
          deleteBinding={deleteBinding}
          connectionPolicy={connectionPolicy}
          providerModels={providerModels.models}
          providerDefaultModelRef={providerModels.defaultModelRef}
          providerModelsLoading={providerModels.loading}
          providerModelsError={providerModels.error}
          inputManifest={live.state.inputManifestsByNodeId[node.node_id]}
          modelResolution={live.state.modelResolutionsByNodeId[node.node_id]}
          inputReadinessIssue={live.state.inputReadinessIssue}
          onRun={runNode}
          onRunStart={beginNodeRun}
          runPending={live.state.pendingNodeIds.has(node.node_id)}
          onSaveImageToLibrary={saveImageToLibrary}
          onDelete={deleteNode}
          onOpenEditing={() => openEditing(node.node_id)}
          onWorkflowRefresh={refreshWorkflow}
          onOpenAssets={() => setAssetsOpen(true)}
          onUploadReferences={() => referenceUploadInputRef.current?.click()}
          onClose={() => setSelectedNodeId(null)}
        />
      </Suspense>
    );
  }, [beginNodeRun, connectionPolicy, deleteBinding, deleteNode, live.state.inputManifestsByNodeId, live.state.inputReadinessIssue, live.state.modelResolutionsByNodeId, live.state.pendingNodeIds, openEditing, patchBinding, patchNode, providerModels.defaultModelRef, providerModels.error, providerModels.loading, providerModels.models, refreshWorkflow, runNode, saveImageToLibrary, session.state.selectedNodeId, setSelectedNodeId, workbenchRuntime, workflow]);

  const openNodeVideoPreview = useCallback((nodeId: string, asset: ProjectAssetSummaryV2) => {
    const node = workflowNodesRef.current.find((candidate) => candidate.node_id === nodeId);
    setVideoPreview({
      asset,
      title: projectAssetName(asset) ?? node?.title ?? "",
    });
  }, []);

  const [renderedCanvasNodes, setRenderedCanvasNodes] = useState<{
    workflowId: string | null; ids: ReadonlySet<string>;
  }>({ workflowId: null, ids: EMPTY_RENDERED_CANVAS_NODE_IDS });
  const renderedCanvasWorkflowId = workflow?.workflow_id ?? null;
  useLayoutEffect(() => {
    setRenderedCanvasNodes({ workflowId: renderedCanvasWorkflowId, ids: EMPTY_RENDERED_CANVAS_NODE_IDS });
  }, [renderedCanvasWorkflowId]);
  const onCanvasNodeRendered = useCallback((workflowId: string, nodeId: string) => {
    if (workflowId !== renderedCanvasWorkflowId) return;
    setRenderedCanvasNodes(current => {
      const ids = current.workflowId === workflowId ? current.ids : EMPTY_RENDERED_CANVAS_NODE_IDS;
      return ids.has(nodeId) ? current : { workflowId, ids: new Set([...ids, nodeId]) };
    });
  }, [renderedCanvasWorkflowId]);
  const nodeCallbacks = useMemo<AgentCanvasNodeCallbacks>(() => ({
    onRendered: onCanvasNodeRendered,
    onExport: openEditing,
    onOpenEditing: openEditing,
    onOpenVideoPreview: openNodeVideoPreview,
    renderWorkbench,
  }), [onCanvasNodeRendered, openEditing, openNodeVideoPreview, renderWorkbench]);

  const canonicalNodes = useMemo(() => {
    if (!workflow) {
      canonicalProjectionInputsRef.current = null;
      canonicalNodesRef.current = [];
      return [];
    }
    const activeWorkbenchNodeId = session.state.selectedNodeId;
    const previousInputs = canonicalProjectionInputsRef.current;
    const structureUnchanged = previousInputs?.workflowId === workflow.workflow_id
      && previousInputs.nodes === workflow.nodes
      && previousInputs.assets === workflow.assets
      && previousInputs.callbacks === nodeCallbacks
      && previousInputs.activeWorkbenchNodeId === activeWorkbenchNodeId;
    let nextNodes: AgentCanvasFlowNode[];
    if (structureUnchanged && previousInputs?.runtime === live.state.runtime) {
      nextNodes = canonicalNodesRef.current as AgentCanvasFlowNode[];
    } else if (structureUnchanged) {
      const changedNodeIds = runtimeChangedCanvasNodeIds(canonicalNodesRef.current, live.state.runtime);
      nextNodes = patchAgentCanvasFlowNodes(
        workflow,
        live.state.runtime,
        nodeCallbacks,
        canonicalNodesRef.current,
        changedNodeIds,
        { activeWorkbenchNodeId },
      );
    } else {
      nextNodes = toAgentCanvasFlowNodes(workflow, live.state.runtime, nodeCallbacks, {
        previousNodes: canonicalNodesRef.current,
        activeWorkbenchNodeId,
      });
    }
    const stableNodes = reuseCanvasArray(canonicalNodesRef.current, nextNodes);
    canonicalNodesRef.current = stableNodes;
    canonicalProjectionInputsRef.current = {
      workflowId: workflow.workflow_id,
      nodes: workflow.nodes,
      assets: workflow.assets,
      callbacks: nodeCallbacks,
      activeWorkbenchNodeId,
      runtime: live.state.runtime,
    };
    return stableNodes;
  }, [live.state.runtime, nodeCallbacks, session.state.selectedNodeId, workflow]);
  useLayoutEffect(() => {
    // Snapshots can arrive after a reconnect without the source materialization event.
    // A Codex plan has no guided chat receipt to release its new nodes.
    const sourceIds = canonicalNodes.filter(node =>
      isCodex || usesCodex(node.id) || isGuidedSourceImage(node.data.node)).map(node => node.id);
    releaseRevealNodeIds(sourceIds);
    syncRevealCanonicalNodeIds(canonicalNodes.map((node) => node.id));
  }, [canonicalNodes, isCodex, usesCodex, releaseRevealNodeIds, syncRevealCanonicalNodeIds]);
  const visibleCanonicalNodes = useMemo(() => {
    const nextNodes = canonicalNodes.filter((node) => visibleRevealNodeIds.has(node.id));
    const stableNodes = reuseCanvasArray(visibleCanonicalNodesRef.current, nextNodes);
    visibleCanonicalNodesRef.current = stableNodes;
    return stableNodes;
  }, [canonicalNodes, visibleRevealNodeIds]);
  const visibleCanonicalNodeIds = useMemo(() => {
    const nextNodeIds = visibleCanonicalNodes.map((node) => node.id);
    const stableNodeIds = reuseCanvasArray(visibleCanonicalNodeIdsRef.current, nextNodeIds);
    visibleCanonicalNodeIdsRef.current = stableNodeIds;
    return stableNodeIds;
  }, [visibleCanonicalNodes]);
  const presentedNodes = useMemo<AgentCanvasFlowNode[]>(() => {
    const highlighted = new Set(highlightedNodeIds);
    const nextNodes = (overlayLayoutPreview(visibleCanonicalNodes) as AgentCanvasFlowNode[]).map((node) => {
      const classNames = (node.className ?? "")
        .split(/\s+/)
        .filter((className) => className && className !== "is-conversation-highlighted");
      if (highlighted.has(node.id)) classNames.push("is-conversation-highlighted");
      if (progressiveActiveNodeId === node.id) classNames.push("is-progressive-reveal");
      const runPending = live.state.pendingNodeIds.has(node.id);
      const note = workflow ? outputReferenceNote(workflow, node.data.node, locale, node.data.asset) : undefined;
      if (runPending || note) {
        return { ...node, className: classNames.join(" "), data: { ...node.data, runPending, outputReferenceNote: note } };
      }
      return classNames.join(" ") === (node.className ?? "")
        ? node
        : { ...node, className: classNames.join(" ") };
    });
    const stableNodes = reuseCanvasArray(presentedNodesRef.current, nextNodes);
    presentedNodesRef.current = stableNodes;
    return stableNodes;
  }, [highlightedNodeIds, live.state.pendingNodeIds, locale, overlayLayoutPreview, progressiveActiveNodeId, visibleCanonicalNodes, workflow]);
  const canonicalEdges = useMemo(
    () => {
      const nextEdges = workflow?.bindings
        ? toAgentCanvasFlowEdgesForNodeIds(
          workflow.bindings,
          [...visibleCanonicalNodeIds, ...references.cards.map(card => card.id)],
          canonicalEdgesRef.current,
          references.sources,
        )
        : [];
      const stableEdges = reuseCanvasArray(canonicalEdgesRef.current, nextEdges);
      canonicalEdgesRef.current = stableEdges;
      return stableEdges;
    },
    [visibleCanonicalNodeIds, workflow?.bindings, references],
  );
  const presentedEdges = useMemo(
    () => {
      const nextEdges = highlightNodeRelatedCanvasEdges(
        canonicalEdges,
        session.state.selectedNodeId,
        presentedEdgesRef.current,
      );
      const stableEdges = reuseCanvasArray(presentedEdgesRef.current, nextEdges);
      presentedEdgesRef.current = stableEdges;
      return stableEdges;
    },
    [canonicalEdges, session.state.selectedNodeId],
  );

  useEffect(() => {
    if (!workflow || !needsInitialCanvasLayout(visibleCanonicalNodes.map((node) => node.data.node))) return;
    const workflowId = workflow.workflow_id;
    const repairAttempts = initialLayoutRepairWorkflowIdsRef.current;
    if (repairAttempts.has(workflowId)) return;
    repairAttempts.add(workflowId);

    const visibleNodeIds = new Set(visibleCanonicalNodes.map((node) => node.id));
    let layoutResult: ReturnType<typeof computeAgentCanvasAutoLayout>;
    try {
      layoutResult = computeAgentCanvasAutoLayout(
        visibleCanonicalNodes.map(agentCanvasLayoutNodeFromFlowNode),
        enabledNodeLayoutEdges(workflow.bindings, visibleNodeIds),
        {
          isolatedRowWidth: Math.max(
            960,
            (pointerSpotlight.hostRef.current?.clientWidth ?? 960)
              / (flowRef.current?.getViewport().zoom ?? 1),
          ),
        },
      );
    } catch (error) {
      setSurfaceError(error instanceof Error ? error.message : t("Canvas layout could not be calculated."));
      return;
    }

    if (!layoutResult.positions.length) return;
    if (activeWorkflowIdRef.current !== workflowId) return;
    void updateNodePositions(layoutResult.positions)
      .then(() => {
        if (
          activeWorkflowIdRef.current !== workflowId
          || readAgentCanvasViewport(workflowId)
          || !flowRef.current
        ) return;
        const reducedMotion = typeof window.matchMedia === "function"
          && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        window.requestAnimationFrame(() => {
          if (activeWorkflowIdRef.current !== workflowId) return;
          void flowRef.current?.fitView({
            nodes: layoutResult.positions.map(({ node_id }) => ({ id: node_id })),
            padding: 0.22,
            maxZoom: 1,
            duration: reducedMotion ? 0 : 350,
          });
        });
      })
      .catch((error) => {
        if (activeWorkflowIdRef.current === workflowId) {
          setSurfaceError(error instanceof Error ? error.message : t("Canvas layout could not be saved."));
        }
      });
  }, [pointerSpotlight.hostRef, updateNodePositions, visibleCanonicalNodes, workflow]);

  useEffect(() => {
    latestPresentedNodesRef.current = presentedNodes;
    const deferred = deferNodeSnapshotDuringDrag(
      presentedNodes,
      flowNodesRef.current,
      activeDraggedNodeIdsRef.current,
    );
    pendingPresentedNodesRef.current = deferred.pendingNodes;
    if (!deferred.nodes) return;
    const nextSnapshot = reconcileCanvasFlowSnapshot(flowNodesRef.current, deferred.nodes);
    if (nextSnapshot === flowNodesRef.current) return;
    flowNodesRef.current = nextSnapshot;
    setNodes(nextSnapshot);
  }, [presentedNodes, setNodes]);

  const cancelActiveNodeDrag = useCallback(() => {
    if (draggedImageRef.current) composerDropRef.current?.hover(null, draggedImageRef.current);
    draggedImageRef.current = null;
    endCanvasInteraction("node-drag");
    setDragEdgeProjection(null);
    if (pendingDragNodeFrameRef.current !== null) {
      window.cancelAnimationFrame(pendingDragNodeFrameRef.current);
      pendingDragNodeFrameRef.current = null;
    }
    pendingDragNodeChangesRef.current.clear();
    if (!activeDraggedNodeIdsRef.current.size) return;
    dragCancellationPendingRef.current = true;
    const nextNodes = cancelNodeDrag(
      pendingPresentedNodesRef.current ?? latestPresentedNodesRef.current,
      flowNodesRef.current,
      activeDraggedNodeIdsRef.current,
    );
    pendingPresentedNodesRef.current = null;
    flowNodesRef.current = nextNodes;
    setNodes(nextNodes);
  }, [endCanvasInteraction, setNodes]);

  useEffect(() => {
    const activeDraggedNodeIds = activeDraggedNodeIdsRef.current;
    const pendingDragNodeChanges = pendingDragNodeChangesRef.current;
    const handleWindowBlur = () => {
      clearCanvasInteractions();
      cancelActiveNodeDrag();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") handleWindowBlur();
    };
    window.addEventListener("blur", handleWindowBlur);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("blur", handleWindowBlur);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      activeDraggedNodeIds.clear();
      pendingPresentedNodesRef.current = null;
      if (pendingDragNodeFrameRef.current !== null) {
        window.cancelAnimationFrame(pendingDragNodeFrameRef.current);
        pendingDragNodeFrameRef.current = null;
      }
      pendingDragNodeChanges.clear();
    };
  }, [cancelActiveNodeDrag, clearCanvasInteractions]);

  useEffect(() => {
    setEdges((current) => reconcileCanvasFlowSnapshot(
      current,
      reconcileSelectableCanvasEdges(presentedEdges, current),
    ));
  }, [presentedEdges, setEdges]);

  const clearEdgeSelection = useCallback(() => {
    setEdges((current) => {
      if (!current.some((edge) => edge.selected)) return current;
      return current.map((edge) => edge.selected ? { ...edge, selected: false } : edge);
    });
  }, [setEdges]);

  useEffect(() => {
    if (
      session.state.selectedNodeId
      && !canonicalNodes.some((node) => node.id === session.state.selectedNodeId)
    ) {
      setSelectedNodeId(null);
    }
  }, [canonicalNodes, session.state.selectedNodeId, setSelectedNodeId]);

  useEffect(() => {
    if (focusedNodeId && !canonicalNodes.some((node) => node.id === focusedNodeId)) {
      exitCanvasNodeFocus();
    }
  }, [canonicalNodes, exitCanvasNodeFocus, focusedNodeId]);

  const applyCanvasNodeChanges = useCallback((changes: NodeChange<AgentCanvasFlowNode>[]) => {
    if (!changes.length) return;
    const next = applyNodeChanges(changes, [...flowNodesRef.current]);
    flowNodesRef.current = next;
    setNodes(next);
  }, [setNodes]);

  const flushPendingDragNodeChanges = useCallback(() => {
    if (pendingDragNodeFrameRef.current !== null) {
      window.cancelAnimationFrame(pendingDragNodeFrameRef.current);
      pendingDragNodeFrameRef.current = null;
    }
    const changes = [...pendingDragNodeChangesRef.current.values()];
    pendingDragNodeChangesRef.current.clear();
    applyCanvasNodeChanges(changes);
  }, [applyCanvasNodeChanges]);

  const handleNodeChanges = useCallback((changes: NodeChange<AgentCanvasFlowNode>[]) => {
    const isDraggingPositionChange = (
      change: NodeChange<AgentCanvasFlowNode>,
    ): change is Extract<NodeChange<AgentCanvasFlowNode>, { type: "position" }> => (
      change.type === "position" && change.dragging === true
    );
    const deferred = changes.filter(isDraggingPositionChange);
    const immediate = changes.filter((change) => !isDraggingPositionChange(change));
    applyCanvasNodeChanges(immediate);
    if (!deferred.length) return;

    for (const change of deferred) {
      pendingDragNodeChangesRef.current.set(change.id, change);
    }
    if (pendingDragNodeFrameRef.current !== null) return;
    pendingDragNodeFrameRef.current = window.requestAnimationFrame(() => {
      pendingDragNodeFrameRef.current = null;
      const queued = [...pendingDragNodeChangesRef.current.values()];
      pendingDragNodeChangesRef.current.clear();
      applyCanvasNodeChanges(queued);
    });
  }, [applyCanvasNodeChanges]);

  const connect = useCallback(async (connection: Connection) => {
    if (!workflow || !connectionPolicy || !connection.source || !connection.target || connection.source === connection.target) {
      if (!connectionPolicy) setSurfaceError(t("Connection policy is still loading."));
      return;
    }
    const source = workflow.nodes.find((node) => node.node_id === connection.source);
    const target = workflow.nodes.find((node) => node.node_id === connection.target);
    if (!source || !target) return;
    const rule = connectionRuleForPair(connectionPolicy, source.node_type, target.node_type);
    if (!rule) {
      setSurfaceError(t("These node types cannot be connected."));
      return;
    }
    setSurfaceError(null);
    try {
      await submitOptimisticConnection({
        source: { kind: "node_output", source_node_id: source.node_id },
        target_node_id: connection.target,
        input_role: rule.default_role,
        enabled: true,
        order: nextConnectionOrder(connection.target),
      });
    } catch (error) {
      setSurfaceError(canvasAuthoringErrorMessage(error));
    }
  }, [connectionPolicy, nextConnectionOrder, submitOptimisticConnection, workflow]);

  const isValidCanvasConnection = useCallback((connection: Connection | Edge) => {
    if (!workflow || !connectionPolicy || !connection.source || !connection.target) return false;
    if (connection.source === connection.target) return false;
    const source = workflow.nodes.find((node) => node.node_id === connection.source);
    const target = workflow.nodes.find((node) => node.node_id === connection.target);
    if (!source || !target) return false;
    return Boolean(connectionRuleForPair(connectionPolicy, source.node_type, target.node_type));
  }, [connectionPolicy, workflow]);

  const finishCanvasConnection = useCallback<OnConnectEnd>((event, connection) => {
    if (!workflow || !flowRef.current || layoutPreview.active || creatingConnectedNodeRef.current) return;
    const dropped = droppedCanvasConnection(workflow.workflow_id, event, connection, flowRef.current.screenToFlowPosition);
    if (!dropped) return;
    if (!connectionPolicy) {
      setSurfaceError(t("Connection policy is still loading."));
      return;
    }
    setAddMenu(null);
    setContextMenu(null);
    setSurfaceError(null);
    ignoreConnectionReleaseClickRef.current = true;
    setConnectedNodeMenu(dropped);
  }, [connectionPolicy, layoutPreview.active, t, workflow]);

  useEffect(() => {
    if (connectedNodeMenu && (connectedNodeMenu.workflowId !== workflow?.workflow_id
      || !workflow.nodes.some((node) => node.node_id === connectedNodeMenu.anchorNodeId))) {
      setConnectedNodeMenu(null);
    }
  }, [connectedNodeMenu, workflow]);

  const recoverDeletedCanvasState = useCallback(async () => {
    setNodes(presentedNodes);
    setEdges((current) => reconcileSelectableCanvasEdges(presentedEdges, current));
    await refreshWorkflow();
  }, [presentedEdges, presentedNodes, refreshWorkflow, setEdges, setNodes]);

  const deleteEdges = useCallback((deleted: Edge[]) => {
    void deleteCanvasEntities(
      deleted.filter((edge) => !edge.data?.optimistic).map((edge) => edge.id),
      deleteBinding,
      recoverDeletedCanvasState,
    )
      .catch((error) => setSurfaceError(error instanceof Error ? error.message : t("The connection could not be removed.")));
  }, [deleteBinding, recoverDeletedCanvasState]);

  const deleteNodes = useCallback((deleted: AgentCanvasFlowNode[]) => {
    cancelPendingNodeConnections(deleted.map((node) => node.id));
    void deleteCanvasEntities(
      deleted.map((node) => node.id),
      deleteNode,
      recoverDeletedCanvasState,
    )
      .catch((error) => setSurfaceError(error instanceof Error ? error.message : t("The node could not be deleted.")));
  }, [cancelPendingNodeConnections, deleteNode, recoverDeletedCanvasState]);

  const deleteContextNode = useCallback((nodeId: string) => {
    const node = flowNodesRef.current.find((candidate) => candidate.id === nodeId);
    setContextMenu(null);
    if (node) deleteNodes([node]);
  }, [deleteNodes]);

  const openNodeContextMenu = useCallback((
    event: ReactMouseEvent,
    node: AgentCanvasFlowNode,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    clearEdgeSelection();
    setSelectedNodeId(node.id);
    setAddMenu(null);
    setConnectedNodeMenu(null);
    setContextMenu({
      kind: "node",
      menuPosition: { x: event.clientX, y: event.clientY },
      nodeId: node.id,
    });
  }, [clearEdgeSelection, setSelectedNodeId]);

  const cancelCurrentRun = useCallback(async () => {
    setSurfaceError(null);
    try {
      await cancelRun();
      refreshCodex();
    } catch (error) {
      setSurfaceError(isCodex ? codexErrorMessage(error, language)
        : error instanceof Error ? error.message : t("The run could not be cancelled."));
    }
  }, [cancelRun, isCodex, language, refreshCodex, t]);

  const canvasCenter = useCallback(() => {
    const bounds = pointerSpotlight.hostRef.current?.getBoundingClientRect();
    return bounds && flowRef.current?.screenToFlowPosition({
      x: bounds.left + bounds.width / 2,
      y: bounds.top + bounds.height / 2,
    });
  }, [pointerSpotlight.hostRef]);

  const canvasDropPosition = useCallback((screen: CanvasPositionV2) => {
    const hit = document.elementFromPoint(screen.x, screen.y);
    if (!hit?.closest(".react-flow__renderer") || !pointerSpotlight.hostRef.current?.contains(hit)) return null;
    return flowRef.current?.screenToFlowPosition(screen) ?? null;
  }, [pointerSpotlight.hostRef]);

  const createNode = useCallback(async (
    nodeType: AgentCanvasVisibleNodeTypeV2,
    preferredPosition?: CanvasPositionV2,
  ) => {
    if (!workflow) return;
    const position = findAvailableCanvasPosition(
      workflow.nodes,
      preferredPosition ?? canvasCenter() ?? { x: 120, y: 120 },
      {
        assets: workflow.assets,
        candidateNodeType: nodeType,
      },
    );
    setSurfaceError(null);
    setAddMenu(null);
    setContextMenu(null);
    try {
      await createCanvasNode(createDefaultCanvasNodeRequest(nodeType, position));
    } catch (error) {
      setSurfaceError(error instanceof Error ? canvasAuthoringErrorMessage(error) : t("The node could not be created."));
    }
  }, [canvasCenter, createCanvasNode, t, workflow]);

  const addReferences = useCallback(async (selections: AgentAssetReferenceSelection[]) => {
    if (!workflow || !session.state.selectedNode) {
      throw new Error(t("Select a target node before adding image references."));
    }
    if (session.state.selectedNode.node_type === "editing") {
      throw new Error(t("Editing nodes accept connected Video nodes and one BGM node, not image references."));
    }
    const targetNodeId = session.state.selectedNode.node_id;
    const startOrder = workflow.bindings.filter((binding) => binding.target_node_id === targetNodeId).length;
    for (const [index, selection] of selections.entries()) {
      await createBinding({
        source: toImageBindingSource(selection),
        target_node_id: targetNodeId,
        input_role: "image_reference",
        enabled: true,
        order: startOrder + index,
      });
    }
  }, [createBinding, session.state.selectedNode, workflow]);

  const createReadySourceNode = useCallback(async (
    selection: AgentAssetSourceNodeSelection,
    requestedPosition?: CanvasPositionV2,
    placement: "nearby" | "exact" = "nearby",
  ) => {
    if (!workflow) return;
    const preferredPosition = requestedPosition ?? canvasCenter() ?? { x: 180, y: 160 };
    const position = requestedPosition && placement === "exact"
      ? requestedPosition
      : findAvailableCanvasPosition(workflow.nodes, preferredPosition, {
          assets: workflow.assets,
          candidateNodeType: selection.mediaType,
          candidateDimensions: { width: selection.width, height: selection.height },
        });
    await createCanvasNode({
      node_type: selection.mediaType,
      creative_role: sourceAssetSemanticRole(selection.mediaType, selection.durationSeconds),
      role_contract_version: AGENT_CANVAS_ROLE_CONTRACT_VERSION,
      title: selection.displayName,
      structured_content: sourceAssetStructuredContent(
        selection.mediaType,
        selection.displayName,
        selection.durationSeconds,
      ),
      position,
      source_asset_id: selection.assetId,
    });
  }, [canvasCenter, createCanvasNode, workflow]);

  const addLibraryNode = useCallback((selection: AgentAssetSourceNodeSelection, drop?: CanvasPositionV2) => (
    createReadySourceNode(selection, drop, "exact")
  ), [createReadySourceNode]);

  const canvasMediaUpload = useCanvasMediaUpload({
    workflowId: workflow?.workflow_id,
    createSourceNode: createReadySourceNode,
  });
  const { openPicker } = canvasMediaUpload;
  const projectId = workflow?.project_id ?? "";
  const projectName = savedProjects.find(project => project.project_id === projectId)?.name
    || codex.state?.project_name || projectId;
  const canvasContext = useMemo(() => ({
    ...codex, projectId, projectName, workflowId, settingsPending,
    reloadWorkflow: refreshWorkflow,
    openClipPicker: (node: CanvasNodeV2) => openPicker(node.position, true),
  }), [codex, openPicker, projectId, projectName, refreshWorkflow, settingsPending, workflowId]);

  const createConnectedNodeFromMenu = useCallback(async (
    nodeType: AgentCanvasVisibleNodeTypeV2,
    inputRole: CanvasBindingInputRoleV2,
  ) => {
    if (!workflow || !connectedNodeMenu || creatingConnectedNodeRef.current
      || connectedNodeMenu.workflowId !== workflow.workflow_id) return;
    const anchor = workflow.nodes.find((node) => node.node_id === connectedNodeMenu.anchorNodeId);
    if (!anchor) return;
    const position = droppedCanvasNodePosition(connectedNodeMenu, nodeType);
    const targetNodeId = connectedNodeMenu.direction === "downstream"
      ? null
      : anchor.node_id;
    const order = targetNodeId
      ? nextConnectionOrder(targetNodeId)
      : 0;
    creatingConnectedNodeRef.current = true;
    const pending = { ...connectedNodeMenu, creating: true };
    setConnectedNodeMenu(pending);
    setSurfaceError(null);
    try {
      const node = await createConnectedNode({
        anchor_node_id: anchor.node_id,
        direction: connectedNodeMenu.direction,
        node: createDefaultCanvasNodeRequest(nodeType, position),
        binding: {
          input_role: inputRole,
          order,
        },
      });
      setConnectedNodeMenu((current) => current === pending ? { ...pending, createdNodeId: node.node_id } : current);
    } catch (error) {
      if (activeWorkflowIdRef.current === connectedNodeMenu.workflowId) {
        setConnectedNodeMenu((current) => current === pending ? null : current);
        setSurfaceError(canvasAuthoringErrorMessage(error));
      }
    } finally {
      creatingConnectedNodeRef.current = false;
    }
  }, [connectedNodeMenu, createConnectedNode, nextConnectionOrder, workflow]);

  const placeReceiptNodes = useCallback((receipt: Parameters<typeof placeActionReceiptNodes>[0]) => {
    reserveRevealNodeIds(receipt.created_node_ids);
    void placeActionReceiptNodes(receipt)
      .then((plan) => {
        if (!plan) {
          releaseRevealNodeIds(receipt.created_node_ids);
          return;
        }
        const planned = new Set(plan.orderedNodeIds);
        releaseRevealNodeIds(
          receipt.created_node_ids.filter((nodeId) => !planned.has(nodeId)),
        );
        enqueueReveal(plan);
      })
      .catch((error) => {
        setSurfaceError(error instanceof Error ? error.message : t("New canvas nodes could not be positioned."));
      });
  }, [enqueueReveal, placeActionReceiptNodes, releaseRevealNodeIds, reserveRevealNodeIds]);

  const organizeCanvas = useCallback(() => {
    const instance = flowRef.current;
    if (!workflow || !instance || layoutPreviewActive) return;

    const flowNodes = instance.getNodes().filter(node => !node.data.readOnlyReference);
    if (!flowNodes.length) return;
    const viewport = instance.getViewport();
    const isolatedRowWidth = Math.max(
      960,
      (pointerSpotlight.hostRef.current?.clientWidth ?? 960) / viewport.zoom,
    );
    let result: ReturnType<typeof computeAgentCanvasAutoLayout>;
    try {
      const visibleNodeIds = new Set(flowNodes.map((node) => node.id));
      result = computeAgentCanvasAutoLayout(
        flowNodes.map(agentCanvasLayoutNodeFromFlowNode),
        enabledNodeLayoutEdges(workflow.bindings, visibleNodeIds),
        { isolatedRowWidth },
      );
    } catch (error) {
      setSurfaceError(error instanceof Error ? error.message : t("Canvas layout could not be calculated."));
      return;
    }

    setSurfaceError(null);
    beginLayoutPreview({
      workflowId: workflow.workflow_id,
      workflow,
      nodes: flowNodes,
      targetPositions: result.positions,
      viewport,
    });
    const reducedMotion = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.requestAnimationFrame(() => {
      void instance.fitView({
        nodes: result.positions.map(({ node_id }) => ({ id: node_id })),
        padding: 0.2,
        maxZoom: 1,
        duration: reducedMotion ? 0 : 420,
      });
    });
  }, [beginLayoutPreview, layoutPreviewActive, pointerSpotlight.hostRef, workflow]);

  const scheduleWorkflowViewportInstall = useCallback((
    instance: ReactFlowInstance<AgentCanvasFlowNode, Edge>,
    nextWorkflow: AgentCanvasWorkflowV2,
  ) => {
    if (installedViewportWorkflowIdRef.current === nextWorkflow.workflow_id) return;
    if (viewportInstallFrameRef.current !== null) {
      window.cancelAnimationFrame(viewportInstallFrameRef.current);
    }
    installedViewportWorkflowIdRef.current = nextWorkflow.workflow_id;
    const workflowId = nextWorkflow.workflow_id;
    const nodeIds = [...nextWorkflow.nodes.map((node) => node.node_id), ...references.cards.map(card => card.id)];
    viewportInstallFrameRef.current = window.requestAnimationFrame(() => {
      viewportInstallFrameRef.current = null;
      if (activeWorkflowIdRef.current !== workflowId) return;
      const reducedMotion = typeof window.matchMedia === "function"
        && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      void installAgentCanvasWorkflowViewport({
        instance: {
          setViewport: (viewport, options) => instance.setViewport(viewport, options),
          fitView: (options) => instance.fitView(options),
        },
        workflowId,
        nodeIds,
        reducedMotion,
      }).catch(() => undefined);
    });
  }, [references.cards]);

  // A conversation can deliver the first plan after the empty canvas has
  // mounted. Let React Flow measure the new cards before fitting the view.
  const awaitingPlanLayout = isCodex && (
    !workflow?.nodes.length || renderedCanvasNodes.workflowId !== workflowId || !renderedCanvasNodes.ids.size
  );
  const initializeFlow = useCallback((instance: ReactFlowInstance<AgentCanvasFlowNode, Edge>) => {
    flowRef.current = instance;
    edgeZoomControllerRef.current?.setZoom(instance.getViewport().zoom);
    previewPrefetchRef.current?.setViewport(instance.getViewport());
    if (workflow && !awaitingPlanLayout) scheduleWorkflowViewportInstall(instance, workflow);
  }, [awaitingPlanLayout, scheduleWorkflowViewportInstall, workflow]);

  useEffect(() => {
    if (!workflow || awaitingPlanLayout) {
      installedViewportWorkflowIdRef.current = null;
      return;
    }
    const instance = flowRef.current;
    if (instance) scheduleWorkflowViewportInstall(instance, workflow);
  }, [awaitingPlanLayout, scheduleWorkflowViewportInstall, workflow]);

  useEffect(() => () => {
    if (viewportInstallFrameRef.current !== null) {
      window.cancelAnimationFrame(viewportInstallFrameRef.current);
    }
  }, []);

  const openCanvasContextMenu = useCallback((menuPosition: CanvasPositionV2) => {
    const canvasPosition = flowRef.current?.screenToFlowPosition(menuPosition) ?? { x: 120, y: 120 };
    clearEdgeSelection();
    setSelectedNodeId(null);
    setAddMenu(null);
    setConnectedNodeMenu(null);
    setContextMenu({ kind: "canvas", menuPosition, canvasPosition });
  }, [clearEdgeSelection, setSelectedNodeId]);

  if (!session.state.workspaceHydrated) {
    return <div className="agent-canvas-state">{t("Opening project...")}</div>;
  }
  if (!workflow) {
    return (
      <div className="agent-canvas-state agent-canvas-state--error">
        <strong>{t("Project canvas unavailable")}</strong>
        <span>{session.state.workspaceRestoreError || t("Open a project or create a new one.")}</span>
      </div>
    );
  }

  const editingNode = editingNodeId
    ? workflow.nodes.find((node) => node.node_id === editingNodeId && node.node_type === "editing") ?? null
    : null;
  const editingPreparation = editingNode
    ? live.state.editingPreparationByNodeId[editingNode.node_id]
    : undefined;
  const connectedMenuAnchor = connectedNodeMenu?.workflowId === workflow.workflow_id
    ? workflow.nodes.find((node) => node.node_id === connectedNodeMenu.anchorNodeId) ?? null
    : null;
  const running = Boolean(live.state.runtime?.active_execution_id);
  const noticeError = canvasMediaUpload.error || surfaceError || session.state.authoringError || live.state.runtimeError;
  const empty = workflow.nodes.length === 0;
  const resumeBrandChat = brandDecisions?.workflow_id === workflow.workflow_id
    && (openedWorkflow?.hadNodes || brandDecisions.journey.stage !== "brand-memory")
    && !window.matchMedia?.("(max-width: 900px)").matches;
  const chatCollapsed = chatPreference ?? !resumeBrandChat;
  const contextNode = contextMenu?.kind === "node"
    ? workflow.nodes.find(node => node.node_id === contextMenu.nodeId) : null;

  return (
    <CodexCanvasContext.Provider value={canvasContext}>
    <FilmChecksContext.Provider value={films}>
    <div className={`agent-canvas-page${chatCollapsed ? " is-chat-collapsed" : ""}${brandDecisions ? " is-brand-mode" : ""}`}>
      <CodexStatusStrip />
      {(submittingRemake || searchParams.get("tool") === "video-remake") && (
        !isCodex && execution.settings &&
        <Suspense fallback={null}>
          <VideoRemakeDialog key={workflow.workflow_id} workflow={workflow} actions={session.actions}
            origin={() => canvasCenter() ?? { x: 180, y: 160 }}
            onDraftReady={node => { focusNode(node.node_id); openRemake(false); }}
            onClose={() => openRemake(false)}
            // Commit the route and submission state together so a failed request keeps the same retry draft.
            onProgress={setRemakeProgress}
            onSubmissionChange={state => startTransition(() => {
              setRemakeProgress("");
              setSubmittingRemake(state === "pending");
              if (state !== "submitted") openRemake(state === "failed");
            })}
            onGenerate={async (node, batch) => {
              const videos = new Set((batch?.nodes ?? [node]).map(item => item.node_id));
              const flow = flowRef.current;
              const inputs = flow?.getEdges().filter(edge => videos.has(edge.target)) ?? [];
              const hasImages = inputs.some(edge => flow?.getNode(edge.source)?.data.node.node_type === "image");
              if (batch || hasImages) {
                setSelectedNodeId(node.node_id);
                const ids = new Set([...videos, node.node_id]);
                if (hasImages) inputs.forEach(edge => ids.add(edge.source));
                void flowRef.current?.fitView({
                  nodes: [...ids].map(id => ({ id })),
                  // Leave room for the final video to appear to the right of Editing.
                  padding: batch ? { left: "12%", right: hasImages ? "26%" : "39%", y: "14%" } : 0.22,
                  maxZoom: 1, duration: reducedMotionPreference() ? 0 : 420,
                });
              } else {
                focusNode(node.node_id);
              }
              if (!executorsReady) return "refused";
              return batch ? live.actions.runRemakeBatch(batch.nodes, batch.operationId)
                : submitNode(node, { requireExecutor: "provider" });
            }} />
        </Suspense>
      )}
      {!isCodex && !settingsPending && <ScenePromptFailureNoticeHost nodes={workflow.nodes} runtime={live.state.runtime}
        onInspect={nodeId => { setSelectedNodeId(nodeId); focusCanvasNode(nodeId); }} />}
      <aside className="workflow-rail" aria-label={t("Workspace tools")}>
        <PrimaryNavigation placement="workflow" clearGlass={false} assetsItem={
          <WorkflowAssetLibraryPreview key={workflow.workflow_id} onCreateNode={addLibraryNode} canvasDropPosition={canvasDropPosition} />
        } />
        <div className="agent-canvas-toolbar" role="group" aria-label={t("Canvas controls")}>
          <div className="agent-canvas-toolbar__add" {...addHover}>
            <button
              type="button"
              className={addMenuOpen ? "is-active" : ""}
              aria-label={t("Add node")}
              title={t("Add node")}
              aria-expanded={addMenuOpen}
              aria-haspopup="menu"
              onClick={() => setAddMenu(current => current === "pinned" ? null : "pinned")}
            >
              <PlusIcon /><span>{t("Add node")}</span>
            </button>
            {addMenuOpen ? (
              <AgentCanvasNodePicker
                className="agent-canvas-node-picker agent-canvas-add-menu"
                menuLabel={t("Add node types")}
                onSelect={(nodeType) => void createNode(nodeType)}
              />
            ) : null}
          </div>
          <button
            type="button"
            aria-label={t("Remake")}
            title={t("Remake a video")}
            aria-haspopup="dialog"
            disabled={submittingRemake || isCodex || !execution.settings}
            onClick={() => {
              setAddMenu(null);
              openRemake(true);
            }}
          >
            <VideoRemakeIcon /><span>{t("Remake")}</span>
          </button>
          <div className="agent-canvas-toolbar__layout">
            <button
              ref={layoutButtonRef}
              type="button"
              aria-label={t("Organize canvas")}
              title={t("Organize canvas")}
              disabled={!nodes.length || layoutPreview.active}
              onClick={organizeCanvas}
            >
              <LayoutIcon /><span>{t("Organize canvas")}</span>
            </button>
            {layoutPreview.active ? (
              <AgentCanvasLayoutConfirmation
                status={layoutPreview.status === "idle" ? "previewing" : layoutPreview.status}
                error={layoutPreview.error}
                onUndo={undoLayoutPreview}
                onDismiss={dismissLayoutPreview}
                onKeep={() => void keepLayoutPreview()}
                dismissExemptRef={pointerSpotlight.hostRef}
              />
            ) : null}
          </div>
          <button
            type="button"
            className={assetsOpen ? "is-active" : ""}
            aria-label={t("Open assets")}
            title={t("Assets")}
            onClick={() => setAssetsOpen(true)}
          >
            <AssetsIcon /><span>{t("Project assets")}</span>
          </button>
          <AgentCanvasExecutionModeControl execution={execution} />
          {running ? (
            <button
              type="button"
              aria-label={t("Cancel run")}
              title={t("Cancel run")}
              onClick={() => void cancelCurrentRun()}
            >
              <PauseIcon /><span>{t("Cancel run")}</span>
            </button>
          ) : (
            <button
              type="button"
              className={hasRunnableDraft ? "agent-canvas-toolbar__run" : undefined}
              aria-label={t(isCodex ? "Hand to Codex" : "Run all draft nodes")}
              aria-describedby={executorStatus === "ready" ? undefined : "codex-executor-status"}
              title={t(executorStatus === "checking" ? "Checking who will run each node."
                : executorStatus === "unavailable" ? "Could not verify who will run each node."
                : hasRunnableDraft ? isCodex ? "Hand to Codex" : "Run all" : "No prompt-ready drafts")}
              disabled={live.state.runPending || !hasRunnableDraft}
              onClick={() => void runAll(usesCodex, isCodex).then(refreshCodex).catch((error) => {
                reportProviderBalanceError(error);
                setSurfaceError(isCodex ? codexErrorMessage(error, language)
                  : error instanceof Error ? canvasAuthoringErrorMessage(error) : t("Run could not start."));
              })}
            >
              <PlayIcon /><span>{t(isCodex ? "Hand to Codex" : "Run all")}</span>
            </button>
          )}
          {brandDecisions && (
            <button type="button" className="workflow-brand-trigger" {...briefHover}
              aria-label={t("Brand decisions")} title={t("Brand decisions")}
              aria-controls={briefPanelId} aria-expanded={briefPreview}
              onFocus={event => {
                briefHover.onFocus();
                if (event.currentTarget.matches(":focus-visible")) setBriefPreview(true);
              }}>
              <DocumentIcon /><span>{t("Brand decisions")}</span>
            </button>
          )}
        </div>
        <span className={`agent-canvas-toolbar__connection is-${live.state.connectionState}`} title={live.state.runtimeError ?? undefined}>
          <i aria-hidden="true" />
          {t(live.state.connectionState)}
        </span>
      </aside>
      {brandDecisions ? (
        <ResizableBrandPanel id={briefPanelId} hidden={!briefPreview} {...briefHover}><BrandDecisionPanel
          cardsOnly
          decisions={brandDecisions}
          projectName={savedProjects.find((project) => project.project_id === brandDecisions.project_id)?.name}
          onRenameProject={renameProject}
          refreshing={brandDecisionsRefreshing}
          onRefresh={() => {
            void refreshBrandDecisions();
          }}
        /></ResizableBrandPanel>
      ) : null}
      {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- React Flow owns canvas keyboard and pointer semantics; this listener only distinguishes pane double-clicks. */}
      <div
        ref={pointerSpotlight.hostRef}
        className={`agent-canvas-board${layoutPreview.active ? " is-layout-previewing" : ""}${canvasInteracting ? " is-interacting" : ""}`}
        onContextMenu={(event) => event.preventDefault()}
        onPointerDownCapture={() => { ignoreConnectionReleaseClickRef.current = false; }}
        onKeyDownCapture={event => {
          const target = event.target;
          if (!(target instanceof HTMLElement) || !target.matches(".react-flow__node[data-id]")) return;
          const id = target.dataset.id;
          if (!id || (!isCodex && !usesCodex(id))) return;
          if (event.key === "Enter" || event.key === " ") setSelectedNodeId(id);
          if (event.key === "Escape") setSelectedNodeId(null);
        }}
        onPointerMove={pointerSpotlight.onPointerMove}
        onPointerLeave={pointerSpotlight.onPointerLeave}
        onPointerCancel={(event) => {
          pointerSpotlight.onPointerCancel(event);
          clearCanvasInteractions();
          cancelActiveNodeDrag();
        }}
        onDoubleClick={(event) => {
          const target = event.target;
          if (target instanceof Element && target.classList.contains("react-flow__pane")) {
            exitCanvasNodeFocus();
          }
        }}
      >
        <ReactFlow<AgentCanvasFlowNode, Edge>
          ariaLabelConfig={flowLabels}
          nodes={renderedNodes}
          edges={renderedEdges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          connectionLineComponent={AgentCanvasConnectionLine}
          connectionRadius={AGENT_CANVAS_CONNECTION_RADIUS}
          isValidConnection={isValidCanvasConnection}
          minZoom={0.05}
          maxZoom={focusedNodeId ? AGENT_CANVAS_FOCUS_MAX_ZOOM : 2}
          deleteKeyCode={["Backspace", "Delete"]}
          multiSelectionKeyCode={["Meta", "Control"]}
          selectionKeyCode="Shift"
          panOnScroll
          zoomOnDoubleClick={false}
          selectionOnDrag
          onlyRenderVisibleElements={true}
          nodesDraggable={!layoutPreview.active}
          onInit={initializeFlow}
          onMove={(_event, viewport) => {
            edgeZoomControllerRef.current?.setZoom(viewport.zoom);
            previewPrefetchRef.current?.setViewport(viewport);
          }}
          onEdgesChange={onEdgesChange}
          onNodesChange={handleNodeChanges}
          onNodeClick={(_event, node) => {
            if (node.data.readOnlyReference) return;
            clearEdgeSelection();
            setSelectedNodeId(node.id);
            scheduleExitForNodeSelection(node.id);
          }}
          onNodeDoubleClick={(event, node) => {
            event.preventDefault();
            event.stopPropagation();
            if (node.data.readOnlyReference) return;
            clearEdgeSelection();
            setSelectedNodeId(node.id);
            focusCanvasNode(node.id);
          }}
          onNodeContextMenu={(event, node) => {
            if (node.data.readOnlyReference) return event.preventDefault();
            openNodeContextMenu(event, node);
          }}
          onNodeDragStart={(_event, node, draggedNodes) => {
            interruptReveal();
            beginCanvasInteraction("node-drag");
            previewPrefetchRef.current?.setPaused(true);
            dragCancellationPendingRef.current = false;
            const draggedNodeIds = new Set([
              node.id,
              ...draggedNodes.map((item) => item.id),
            ]);
            const source = draggedNodeIds.size === 1 && workflow.nodes.find(item => item.node_id === node.id);
            draggedImageRef.current = source && source.node_type === "image" && source.output_asset_id
              ? { workflowId: workflow.workflow_id, nodeId: source.node_id,
                assetId: source.output_asset_id, versionId: source.output_asset_version_id }
              : null;
            dragStartPositionsRef.current = workflow.nodes
              .filter((item) => draggedNodeIds.has(item.node_id))
              .map((item) => ({ node_id: item.node_id, ...item.position }));
            beginNodeDrag(
              activeDraggedNodeIdsRef.current,
              node.id,
              draggedNodes.map((item) => item.id),
            );
            const projection = partitionCanvasEdges(displayEdges, draggedNodeIds);
            const frozenSnapshots = captureFrozenCanvasEdges(
              new Set(projection.frozenEdges.map((edge) => edge.id)),
              pointerSpotlight.hostRef.current,
            );
            if (frozenSnapshots.length === projection.frozenEdges.length) {
              setDragEdgeProjection({
                liveEdgeIds: new Set(projection.liveEdges.map((edge) => edge.id)),
                frozenSnapshots,
              });
            } else {
              setDragEdgeProjection(null);
            }
          }}
          onNodeDrag={event => {
            if (draggedImageRef.current) composerDropRef.current?.hover(dragPoint(event), draggedImageRef.current);
          }}
          onNodeDragStop={(event, node, draggedNodes) => {
            const image = draggedImageRef.current;
            draggedImageRef.current = null;
            if (image && composerDropRef.current?.hover(dragPoint(event), image)) {
              cancelActiveNodeDrag();
              dragCancellationPendingRef.current = false;
              previewPrefetchRef.current?.setPaused(false);
              composerDropRef.current.drop(image);
              return;
            }
            endCanvasInteraction("node-drag");
            previewPrefetchRef.current?.setPaused(false);
            setDragEdgeProjection(null);
            flushPendingDragNodeChanges();
            if (dragCancellationPendingRef.current) {
              dragCancellationPendingRef.current = false;
              return;
            }
            const changed = draggedNodes.length ? draggedNodes : [node];
            const dragResult = finishNodeDrag(
              pendingPresentedNodesRef.current ?? latestPresentedNodesRef.current,
              flowNodesRef.current,
              activeDraggedNodeIdsRef.current,
              changed,
            );
            pendingPresentedNodesRef.current = null;
            flowNodesRef.current = dragResult.nodes;
            setNodes(dragResult.nodes);
            if (dragResult.positions.length) {
              void moveNodes(dragStartPositionsRef.current, dragResult.positions).catch(() => {
                void refreshWorkflow().catch(() => {});
              });
            }
          }}
          onNodesDelete={deleteNodes}
          onConnect={(connection) => void connect(connection)}
          onConnectStart={closeConnectedNodeMenu}
          onConnectEnd={finishCanvasConnection}
          onEdgesDelete={deleteEdges}
          onPaneContextMenu={(event) => {
            event.preventDefault();
            openCanvasContextMenu({ x: event.clientX, y: event.clientY });
          }}
          onPaneClick={() => {
            // A handle-to-pane drag also emits a click on release. Keep its menu open.
            if (ignoreConnectionReleaseClickRef.current) {
              ignoreConnectionReleaseClickRef.current = false;
              return;
            }
            clearEdgeSelection();
            setSelectedNodeId(null);
            setAddMenu(null);
            setConnectedNodeMenu(null);
            setContextMenu(null);
          }}
          onMoveStart={() => {
            interruptReveal();
            beginCanvasInteraction("viewport");
            previewPrefetchRef.current?.setPaused(true);
          }}
          onMoveEnd={(_event, viewport) => {
            endCanvasInteraction("viewport");
            edgeZoomControllerRef.current?.setZoom(viewport.zoom);
            previewPrefetchRef.current?.setViewport(viewport);
            previewPrefetchRef.current?.setPaused(false);
            if (shouldPersistAgentCanvasViewport({ focusedNodeId, layoutPreviewActive })) {
              writeAgentCanvasViewport(workflow.workflow_id, viewport);
            }
          }}
          fitView={false}
          colorMode="system"
          proOptions={{ hideAttribution: true }}
        >
          {connectedNodeMenu && connectedMenuAnchor ? (
            <AgentCanvasDroppedConnection connection={connectedNodeMenu} onConnected={closeConnectedNodeMenu} />
          ) : null}
          <AgentCanvasPointerBackgrounds />
          <CanvasEdgeFlowAnimator />
          {dragEdgeProjection ? (
            <FrozenCanvasEdgesOverlay snapshots={visibleFrozenSnapshots} />
          ) : null}
          <Controls position="bottom-left" orientation="horizontal" showInteractive={false} />
        </ReactFlow>

        <CanvasPreviewPrefetcher
          ref={previewPrefetchRef}
          nodes={canonicalNodes}
          boardRef={pointerSpotlight.hostRef}
        />

        {empty && !isCodex && (
          <CanvasTemplateShowcase
            onOpenChat={chatCollapsed ? () => setChatCollapsed(false) : undefined} />
        )}

        {session.history.notice ? (
          <div className="agent-canvas-notice" role="status">{session.history.notice}</div>
        ) : null}

        {!session.history.notice && noticeError ? (
          <button
            type="button"
            className="agent-canvas-notice"
            onClick={() => {
              canvasMediaUpload.clearError();
              setSurfaceError(null);
              clearAuthoringError();
            }}
          >
            {localizeCanvasError(noticeError, t)}
          </button>
        ) : null}

        {live.state.runAdmissionNotice && !canvasMediaUpload.uploading && !submittingRemake ? (
          <button
            type="button"
            className={`agent-canvas-notice agent-canvas-notice--info${isCodex ? " is-codex" : ""}`}
            aria-label={t("Dismiss run notice")}
            onClick={live.actions.clearRunAdmissionNotice}
          >
            <span role="status">{live.state.runAdmissionNotice}</span>
            {isCodex && <span aria-hidden="true">×</span>}
          </button>
        ) : null}

        {submittingRemake || canvasMediaUpload.uploading ? (
          <div className="agent-canvas-notice agent-canvas-notice--info" role="status">
            {submittingRemake ? remakeProgress || t("Preparing video generation…") : t("Uploading media and adding it to the canvas…")}
          </div>
        ) : null}

        {live.state.autoRunNotice && !canvasMediaUpload.uploading && !submittingRemake ? (
          <button
            type="button"
            className="agent-canvas-notice agent-canvas-notice--info"
            aria-label={t("Dismiss automatic run notice")}
            onClick={clearAutoRunNotice}
          >
            {t(live.state.autoRunNotice)}
          </button>
        ) : null}

        {assetsOpen ? (
          <div className="agent-canvas-overlay agent-canvas-overlay--assets" role="dialog" aria-modal="true" aria-label={t("Project assets")}>
            <Suspense fallback={null}>
              <AgentAssetBrowser
                workflowId={workflow.workflow_id}
                onClose={() => setAssetsOpen(false)}
                onAddReferences={addReferences}
                onCreateReadySourceNode={createReadySourceNode}
                onUploadComplete={refreshWorkflow}
              />
            </Suspense>
          </div>
        ) : null}

        {editingNode ? (
          <Suspense fallback={null}>
            <AgentCanvasEditingPanel
              workflow={workflow}
              node={editingNode}
              omittedNodeIds={editingPreparation?.omittedNodeIds ?? []}
              patchNode={patchNode}
              onClose={() => setEditingNodeId(null)}
              onRevisionConflict={refreshWorkflow}
              onAddRenderedAssetToCanvas={addRenderedEditingAssetToCanvas}
              onAssetsChanged={refreshWorkflow}
            />
          </Suspense>
        ) : null}

        {videoPreview ? (
          <Suspense fallback={null}>
            <AgentCanvasVideoPreviewDialog
              asset={videoPreview.asset}
              title={videoPreview.title}
              onClose={closeVideoPreview}
            />
          </Suspense>
        ) : null}

        <input
          ref={canvasMediaUpload.inputRef}
          className="agent-canvas-reference-upload-input"
          type="file"
          accept="image/*,video/*"
          tabIndex={-1}
          aria-label={t("Upload image or video to canvas")}
          onChange={(event) => void canvasMediaUpload.onFileChange(event)}
        />

        <input
          ref={referenceUploadInputRef}
          className="agent-canvas-reference-upload-input"
          type="file"
          accept="image/*"
          multiple
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => void uploadSelectedNodeReferences(event)}
        />

        {contextMenu ? (
          contextMenu.kind === "node" ? (
            <AgentCanvasContextMenu
              menuPosition={contextMenu.menuPosition}
              onDeleteNode={() => deleteContextNode(contextMenu.nodeId)}
              onUseCodex={contextNode && executorsReady && !usesCodex(contextNode.node_id)
                && contextNode.execution_mode !== "source_only" && contextNode.node_type !== "editing" ? () => {
                  setContextMenu(null);
                  void setNodeExecutor(workflowId, contextNode.node_id, "codex")
                    .then(codex.onExecutorChanged)
                    .catch(error => setSurfaceError(codexErrorMessage(error, language)));
                } : undefined}
              onClose={() => setContextMenu(null)}
              onRelocate={openCanvasContextMenu}
            />
          ) : (
            <AgentCanvasContextMenu
              menuPosition={contextMenu.menuPosition}
              canvasPosition={contextMenu.canvasPosition}
              onCreateNode={(nodeType, position) => void createNode(nodeType, position)}
              uploading={canvasMediaUpload.uploading}
              onUploadMedia={(position) => {
                canvasMediaUpload.openPicker(position);
                setContextMenu(null);
              }}
              onClose={() => setContextMenu(null)}
              onRelocate={openCanvasContextMenu}
            />
          )
        ) : null}

        {connectedNodeMenu && !connectedNodeMenu.creating && connectedMenuAnchor && connectionPolicy ? (
          <AgentCanvasConnectedNodeMenu
            anchorNode={connectedMenuAnchor}
            direction={connectedNodeMenu.direction}
            point={connectedNodeMenu.point}
            policy={connectionPolicy}
            onSelect={(nodeType, inputRole) => void createConnectedNodeFromMenu(nodeType, inputRole)}
            onClose={closeConnectedNodeMenu}
          />
        ) : null}
      </div>

      <Suspense fallback={null}>
        <AgentCanvasChatPanel
          key={workflow.workflow_id}
          composerDropRef={composerDropRef}
          workflow={workflow}
          runtime={live.state.runtime}
          chatRevision={live.state.chatRevision}
          chatEvents={live.state.chatEvents}
          onFocusNode={focusNode}
          onActionReceipt={placeReceiptNodes}
          onWorkflowRefresh={refreshWorkflow}
          onRuntimeRefresh={refreshRuntime}
          onAssetsRefresh={refreshAssets}
          brandMode={brandDecisions?.mode === "brand"}
          brandStage={brandDecisions?.journey.stage ?? null}
          brandDecisions={brandDecisions}
          brandSkillPickerOpen={brandSkillsWorkflowId === workflow.workflow_id}
          onBrandSkillPickerOpen={() => setBrandSkillsWorkflowId(workflow.workflow_id)}
          onBrandSkillPickerClose={() => setBrandSkillsWorkflowId(null)}
          onBrandDecisionsUpdated={setBrandDecisions}
          brandContextReady={Boolean(
            !brandWorkflowId
            || (
              brandDecisionsResolved
              && (brandDecisions === null || brandDecisions.workflow_id === brandWorkflowId)
            )
          )}
          brandTreatmentReady={brandTreatmentStepsComplete(brandDecisions)}
          onBrandDecisionsRefresh={refreshBrandDecisions}
          onProjectsRefresh={refreshProjects}
          collapsed={chatCollapsed}
          showCollapsedTrigger={!empty || isCodex}
          onCollapsedChange={setChatCollapsed}
          onViewNodes={revealAvailableCanvasNodes}
          renderedCanvasNodeIds={renderedCanvasNodes.workflowId === workflow.workflow_id
            ? renderedCanvasNodes.ids : EMPTY_RENDERED_CANVAS_NODE_IDS}
        />
      </Suspense>
    </div>
    </FilmChecksContext.Provider>
    </CodexCanvasContext.Provider>
  );
}
