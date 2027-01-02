import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";

import { agentCanvasApi, isV2ApiError } from "../../../api/agentCanvasApi.ts";
import { createOperationKey } from "../../../api/operationKey.ts";
import type { UiMessageKey } from "../../../i18n/uiMessages.ts";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { codexErrorMessage } from "../codex/errors.ts";
import { useNodeLanguage } from "../codex/nodeCopy.ts";
import type {
  AgentCanvasWorkflowV2,
  CanvasNodeV2,
  CanvasNodePatchRequestV2,
  CanvasRuntimeEventV2,
  CanvasRuntimeModelResolutionV2,
  CanvasRuntimeSnapshotV2,
  CanvasRunRequestV2,
  ProviderInputManifestAuditV2,
  ProjectAssetSummaryV2,
  UpstreamInputReadinessIssueV2,
} from "../../../types-v2.ts";
import {
  normalizeCanvasRuntimeEventV2,
  normalizeProjectAssetSummaryV2,
} from "../model/normalizers.ts";
import { isSourceOnlyNode } from "../model/nodeExecutionMode.ts";
import { nodeRunActivity } from "../model/nodeRunActivity.ts";
import { isRunnableDraft } from "../model/promptPreparation.ts";
import { runnableDraftParameterMigrations } from "../model/providerModels.ts";
import { AGENT_CANVAS_SSE_EVENT_TYPES } from "./eventTypes.ts";
import {
  inputManifestAuditFromEvent,
  upstreamInputReadinessIssueFromDetails,
} from "./inputManifestAudit.ts";
import { resolvePublishedAssets } from "./publishedAssets.ts";
import { nodeRunRequest, type NodeRunOptions } from "./runRequest.ts";
import { useNodeRunFeedback } from "./useNodeRunFeedback.ts";
import { modelResolutionFromEvent } from "./modelResolution.ts";
import type { AgentCanvasRuntimeRefreshPolicy } from "./runtimeEventPolicy.ts";
import { runtimeEventPolicy } from "./runtimeEventPolicy.ts";
import {
  isTerminalRuntimeEvent,
  runtimeRefreshIdentity,
  runtimeReflectsTerminalEvent,
  sameRuntimePresentation,
} from "./runtimeRefreshIdentity.ts";

const NON_TERMINAL_RUNTIME_REFRESH_WINDOW_MS = 120;
const ACTIVE_RUN_CHECK_INTERVAL_MS = 5_000;
// The chat explains how to repair a failed prompt, and a working node needs nothing.
const RUN_CANNOT_HELP = new Set<unknown>(["node_prompt_preparation_incomplete", "node_already_working"]);

function runtimeHasActiveWork(snapshot: CanvasRuntimeSnapshotV2) {
  return Boolean(snapshot.active_execution_id || snapshot.working_node_ids.length
    || snapshot.queued_node_ids.length || snapshot.waiting_node_ids.length);
}

type RuntimeCallbacks = {
  applyWorkflow: (workflow: AgentCanvasWorkflowV2) => void;
  beforeWorkflowApply?: (workflow: AgentCanvasWorkflowV2) => void;
  mergePublishedAsset: (asset: ProjectAssetSummaryV2, nodeId?: string | null) => void;
  mergeNode: (node: CanvasNodeV2) => void;
  onRuntimeEvent?: (event: CanvasRuntimeEventV2) => void;
};

type RuntimeNodePatcher = (
  nodeId: string,
  patch: CanvasNodePatchRequestV2,
) => Promise<void>;

