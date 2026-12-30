import { useCallback, useEffect, useMemo, useState } from "react";
import type { AgentCanvasWorkflowV2, CanvasRuntimeEventV2, GenerationExecutorV1 } from "../../../types-v2.ts";
import { getCodexBrief, getCodexProject } from "./api.ts";
import type { CodexProjectStateV1, NodeExecutorV1 } from "./wire.ts";

function needsUpdates(state: CodexProjectStateV1) {
  return state.nodes.some(({ executor, executor_source, task, queued }) =>
    (executor_source === "node" && executor === "codex") || queued ||
    (task && ["waiting", "claimed", "publishing"].includes(task.status)));
}

export function useCodexProject(
  workflow: AgentCanvasWorkflowV2 | null,
  executor: GenerationExecutorV1 | undefined,
  event: CanvasRuntimeEventV2 | null,
) {
  const workflowId = workflow?.workflow_id ?? "";
  const isCodex = executor === "codex";
  const [snapshot, setSnapshot] = useState<CodexProjectStateV1 | null>(null);
  const current = snapshot?.workflow_id === workflowId ? snapshot : null;
  const [discovered, setDiscovered] = useState<{ workflowId: string; ids: Set<string> } | null>(null);
  const mixed = discovered?.workflowId === workflowId ? discovered.ids : null;
  const [choice, setChoice] = useState<NodeExecutorV1 | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const onExecutorChanged = useCallback((result: NodeExecutorV1) => {
    if (result.workflow_id !== workflowId) return;
    setChoice(result);
    refresh();
  }, [refresh, workflowId]);
  const nodeTitles = useMemo(() => new Map(workflow?.nodes.map(node => [node.node_id, node.title])), [workflow?.nodes]);
  const local = choice?.workflow_id === workflowId ? choice : null;
  const state = useMemo(() => {
    if (!current || !local) return current;
    const original = current.nodes.find(item => item.node_id === local.node_id);
    const entry = {
      task: null, queued: null, ...original, node_id: local.node_id, executor: local.executor,
      executor_source: local.choice === "inherit" ? "project" as const : "node" as const,
    };
    return { ...current, nodes: [...current.nodes.filter(item => item !== original), entry] };
  }, [current, local]);
  const overrides = useMemo(() => new Map(state?.nodes
    .filter(node => node.executor_source === "node")
    .map(node => [node.node_id, node.executor])), [state]);
  const usesCodex = useCallback((nodeId: string) => {
    if (local?.node_id === nodeId) return local.executor === "codex";
    if (!current && mixed?.has(nodeId)) return true;
    return (overrides.get(nodeId) ?? executor) === "codex";
  }, [executor, local, overrides, current, mixed]);

  const update = event?.workflow_id === workflowId ? event : null;
  // Only the brief lists effective node choices on cold start. Read it once
  // for nonempty provider projects, then rely on the live event stream.
  const discover = executor === "provider" && nodeTitles.size > 0 && !state && !local && !update;
  useEffect(() => {
    if (!discover) return;
    const controller = new AbortController();
    async function readChoices() {
      const brief = await getCodexBrief(workflowId, controller.signal);
      if (controller.signal.aborted || brief.workflow_id !== workflowId) return;
      const ids = new Set(brief.nodes.filter(node => node.executor === "codex").map(node => node.node_id));
      if (ids.size) setDiscovered({ workflowId, ids });
    }
    void readChoices().catch(() => { /* Older installations have no project brief. */ });
    return () => controller.abort();
  }, [discover, workflowId]);

  const [seen, setSeen] = useState<CanvasRuntimeEventV2 | null>(null);
  const changed = update && update !== seen;
  const enabled = Boolean(workflowId && (
    isCodex || (state && needsUpdates(state)) || local || mixed ||
    (changed && (update.event_type === "codex_task_updated" || update.payload?.executor === "codex" || state))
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
        if (controller.signal.aborted || next.workflow_id !== workflowId) return;
        setSnapshot(next);
        setChoice(null);
        setSeen(update);
        setDiscovered(null);
      } catch {
        // Keep the last good snapshot. A missing endpoint must not break editing.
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
  }, [enabled, revision, update, workflowId, executor]);

  return useMemo(() => ({
    isCodex, state, nodeTitles, usesCodex, refresh, onExecutorChanged,
  }), [isCodex, state, nodeTitles, usesCodex, refresh, onExecutorChanged]);
}
