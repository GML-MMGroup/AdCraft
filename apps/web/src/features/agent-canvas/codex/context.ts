import { createContext, useContext } from "react";
import type { CanvasNodeV2 } from "../../../types-v2.ts";
import { structuredText } from "../model/nodeDefaults.ts";
import type { CodexProjectStateV1, CodexTaskStatusV1, NodeExecutorV1 } from "./wire.ts";

export interface CodexCanvas {
  workflowId: string;
  projectId: string;
  projectName: string;
  isCodex: boolean;
  executorStatus: "checking" | "unavailable" | "ready";
  settingsPending: boolean;
  state: CodexProjectStateV1 | null;
  nodeTitles: ReadonlyMap<string, string>;
  usesCodex: (nodeId: string) => boolean;
  onExecutorChanged: (result: NodeExecutorV1) => void;
  openClipPicker: (node: CanvasNodeV2) => void;
  refresh: () => void;
  reloadWorkflow: () => void;
}

export const emptyCodexCanvas: CodexCanvas = {
  workflowId: "", projectId: "", projectName: "", isCodex: false, settingsPending: false,
  state: null, executorStatus: "ready", nodeTitles: new Map(), usesCodex: () => false,
  onExecutorChanged: () => {}, openClipPicker: () => {}, refresh: () => {}, reloadWorkflow: () => {},
};

export const CodexCanvasContext = createContext<CodexCanvas>(emptyCodexCanvas);
export const useCodexCanvas = () => useContext(CodexCanvasContext);

export function useCodexNode(node: CanvasNodeV2) {
  const canvas = useCodexCanvas();
  const entry = canvas.state?.nodes.find(item => item.node_id === node.node_id);
  const usesCodex = entry ? entry.executor === "codex" : canvas.usesCodex(node.node_id);
  const queued = entry?.queued;
  const latest = entry?.task ?? null;
  const attempt = node.latest_attempt;
  const textNode = node.node_type === "text" || node.node_type === "script";
  const displayedText = textNode ? structuredText(node) : undefined;
  const hasOutput = textNode ? Boolean(displayedText?.trim()) : Boolean(node.output_asset_id || node.output_asset_version_id);
  const active = Boolean(queued || (latest && ["waiting", "claimed", "publishing"].includes(latest.status)));
  // A manual edit or a dependency skip can be newer than the last Codex task.
  const rewritten = textNode && hasOutput && node.status === "ready" && !active && (latest || attempt)
    && [latest, attempt].every(item => !item || Date.parse(node.updated_at) > Date.parse(item.updated_at));
  const skipped = !queued && !rewritten && attempt?.status === "skipped_dependency"
    && (!latest || Date.parse(attempt.updated_at) > Date.parse(latest.updated_at));
  const task = queued || skipped || rewritten ? null : latest;
  const status: CodexTaskStatusV1 | null = queued ? "waiting"
    : task ? task.status
    : !usesCodex ? null
    : rewritten ? "succeeded"
    : skipped || attempt?.status === "blocked" ? "blocked"
    : attempt?.status === "cancelled" ? "cancelled"
    : attempt?.status === "failed" || node.status === "failed" ? "failed"
    : hasOutput ? "succeeded" : null;
  return { entry, task, status, skipped, usesCodex, active, hasOutput, textNode, displayedText };
}
