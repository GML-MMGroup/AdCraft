import { createContext, useContext } from "react";
import type { CanvasNodeV2 } from "../../../types-v2.ts";
import type { CodexProjectStateV1, NodeExecutorV1 } from "./wire.ts";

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

export function useCodexNode(nodeId: string) {
  const canvas = useCodexCanvas();
  const entry = canvas.state?.nodes.find(node => node.node_id === nodeId);
  const task = entry?.task;
  const active = Boolean(entry?.queued || (task && ["waiting", "claimed", "publishing"].includes(task.status)));
  const usesCodex = entry ? entry.executor === "codex" : canvas.usesCodex(nodeId);
  return { entry, usesCodex, active };
}
