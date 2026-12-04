import { useEffect, useMemo, useState } from "react";
import { agentCanvasApi } from "../../../api/agentCanvasApi.ts";
import type {
  AgentCanvasChatTurnV2, AgentCanvasContinuationV2, AgentCanvasWorkflowV2, CanvasNodeV2, CanvasRuntimeEventV2,
  CanvasRuntimeSnapshotV2, ChatTimelineItemV2,
  GuidanceSessionActionV2, GuidedSessionStateV2,
} from "../../../types-v2.ts";
import { nodeRunActivity } from "../model/nodeRunActivity.ts";

function nodeExportId(node: CanvasNodeV2 | undefined) {
  const record = node?.structured_content?.active_export ?? node?.structured_content?.last_successful_export;
  return record && typeof record === "object" && "export_id" in record && typeof record.export_id === "string"
    ? record.export_id : null;
}

function latestExportEvent(events: readonly CanvasRuntimeEventV2[], workflowId: string, nodeId: string | null, exportId: string | null, updatedAt?: string) {
  return events.findLast(item => item.workflow_id === workflowId && item.node_id !== null && item.node_id === nodeId
    && ((item.event_type === "guided_completion_failed" && (!exportId || (item.execution_id ?? item.payload?.export_id) === exportId))
      || (item.event_type.startsWith("editing_export_") && item.event_type !== "editing_export_imported_to_canvas"))
    && (!updatedAt || Date.parse(item.created_at) >= Date.parse(updatedAt)));
}

/** Export admission updates the Editing node before the session receives its delivery receipt. */
function guidedExportState(
  session: GuidedSessionStateV2 | null,
  workflow: AgentCanvasWorkflowV2 | null,
  events: readonly CanvasRuntimeEventV2[],
  recovered: CanvasRuntimeEventV2 | null,
) {
  const completion = session?.completion;
  if (!workflow || !session || workflow.workflow_id !== session.workflow_id || !completion
    || session.status !== "active" || session.journey.stage !== "editing") return null;
  const node = workflow.nodes.find(item => item.node_type === "editing" && item.node_id === completion.editing_node_id);
  const exportId = nodeExportId(node);
  let event = latestExportEvent(events, session.workflow_id, completion.editing_node_id, exportId, node?.updated_at);
  if (recovered && recovered.seq > (event?.seq ?? -1)
    && latestExportEvent([recovered], session.workflow_id, completion.editing_node_id, exportId, node?.updated_at)) event = recovered;
  if (event?.event_type === "guided_completion_failed") return "delivery_failed";
  if (event?.event_type === "editing_export_failed") return "failed";
  if (event?.event_type === "editing_export_cancelled") return "cancelled";
  if (event?.event_type === "editing_export_completed") return "published";
  if (event || node?.status === "working") return "exporting";
  if (completion.export_status === "completed") return "published";
  if (completion.export_status && completion.export_status !== "not_started") return completion.export_status;
  if (node?.error?.code === "editing_export_cancelled") return "cancelled";
  if (node?.status === "failed") return "failed";
  if (node?.status === "ready" && node.output_asset_id && node.structured_content.dirty === false) return "published";
  if (completion.editing_preparation !== "prepared") return null;
  if (!node && completion.editing_node_id) return "loading_node";
  if (node?.metadata.automatic_default_export !== true) return "prepared";
  const sources = new Set(workflow.bindings.flatMap(binding =>
    binding.enabled && binding.target_node_id === node.node_id && binding.source.kind === "node_output"
      ? [binding.source.source_node_id] : []));
  const inputs = workflow.nodes.filter(input => sources.has(input.node_id));
  if (inputs.some(input => input.status === "failed")) return "inputs_failed";
  if (inputs.some(input => input.status !== "ready" || !input.output_asset_id)) return "inputs_pending";
  return "waiting";
}