export function useAgentCanvasRuntime(
  workflow: AgentCanvasWorkflowV2 | null,
  callbacks: RuntimeCallbacks,
  patchNode?: RuntimeNodePatcher,
) {
  const t = useTranslation();
  const language = useNodeLanguage();
  const patchNodeRef = useRef(patchNode);
  patchNodeRef.current = patchNode;
  const [runtime, setRuntime] = useState<CanvasRuntimeSnapshotV2 | null>(null);
  const [connectionState, setConnectionState] = useState<"idle" | "connecting" | "live" | "reconnecting" | "unavailable">("idle");
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [runPending, setRunPending] = useState(false);
  const { beginRun, beginPreparation, pendingNodeIds, awaitingAcknowledgement } = useNodeRunFeedback(workflow);
  const [chatRevision, setChatRevision] = useState(0);
  const [chatEvents, setChatEvents] = useState<CanvasRuntimeEventV2[]>([]);
  const [settingsRevision, setSettingsRevision] = useState(0);
  const [codexEvent, setCodexEvent] = useState<CanvasRuntimeEventV2 | null>(null);
  const [documentEvents, setDocumentEvents] = useState<CanvasRuntimeEventV2[]>([]);
  const [editingPreparationByNodeId, setEditingPreparationByNodeId] = useState<Record<
    string,
    { omittedNodeIds: string[]; manifestRevision: number | null }
  >>({});
  const [autoRunNotice, setAutoRunNotice] = useState<UiMessageKey | null>(null);
  const [runAdmissionNotice, setRunAdmissionNotice] = useState<string | null>(null);
  const [inputManifestsByNodeId, setInputManifestsByNodeId] = useState<Record<string, ProviderInputManifestAuditV2>>({});
  const [modelResolutionsByNodeId, setModelResolutionsByNodeId] = useState<Record<string, CanvasRuntimeModelResolutionV2>>({});
  const [inputReadinessIssue, setInputReadinessIssue] = useState<UpstreamInputReadinessIssueV2 | null>(null);
  const cursorRef = useRef(0);
  const runtimeRefreshRef = useRef<Promise<CanvasRuntimeSnapshotV2 | null> | null>(null);
  const workflowRefreshRef = useRef<Promise<void> | null>(null);
  const assetsRefreshRef = useRef<Promise<void> | null>(null);
  const runtimeRefreshQueuedRef = useRef(false);
  const runtimeRefreshTimerRef = useRef<number | null>(null);
  const workflowRefreshQueuedRef = useRef(false);
  const assetsRefreshQueuedRef = useRef(false);
  const pendingAssetPublishesRef = useRef<Map<string, string | null>>(new Map());
  const seenTransitionKeysRef = useRef<Set<string>>(new Set());
  const lastRuntimeRefreshIdentityRef = useRef<string | null>(null);
  const terminalReconcileTimersRef = useRef(new Map<string, number>());

  const workflowId = workflow?.workflow_id ?? null;
  const activeWorkflowIdRef = useRef<string | null>(workflowId);
  if (activeWorkflowIdRef.current !== workflowId) {
    activeWorkflowIdRef.current = workflowId;
    cursorRef.current = 0;
    runtimeRefreshRef.current = null;
    workflowRefreshRef.current = null;
    assetsRefreshRef.current = null;
    runtimeRefreshQueuedRef.current = false;
    if (runtimeRefreshTimerRef.current !== null) {
      window.clearTimeout(runtimeRefreshTimerRef.current);
      runtimeRefreshTimerRef.current = null;
    }
    workflowRefreshQueuedRef.current = false;
    assetsRefreshQueuedRef.current = false;
    pendingAssetPublishesRef.current.clear();
    seenTransitionKeysRef.current.clear();
    lastRuntimeRefreshIdentityRef.current = null;
    terminalReconcileTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    terminalReconcileTimersRef.current.clear();
  }

  useEffect(() => {
    setRuntime(null);
    setRuntimeError(null);
    setChatEvents([]);
    setChatRevision(0);
    setSettingsRevision(0);
    setCodexEvent(null);
    setDocumentEvents([]);
    setEditingPreparationByNodeId({});
    setAutoRunNotice(null);
    setRunAdmissionNotice(null);
    setInputManifestsByNodeId({});
    setModelResolutionsByNodeId({});
    setInputReadinessIssue(null);
  }, [workflowId]);

  const refreshRuntime = useCallback(async (): Promise<CanvasRuntimeSnapshotV2 | null> => {
    if (!workflowId) return null;
    if (runtimeRefreshRef.current) {
      runtimeRefreshQueuedRef.current = true;
      return runtimeRefreshRef.current;
    }
    const request = (async () => {
      let latest: CanvasRuntimeSnapshotV2 | null = null;
      do {
        runtimeRefreshQueuedRef.current = false;
        try {
          const next = await agentCanvasApi.agentCanvasRuntime(workflowId);
          if (activeWorkflowIdRef.current !== workflowId) return latest;
          latest = next;
          setRuntime((current) => (
            sameRuntimePresentation(current, next) ? current : next
          ));
          setRuntimeError(null);
        } catch (error) {
          if (activeWorkflowIdRef.current !== workflowId) return latest;
          if (isV2ApiError(error) && [404, 405, 501].includes(error.status)) {
            setConnectionState("unavailable");
            setRuntimeError("Agent Canvas runtime requires the matching backend update.");
            return latest;
          }
          lastRuntimeRefreshIdentityRef.current = null;
          setRuntimeError(error instanceof Error ? error.message : "Runtime refresh failed.");
        }
      } while (
        runtimeRefreshQueuedRef.current
        && activeWorkflowIdRef.current === workflowId
      );
      return latest;
    })().finally(() => {
        if (runtimeRefreshRef.current === request) runtimeRefreshRef.current = null;
      });
    runtimeRefreshRef.current = request;
    return request;
  }, [workflowId]);

  const clearScheduledRuntimeRefresh = useCallback(() => {
    if (runtimeRefreshTimerRef.current === null) return;
    window.clearTimeout(runtimeRefreshTimerRef.current);
    runtimeRefreshTimerRef.current = null;
  }, []);

  const scheduleRuntimeRefresh = useCallback(() => {
    if (runtimeRefreshTimerRef.current !== null) return;
    runtimeRefreshTimerRef.current = window.setTimeout(() => {
      runtimeRefreshTimerRef.current = null;
      void refreshRuntime();
    }, NON_TERMINAL_RUNTIME_REFRESH_WINDOW_MS);
  }, [refreshRuntime]);

  const refreshWorkflow = useCallback(async () => {
    if (!workflowId) return;
    if (workflowRefreshRef.current) {
      workflowRefreshQueuedRef.current = true;
      return workflowRefreshRef.current;
    }
    const request = (async () => {
      do {
        workflowRefreshQueuedRef.current = false;
        try {
          const { value } = await agentCanvasApi.agentCanvasWorkflowWithEtag(workflowId);
          if (activeWorkflowIdRef.current === workflowId) {
            callbacks.beforeWorkflowApply?.(value);
            callbacks.applyWorkflow(value);
          }
        } catch (error) {
          if (activeWorkflowIdRef.current === workflowId) {
            setRuntimeError(error instanceof Error ? error.message : "Workflow refresh failed.");
          }
        }
      } while (
        workflowRefreshQueuedRef.current
        && activeWorkflowIdRef.current === workflowId
      );
    })().finally(() => {
        if (workflowRefreshRef.current === request) workflowRefreshRef.current = null;
      });
    workflowRefreshRef.current = request;
    return request;
  }, [callbacks, workflowId]);

  const reconcileTerminalEvent = useCallback(async (
    event: CanvasRuntimeEventV2,
    policy: AgentCanvasRuntimeRefreshPolicy,
  ) => {
    const snapshot = await refreshRuntime();
    if (policy.refreshWorkflow) await refreshWorkflow();
    if (snapshot && runtimeReflectsTerminalEvent(snapshot, event)) return;
    const key = `${event.event_type}:${event.node_id ?? "workflow"}:${event.seq}`;
    if (terminalReconcileTimersRef.current.has(key)) return;
    const timer = window.setTimeout(() => {
      terminalReconcileTimersRef.current.delete(key);
      void refreshRuntime();
      if (policy.refreshWorkflow) void refreshWorkflow();
    }, 250);
    terminalReconcileTimersRef.current.set(key, timer);
  }, [refreshRuntime, refreshWorkflow]);

  // An acknowledged run can still miss its terminal event on a silent SSE connection.
  const hasActiveRun = Boolean(workflow?.nodes.some(nodeRunActivity)
    || (runtime?.workflow_id === workflowId && runtimeHasActiveWork(runtime)));
  const syncRunOutputs = useEffectEvent((snapshot: CanvasRuntimeSnapshotV2 | null) => {
    // The stream can start after one clip finished but before the rest of the batch.
    // Fetch the workflow (including assets) if the canvas missed a result.
    if (!snapshot || !runtimeHasActiveWork(snapshot) || snapshot.events_cursor > cursorRef.current
      || workflow?.nodes.some(node => nodeRunActivity(node) && (
        snapshot.ready_node_ids.includes(node.node_id) || snapshot.failed_node_ids.includes(node.node_id)
      ))) {
      void refreshWorkflow();
    }
  });
  useEffect(() => {
    if (!awaitingAcknowledgement && !hasActiveRun) return;
    let cancelled = false;
    const checkRun = async () => {
      if (runtimeRefreshRef.current || workflowRefreshRef.current) return;
      if (awaitingAcknowledgement) {
        void refreshRuntime();
        void refreshWorkflow();
        return;
      }
      const snapshot = await refreshRuntime();
      if (cancelled || activeWorkflowIdRef.current !== workflowId) return;
      syncRunOutputs(snapshot);
    };
    const onVisible = () => {
      if (!document.hidden) void checkRun();
    };
    const timer = window.setInterval(checkRun, awaitingAcknowledgement ? 2_000 : ACTIVE_RUN_CHECK_INTERVAL_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", checkRun);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", checkRun);
    };
  }, [awaitingAcknowledgement, hasActiveRun, refreshRuntime, refreshWorkflow, workflowId]);

  const refreshAssets = useCallback(async (event?: CanvasRuntimeEventV2) => {
    if (!workflowId) return;
    const published = event?.payload?.asset;
    if (published) {
      try {
        callbacks.mergePublishedAsset(
          normalizeProjectAssetSummaryV2(published),
          event?.node_id,
        );
        return;
      } catch {
        // Fall through to the canonical project asset list.
      }
    }
    const expectedAssetId = event?.asset_id
      ?? (typeof event?.payload?.asset_id === "string" ? event.payload.asset_id : null);
    if (!expectedAssetId) {
      await refreshWorkflow();
      return;
    }
    pendingAssetPublishesRef.current.set(expectedAssetId, event?.node_id ?? null);
    if (assetsRefreshRef.current) {
      assetsRefreshQueuedRef.current = true;
      return assetsRefreshRef.current;
    }
    const request = (async () => {
      do {
        assetsRefreshQueuedRef.current = false;
        try {
          const response = await agentCanvasApi.listAgentCanvasProjectAssets(workflowId);
          if (activeWorkflowIdRef.current !== workflowId) return;
          const pending = new Map(pendingAssetPublishesRef.current);
          pending.forEach((_nodeId, assetId) => pendingAssetPublishesRef.current.delete(assetId));
          const resolved = resolvePublishedAssets(response.assets, pending);
          resolved.matches.forEach(({ asset, nodeId }) => callbacks.mergePublishedAsset(asset, nodeId));
          if (resolved.unresolvedAssetIds.length) void refreshWorkflow();
        } catch (error) {
          if (activeWorkflowIdRef.current === workflowId) {
            setRuntimeError(error instanceof Error ? error.message : "Asset refresh failed.");
          }
        }
      } while (
        assetsRefreshQueuedRef.current
        && activeWorkflowIdRef.current === workflowId
      );
    })().finally(() => {
        if (assetsRefreshRef.current === request) assetsRefreshRef.current = null;
      });
    assetsRefreshRef.current = request;
    return request;
  }, [callbacks, refreshWorkflow, workflowId]);

  const processEvent = useCallback((event: CanvasRuntimeEventV2) => {
    if (event.seq <= cursorRef.current) return;
    cursorRef.current = event.seq;
    const transitionKey = event.transition_key;
    if (transitionKey) {
      if (seenTransitionKeysRef.current.has(transitionKey)) return;
      seenTransitionKeysRef.current.add(transitionKey);
      if (seenTransitionKeysRef.current.size > 500) {
        const oldest = seenTransitionKeysRef.current.values().next().value;
        if (typeof oldest === "string") seenTransitionKeysRef.current.delete(oldest);
      }
    }
    callbacks.onRuntimeEvent?.(event);
    const inputManifest = inputManifestAuditFromEvent(event);
    if (inputManifest) {
      setInputManifestsByNodeId((current) => ({
        ...current,
        [inputManifest.node_id]: inputManifest,
      }));
    }
    const modelResolution = modelResolutionFromEvent(event);
    if (modelResolution) {
      setModelResolutionsByNodeId((current) => ({
        ...current,
        [modelResolution.node_id]: modelResolution,
      }));
    }
    const policy = runtimeEventPolicy(event);
    const terminalRuntimeEvent = isTerminalRuntimeEvent(event.event_type);
    if (policy.refreshRuntime) {
      const refreshIdentity = runtimeRefreshIdentity(event);
      if (lastRuntimeRefreshIdentityRef.current !== refreshIdentity) {
        lastRuntimeRefreshIdentityRef.current = refreshIdentity;
        if (terminalRuntimeEvent) {
          clearScheduledRuntimeRefresh();
          void reconcileTerminalEvent(event, policy);
        } else {
          scheduleRuntimeRefresh();
        }
      }
    }
    if (policy.refreshWorkflow && !terminalRuntimeEvent) void refreshWorkflow();
    if (policy.refreshAssets) void refreshAssets(event);
    if (policy.refreshChat) {
      setChatEvents((current) => [...current, event].slice(-100));
      setChatRevision((current) => current + 1);
    }
    if (policy.refreshSettings) setSettingsRevision((current) => current + 1);
    if (policy.refreshCodex) setCodexEvent(event);
    if (policy.refreshDocuments) {
      setDocumentEvents((current) => [...current, event].slice(-50));
    }
    if (event.event_type === "editing_prepared" || event.event_type === "guided_editing_ready") {
      const nodeId = event.node_id
        ?? (typeof event.payload?.editing_node_id === "string" ? event.payload.editing_node_id : null);
      if (nodeId) {
        const omittedNodeIds = Array.isArray(event.payload?.omitted_node_ids)
          ? event.payload.omitted_node_ids.filter((item): item is string => typeof item === "string")
          : [];
        const manifestRevision = typeof event.payload?.manifest_revision === "number"
          && Number.isInteger(event.payload.manifest_revision)
          ? event.payload.manifest_revision
          : null;
        setEditingPreparationByNodeId((current) => ({
          ...current,
          [nodeId]: { omittedNodeIds, manifestRevision },
        }));
      }
    }
    if (event.event_type === "agent_auto_run_failed") {
      const error = event.payload?.error as { code?: unknown } | null | undefined;
      if (!RUN_CANNOT_HELP.has(error?.code)) {
        setAutoRunNotice(
          "Automatic generation could not start. The Draft is still available; use the node Run action to retry.",
        );
      }
    } else if (event.event_type === "agent_auto_run_submitted") {
      setAutoRunNotice(null);
    }
    const nodeId = policy.refreshEditingNodeId ?? policy.refreshNodeId;
    if (nodeId && workflowId) {
      void agentCanvasApi.agentCanvasNode(workflowId, nodeId)
        .then((node) => {
          if (activeWorkflowIdRef.current === workflowId) callbacks.mergeNode(node);
        })
        .catch(() => {});
    }
  }, [callbacks, clearScheduledRuntimeRefresh, refreshAssets, refreshWorkflow, reconcileTerminalEvent, scheduleRuntimeRefresh, workflowId]);

  useEffect(() => {
    if (!workflowId) {
      setRuntime(null);
      setConnectionState("idle");
      return undefined;
    }
    const terminalReconcileTimers = terminalReconcileTimersRef.current;
    let cancelled = false;
    let eventSource: EventSource | null = null;
    let reconnectTimer = 0;
    let reconnectAttempt = 0;
    let currentConnectionId = 0;

    const handleMessage = (message: MessageEvent<string>) => {
      try {
        processEvent(normalizeCanvasRuntimeEventV2(JSON.parse(message.data)));
      } catch {
        void refreshRuntime();
      }
    };

    const replayEvents = async (
      afterSeq: number,
      isActive: () => boolean = () => !cancelled,
    ): Promise<boolean> => {
      let replayCursor = afterSeq;
      let changed = false;
      for (;;) {
        const replay = await agentCanvasApi.agentCanvasEvents(workflowId, replayCursor, 200);
        if (!isActive() || activeWorkflowIdRef.current !== workflowId) return changed;
        if (replay.events.length) changed = true;
        replay.events.forEach(processEvent);
        const nextCursor = Math.max(cursorRef.current, replay.next_cursor, replayCursor);
        cursorRef.current = nextCursor;
        if (replay.events.length < 200 || nextCursor <= replayCursor) return changed;
        replayCursor = nextCursor;
      }
    };

    const connect = async () => {
      if (cancelled) return;
      setConnectionState(reconnectAttempt ? "reconnecting" : "connecting");
      const connectionId = ++currentConnectionId;
      const isCurrentConnection = () => !cancelled && connectionId === currentConnectionId;
      const initialConnection = cursorRef.current === 0;
      try {
        if (initialConnection) {
          const baselineRuntime = await agentCanvasApi.agentCanvasRuntime(workflowId);
          if (cancelled || activeWorkflowIdRef.current !== workflowId) return;
          setRuntime((current) => (
            sameRuntimePresentation(current, baselineRuntime) ? current : baselineRuntime
          ));
          cursorRef.current = baselineRuntime.events_cursor;
          setRuntimeError(null);
        }
        const streamCursor = cursorRef.current;
        eventSource = agentCanvasApi.openAgentCanvasEventStream(workflowId, streamCursor);
        eventSource.onmessage = handleMessage;
        AGENT_CANVAS_SSE_EVENT_TYPES.forEach((type) =>
          eventSource?.addEventListener(type, handleMessage as EventListener),
        );
        let postConnectSyncStarted = false;
        eventSource.onopen = () => {
          reconnectAttempt = 0;
          setConnectionState("live");
          if (postConnectSyncStarted) return;
          postConnectSyncStarted = true;
          void (async () => {
            // A runtime baseline can be newer than the Timeline snapshot that was
            // being assembled at the same time. Once the stream is truly open,
            // replay its boundary again and refresh the authoritative projections.
            try {
              const replayChanged = await replayEvents(streamCursor, isCurrentConnection);
              if (!isCurrentConnection()) return;
              if (replayChanged) {
                void refreshWorkflow();
                setChatRevision((current) => current + 1);
              }
            } catch (error) {
              if (!isCurrentConnection()) return;
              setRuntimeError(
                error instanceof Error
                  ? error.message
                  : "The live event stream could not be synchronized.",
              );
            }
          })();
        };
        eventSource.onerror = () => {
          if (connectionId === currentConnectionId) currentConnectionId += 1;
          eventSource?.close();
          eventSource = null;
          if (cancelled) return;
          reconnectAttempt += 1;
          setConnectionState("reconnecting");
          reconnectTimer = window.setTimeout(
            () => void connect(),
            Math.min(1000 * (2 ** Math.min(reconnectAttempt, 4)), 12_000),
          );
        };

        // Replay after installing SSE so events created after the baseline are
        // covered even if the stream's first delivery is delayed. The final
        // authority refresh runs from onopen, after the stream is confirmed live.
        await replayEvents(streamCursor, isCurrentConnection);
        if (cancelled) return;
      } catch (error) {
        if (cancelled) return;
        if (connectionId === currentConnectionId) currentConnectionId += 1;
        eventSource?.close();
        eventSource = null;
        if (isV2ApiError(error) && [404, 405, 501].includes(error.status)) {
          setConnectionState("unavailable");
          setRuntimeError("Live Agent Canvas events require the matching backend update.");
          return;
        }
        if (isV2ApiError(error) && error.code === "event_cursor_expired") {
          try {
            const latestRuntime = await agentCanvasApi.agentCanvasRuntime(workflowId);
            if (cancelled || activeWorkflowIdRef.current !== workflowId) return;
            setRuntime((current) => (
              sameRuntimePresentation(current, latestRuntime) ? current : latestRuntime
            ));
            cursorRef.current = latestRuntime.events_cursor;
            setRuntimeError(null);
            await refreshWorkflow();
            if (cancelled) return;
            setChatRevision((current) => current + 1);
            reconnectAttempt = 0;
            reconnectTimer = window.setTimeout(() => void connect(), 0);
            return;
          } catch (recoveryError) {
            if (cancelled) return;
            setRuntimeError(
              recoveryError instanceof Error
                ? recoveryError.message
                : "The live event cursor could not be recovered.",
            );
          }
        }
        reconnectAttempt += 1;
        setConnectionState("reconnecting");
        reconnectTimer = window.setTimeout(
          () => void connect(),
          Math.min(1000 * (2 ** Math.min(reconnectAttempt, 4)), 12_000),
        );
      }
    };

    cursorRef.current = 0;
    void connect();
    return () => {
      cancelled = true;
      window.clearTimeout(reconnectTimer);
      eventSource?.close();
      clearScheduledRuntimeRefresh();
      terminalReconcileTimers.forEach((timer) => window.clearTimeout(timer));
      terminalReconcileTimers.clear();
    };
  }, [clearScheduledRuntimeRefresh, processEvent, refreshRuntime, refreshWorkflow, workflowId]);

  const admitRun = useCallback(async function submit(request: CanvasRunRequestV2, key: string) {
    if (!workflowId) return null;
    setRunAdmissionNotice(null);
    try {
      // The global conflict dialog's explicit retry also needs admission feedback.
      return await agentCanvasApi.runAgentCanvas(workflowId, request, key, async () => {
        if (activeWorkflowIdRef.current === workflowId) await submit(request, key);
      });
    } catch (error) {
      if (!isV2ApiError(error) || error.status !== 409) throw error;
      const needsBilling = error.code === "provider_billing_confirmation_required";
      if (!needsBilling && error.code !== "node_executor_changed") throw error;
      // An executor change can leave the workflow ETag unchanged. Never replay
      // the user's intent with a different executor.
      if (activeWorkflowIdRef.current === workflowId) {
        setSettingsRevision(current => current + 1);
        setRunAdmissionNotice(needsBilling
          ? t("This project now uses Codex. Nothing started. Review the settings and confirm provider charges before running again.")
          : codexErrorMessage(error, language));
      }
      return null;
    }
  }, [language, t, workflowId]);

  const runAll = useCallback(async (usesCodex?: (nodeId: string) => boolean, codexOnly = false) => {
    if (!workflowId || !workflow) return;
    // One admission transaction can require only one executor.
    const selectNodes = codexOnly || workflow.nodes.some(node => usesCodex?.(node.node_id));
    const selection = selectNodes ? workflow.nodes.filter(node =>
      usesCodex?.(node.node_id) === codexOnly && isRunnableDraft(node, codexOnly)) : null;
    if (selection && !selection.length) return;
    setRunPending(true);
    try {
      const migrations = codexOnly ? [] : runnableDraftParameterMigrations(workflow)
        .filter(({ node_id }) => !usesCodex?.(node_id));
      const patchNode = patchNodeRef.current;
      if (migrations.length && !patchNode) {
        throw new Error("Global Run cannot migrate legacy provider parameters.");
      }
      for (const migration of migrations) {
        await patchNode!(migration.node_id, {
          parameters: migration.parameters,
        });
      }
      const accepted = await admitRun({
        require_executor: codexOnly ? "codex" : "provider",
        scope: selection ? "selected_nodes" : "all_drafts",
        node_ids: selection?.map(node => node.node_id) ?? [],
        // Provider parameter migration may have advanced the selected nodes.
        ...(selection && !migrations.length && {
          expected_node_revisions: Object.fromEntries(selection.map(node => [node.node_id, node.revision])),
        }),
        retry_failed: false,
        source_action: "global_run",
      }, createOperationKey("run-all"));
      if (accepted === null) return;
      const rejected = (accepted?.skipped ?? []).filter(({ reason }) => (
        reason.startsWith("model_") || reason.startsWith("provider_credentials_")
        || reason === "invalid_role_content" || reason === "node_parameter_unsupported"
      ));
      if (rejected.length) {
        const names = rejected.slice(0, 5).map(({ node_id }) => (
          workflow.nodes.find((node) => node.node_id === node_id)?.title || node_id
        ));
        if (rejected.length > names.length) names.push("…");
        setRunAdmissionNotice(t("Global Run skipped nodes with model or parameter issues: {nodes}.", { nodes: names.join(", ") }));
      }
      await refreshRuntime();
    } finally {
      setRunPending(false);
    }
  }, [admitRun, refreshRuntime, t, workflow, workflowId]);

  const runRemakeBatch = useCallback(async (nodes: CanvasNodeV2[], operationId: string) => {
    if (!workflowId || !nodes.length) throw new Error("No active Agent Canvas workflow.");
    const feedback = nodes.map(node => beginRun(node));
    const queueError = "The node could not be queued. Refresh the workflow and try again.";
    try {
      if (feedback.some(item => !item)) throw new Error(queueError);
      const accepted = await admitRun({
        require_executor: "provider",
        scope: "selected_nodes", source_action: "node_run", retry_failed: false,
        node_ids: nodes.map(node => node.node_id),
        expected_node_revisions: Object.fromEntries(nodes.map(node => [node.node_id, node.revision])),
      }, operationId);
      if (accepted === null) {
        feedback.forEach(item => item?.finish());
        return "refused" as const;
      }
      const queued = new Set([...accepted.accepted_node_ids, ...accepted.joined_node_ids]);
      if (!nodes.every(node => queued.has(node.node_id))) throw new Error(queueError);
      feedback.forEach(item => item?.accept(accepted.execution_id));
    } catch (error) {
      feedback.forEach(item => item?.finish());
      throw error;
    }
    // An accepted batch must not be resubmitted because a read failed.
    await Promise.allSettled([refreshRuntime(), refreshWorkflow()]);
  }, [admitRun, beginRun, refreshRuntime, refreshWorkflow, workflowId]);

  const runNode = useCallback(async (
    node: CanvasNodeV2,
    options: NodeRunOptions = {},
  ) => {
    if (!workflowId) return;
    if (!["text", "script", "image", "video", "audio"].includes(node.node_type)) return;
    if (isSourceOnlyNode(node)) return;
    if (!new Set(["draft", "failed", "ready"]).has(node.status)) return;
    const feedback = beginRun(node);
    if (!feedback) return;
    try {
      const request = nodeRunRequest(node, options);
      const accepted = await admitRun(
        request,
        createOperationKey(request.retry_failed ? "retry-node" : "run-node"),
      );
      if (accepted === null) {
        feedback.finish();
        return "refused" as const;
      }
      if (!feedback.isCurrent()) return;
      if (!accepted.accepted_node_ids.includes(node.node_id) && !accepted.joined_node_ids.includes(node.node_id)) {
        throw new Error("The node could not be queued. Refresh the workflow and try again.");
      }
      feedback.accept(accepted.execution_id);
      setInputReadinessIssue((current) => (
        current?.target_node_id === node.node_id ? null : current
      ));
      await Promise.all([refreshRuntime(), refreshWorkflow()]);
    } catch (error) {
      const current = feedback.isCurrent();
      feedback.finish();
      if (!current) return;
      if (isV2ApiError(error) && error.code === "upstream_inputs_not_ready") {
        const issue = upstreamInputReadinessIssueFromDetails(node.node_id, error.details);
        if (issue) setInputReadinessIssue(issue);
      }
      throw error;
    }
  }, [admitRun, beginRun, refreshRuntime, refreshWorkflow, workflowId]);

  const cancelRun = useCallback(async () => {
    if (!workflowId || !runtime?.active_execution_id) return;
    await agentCanvasApi.cancelAgentCanvasRun(
      workflowId,
      runtime.active_execution_id,
      { reason: "user_cancelled" },
    );
    await refreshRuntime();
  }, [refreshRuntime, runtime?.active_execution_id, workflowId]);

  return {
    state: {
      runtime,
      connectionState,
      runtimeError,
      runPending: runPending || pendingNodeIds.size > 0,
      pendingNodeIds,
      chatRevision,
      chatEvents,
      settingsRevision,
      codexEvent,
      documentEvents,
      editingPreparationByNodeId,
      autoRunNotice,
      runAdmissionNotice,
      inputManifestsByNodeId,
      modelResolutionsByNodeId,
      inputReadinessIssue,
    },
    actions: {
      refreshRuntime: async () => {
        await refreshRuntime();
      },
      refreshWorkflow,
      refreshAssets,
      runAll,
      runNode,
      runRemakeBatch,
      beginNodeRun: beginPreparation,
      cancelRun,
      clearAutoRunNotice: () => setAutoRunNotice(null),
      clearRunAdmissionNotice: () => setRunAdmissionNotice(null),
    },
  };
}
