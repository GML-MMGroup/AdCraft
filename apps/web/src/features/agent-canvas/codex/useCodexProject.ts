import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { WorkflowExecutorContext } from "../../../app/WorkflowExecutorContext.ts";
import type { CodexCanvas } from "./context.ts";
import type { AgentCanvasWorkflowV2, AgentExecutionSettingsV2, CanvasRuntimeEventV2 } from "../../../types-v2.ts";
import { getCodexProject } from "./api.ts";
import type { CodexProjectStateV1, NodeExecutorV1 } from "./wire.ts";

function needsUpdates(state: CodexProjectStateV1) {
  return state.nodes.some(({ executor, executor_source, task, queued }) =>
    (executor_source === "node" && executor === "codex") || queued ||
    (task && ["waiting", "claimed", "publishing"].includes(task.status)));
}

export function useCodexProject(
  workflow: AgentCanvasWorkflowV2 | null,
  settings: AgentExecutionSettingsV2 | null,
  event: CanvasRuntimeEventV2 | null,
  settingsRevision = 0,
) {
  const workflowId = workflow?.workflow_id ?? "";
  const executor = settings?.generation_executor;
  const isCodex = executor === "codex";
  const setHeader = useContext(WorkflowExecutorContext);
  useLayoutEffect(() => {
    setHeader(isCodex);
    return () => setHeader(false);
  }, [isCodex, setHeader]);

  const [snapshot, setSnapshot] = useState<{
    workflowId: string;
    settingsRevision: number;
    update: CanvasRuntimeEventV2 | null;
    state: CodexProjectStateV1 | null;
    failed: boolean;
  } | null>(null);
  const current = snapshot?.workflowId === workflowId ? snapshot : null;
  const state = current?.state ?? null;
  // A node switched on this page uses Codex even before the project has been read.
  const [picked, setPicked] = useState<{ workflowId: string; nodeId: string } | null>(null);
  const unread = executor === "provider" && !state && (!current || current.failed);
  const mixed = useMemo(() => new Set([
    ...(unread ? settings?.codex_node_ids ?? [] : []),
    ...(picked?.workflowId === workflowId ? [picked.nodeId] : []),
  ]), [unread, settings, picked, workflowId]);
  // Codex can still hold work from before the project went back to the providers.
  const [opened, setOpened] = useState<{ workflowId: string; busy: boolean } | null>(null);
  if (workflow && executor && opened?.workflowId !== workflowId) {
    setOpened({ workflowId, busy: workflow.nodes.some(node =>
      ["queued", "waiting", "running"].includes(node.latest_attempt?.status ?? "")) });
  }
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const onExecutorChanged = useCallback((result: NodeExecutorV1) => {
    if (result.workflow_id !== workflowId) return;
    const { node_id, choice, executor } = result;
    setPicked(executor === "codex" ? { workflowId, nodeId: node_id } : null);
    setSnapshot(previous => {
      if (previous?.workflowId !== workflowId || !previous.state) return previous;
      const { state } = previous;
      const nodes = state.nodes.map(node => node.node_id === node_id
        ? { ...node, executor, executor_source: choice === "inherit" ? "project" as const : "node" as const }
        : node);
      const providers = state.provider_node_ids?.filter(id => id !== node_id);
      if (choice === "provider") providers?.push(node_id);
      return { ...previous, state: { ...state, nodes, provider_node_ids: providers } };
    });
    refresh();
  }, [refresh, workflowId]);
  const nodeTitles = useMemo(() => new Map(workflow?.nodes.map(node => [node.node_id, node.title])), [workflow?.nodes]);
  const nodeIds = JSON.stringify([...nodeTitles.keys()].sort());
  const executors = useMemo(() => new Map(state?.nodes.map(node => [node.node_id, node.executor])), [state]);
  const usesCodex = useCallback((nodeId: string) =>
    executors.has(nodeId) ? executors.get(nodeId) === "codex" : mixed.has(nodeId),
  [executors, mixed]);
  const update = event?.workflow_id === workflowId ? event : null;
  const changed = update && update !== current?.update;
  const executorStatus: CodexCanvas["executorStatus"] = !isCodex ? "ready"
    : current?.settingsRevision !== settingsRevision || (changed && update.event_type === "codex_state_updated") ? "checking"
    : current.failed || state?.generation_executor !== executor ||
      [...nodeTitles.keys()].some(id => !executors.has(id)) ||
      state.provider_node_ids?.some(id => executors.get(id) !== "provider")
      ? "unavailable" : "ready";

  // Ordinary edits and provider runs also send events. Those say nothing about Codex.
  const news = changed && (update.event_type === "codex_task_updated" || update.payload?.executor === "codex"
    || update.payload?.node_executor === "provider" || state);
  const firstRead = executor === "provider" && !current &&
    (settings?.provider_node_ids?.length || opened?.busy);
  const enabled = Boolean(workflowId && (
    firstRead || isCodex || (state && needsUpdates(state)) || mixed.size ||
    (state && state.generation_executor !== executor) || news
  ));

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let loading = false;
    async function read() {
      if (loading || document.hidden) return;
      loading = true;
      try {
        const next = await getCodexProject(workflowId, controller.signal);
        if (controller.signal.aborted) return;
        if (next.workflow_id !== workflowId) throw new Error("Workflow mismatch");
        const ordinary = executor === "provider" && !needsUpdates(next) &&
          next.nodes.every(node => node.executor_source === "project");
        setSnapshot({ workflowId, settingsRevision, update, state: ordinary ? null : next, failed: false });
        setPicked(null);
      } catch {
        // Keep the last picture and task status, but do not authorize another run with stale choices.
        if (!controller.signal.aborted) setSnapshot(previous => ({
          workflowId, settingsRevision, update, failed: true,
          state: previous?.workflowId === workflowId ? previous.state : null,
        }));
      } finally {
        loading = false;
      }
    }
    void read();
    const timer = window.setInterval(read, 20_000);
    document.addEventListener("visibilitychange", read);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [enabled, revision, update, workflowId, executor, settingsRevision, nodeIds]);

  return useMemo(() => ({
    isCodex, executorStatus, state, nodeTitles, usesCodex, refresh, onExecutorChanged,
  }), [isCodex, executorStatus, state, nodeTitles, usesCodex, refresh, onExecutorChanged]);
}