export function useGuidedExportState(
  session: GuidedSessionStateV2 | null,
  workflow: AgentCanvasWorkflowV2 | null,
  events: readonly CanvasRuntimeEventV2[],
  runtime: CanvasRuntimeSnapshotV2 | null,
) {
  const [recovered, setRecovered] = useState<CanvasRuntimeEventV2 | null>(null);
  const state = useMemo(() => guidedExportState(session, workflow, events, recovered), [session, workflow, events, recovered]);
  const workflowId = workflow?.workflow_id;
  const nodeId = session?.completion?.editing_node_id;
  const publishedNode = state === "published" ? workflow?.nodes.find(node => node.node_id === nodeId) : undefined;
  const publishedAt = publishedNode?.updated_at;
  const exportId = nodeExportId(publishedNode);
  const cursor = runtime && runtime.workflow_id === workflowId ? runtime.events_cursor : 0;

  useEffect(() => {
    if (!publishedAt || !workflowId || !nodeId || !cursor) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let historyRead = false;
    let after = cursor;
    const readPage = async (start: number, limit: number) => {
      const page = await agentCanvasApi.agentCanvasEvents(workflowId, start, limit, controller.signal);
      const event = latestExportEvent(page.events, workflowId, nodeId, exportId, publishedAt);
      if (!controller.signal.aborted && event && (event.event_type === "guided_completion_failed"
        || event.event_type === "editing_export_failed" || event.event_type === "editing_export_cancelled")) setRecovered(event);
      return { page, event };
    };
    // A receipt failure is durable in the event log only. On reload the live
    // stream starts after the snapshot, so read back to this export's publication.
    const readHistory = async () => {
      let end = cursor;
      while (end > 0) {
        const start = Math.max(0, end - 100);
        const { page, event } = await readPage(start, end - start);
        if (controller.signal.aborted || event) return;
        if (!page.events.length || Date.parse(page.events[0]!.created_at) < Date.parse(publishedAt)) return;
        end = start;
      }
    };
    const refresh = async () => {
      let delay = 5_000;
      try {
        if (!historyRead) {
          await readHistory();
          historyRead = true;
        } else {
          // A receipt failure can arrive without changing the runtime snapshot.
          const { page } = await readPage(after, 100);
          if (page.next_cursor > after && page.events.length === 100) delay = 0;
          after = Math.max(after, page.next_cursor);
        }
      } catch { /* Retry from the same cursor while delivery remains pending. */ }
      if (!controller.signal.aborted) timer = window.setTimeout(refresh, delay);
    };
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [cursor, exportId, nodeId, publishedAt, workflowId]);
  return state;
}

/** A Turn, its continuation, and the stage it advances can finish at different times. */
export function productionWork({ session, continuations, actions, nodes, runtime, items, turns, exportState }: {
  session: GuidedSessionStateV2 | null;
  exportState: ReturnType<typeof guidedExportState>;
  continuations: readonly AgentCanvasContinuationV2[];
  actions: readonly GuidanceSessionActionV2[];
  nodes: readonly CanvasNodeV2[];
  runtime: CanvasRuntimeSnapshotV2 | null;
  items: readonly ChatTimelineItemV2[];
  turns: Readonly<Record<string, AgentCanvasChatTurnV2>>;
}) {
  if (exportState === "exporting" || exportState === "queued") return { working: true, continuation: null };
  const awaiting = session?.awaiting;
  const journey = session?.journey;
  let waitingOnNodes = false;
  if (awaiting?.resume_policy === "node_terminal") {
    const nodesRunning = awaiting.node_ids.some(id => {
      const live = runtime?.workflow_id === awaiting.workflow_id ? runtime.node_runtime[id] : null;
      if (live?.phase) return live.phase !== "waiting_for_input" && live.phase !== "blocked_by_upstream";
      const node = nodes.find(node => node.node_id === id);
      return node && nodeRunActivity(node);
    });
    // A previous version of a node may already be Ready when a new run is requested.
    const resultsDelivered = awaiting.node_ids.length > 0 && awaiting.node_ids.every(id => {
      const attempt = nodes.find(node => node.node_id === id)?.latest_attempt;
      return attempt?.status === "succeeded" && Date.parse(attempt.updated_at) >= Date.parse(awaiting.created_at);
    });
    waitingOnNodes = !awaiting.requires_user_action || nodesRunning || resultsDelivered;
  }
  const userHandoff = session?.interaction?.status === "open"
    || (awaiting && !waitingOnNodes);
  const stopped = session && (session.status !== "active" || journey?.stage === "completed"
    || exportState === "delivery_failed" || exportState === "failed" || exportState === "cancelled"
    || journey?.stage_status === "completed" || journey?.stage_status === "failed"
    || session.current_checkpoint?.status === "failed");
  const continuation = continuations.findLast(task =>
    ["queued", "leased", "retry_wait"].includes(task.delivery_status)
    && ((!stopped && !userHandoff) || task.action_owner === "targeted_authoring" || task.action_owner === "quick_media"));
  if (continuation) return { working: true, continuation };
  if (actions.some(action => action.state === "applying")) return { working: true, continuation: null };
  if (!stopped && awaiting?.resume_policy === "submit_interaction" && awaiting.interaction_id
    && !session?.interaction) return { working: true, continuation: null };
  if (stopped || userHandoff) return { working: false, continuation: null };
  const stageWorking = waitingOnNodes || exportState === "waiting" || exportState === "published"
    || (journey?.stage_status !== "blocked_external" && journey?.stage_status !== "waiting_user"
      && journey?.active_action?.status !== "waiting_user" && session?.current_checkpoint?.status !== "waiting_user"
      && (journey?.stage_status === "working" || journey?.active_action?.status === "reserved"
        || journey?.active_action?.status === "working" || session?.current_checkpoint?.status === "pending"));
  const workingItem = items.some(item => {
    const task = item.item_type === "expert_activity" ? item
      : item.item_type === "proposal" && item.proposal.availability !== "superseded" ? item.proposal.materialization : null;
    if (!task || (task.status !== "working" && task.status !== "queued")) return false;
    const turn = turns[task.turn_id];
    return !turn || turn.status === "queued" || turn.status === "running";
  });
  return { working: Boolean(stageWorking || workingItem), continuation: null };
}
