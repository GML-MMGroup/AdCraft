import { useRef } from "react";
import { ReactFlow, ReactFlowProvider, useReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { AgentCanvasFlowNode } from "../../src/features/agent-canvas/canvas/AgentCanvasNode.tsx";
import { useAgentCanvasNodeFocus } from "../../src/features/agent-canvas/canvas/useAgentCanvasNodeFocus.ts";
import { createRoot } from "react-dom/client";

import type { CanvasNodeV2 } from "../../src/types-v2.ts";
import { buildConversationCanvasLinkIndex } from "../../src/features/agent-canvas/chat/conversationCanvasLinks.ts";
import { ConversationNodeLinks } from "../../src/features/agent-canvas/chat/ConversationNodeLinks.tsx";
import { CurrentProductionStep } from "../../src/features/agent-canvas/chat/CurrentProductionStep.tsx";
import { StageThread } from "../../src/features/agent-canvas/chat/StageThread.tsx";
import type { StageThreadUnit } from "../../src/features/agent-canvas/chat/stageThreadProjection.ts";
import "../../src/features/agent-canvas/chat/agent-canvas-chat.css";
import "../../src/features/agent-canvas/canvas/AgentCanvasNode.css";

const nodes = [
  { node_id: "storyboard-1", title: "Storyboard 01", node_type: "image" },
  { node_id: "storyboard-2", title: "Storyboard 02", node_type: "image" },
  { node_id: "video-2", title: "Video 02", node_type: "video" },
  { node_id: "video-1", title: "Video 01", node_type: "video" },
] as CanvasNodeV2[];

const thread: StageThreadUnit = {
  unit_type: "stage_thread",
  key: "stage:storyboard_design",
  capability_id: "storyboard_design",
  capability_display_name: "Storyboard Artist",
  sequence: 1,
  status: "completed",
  planning: [],
  activities: [],
  proposals: [],
  receipts: [{
    sequence: 1,
    action_receipt: {
      created_node_ids: ["storyboard-1", "storyboard-2", "removed-node"],
      updated_node_ids: [],
      deleted_node_ids: [],
    },
  } as StageThreadUnit["receipts"][number]],
  selected_option: null,
  completed_activity_count: 1,
};

const index = buildConversationCanvasLinkIndex([thread], null);
const location = index.locations.get(thread.key)!;

function MockAcceptance() {
  const flow = useReactFlow<AgentCanvasFlowNode>();
  const flowRef = useRef(flow);
  const { highlightedNodeIds, revealNodes } = useAgentCanvasNodeFocus({ flowRef, scopeKey: thread.key });
  const flowNodes = nodes.map((node, i) => ({
    id: node.node_id,
    position: { x: i * 420, y: 100 },
    data: { label: node.title },
    className: highlightedNodeIds.includes(node.node_id) ? "is-conversation-highlighted" : "",
  }));

  return (
    <main className="coordination-mock">
      <section className="coordination-mock__canvas" aria-label="Canvas">
        <ReactFlow nodes={flowNodes} nodesDraggable={false} nodesConnectable={false} />
      </section>
      <aside className="agent-chat coordination-mock__chat" aria-label="AdCraft Video Agent">
        <CurrentProductionStep
          focus={{
            kind: "running",
            title: "2 video nodes are generating",
            detail: "Generation is in progress",
            actionLabel: "View on canvas",
            nodeIds: ["video-1", "video-2"],
          }}
          onViewNodes={revealNodes}
        />
        <div className="agent-chat__timeline">
          <div className="agent-chat__timeline-content">
            <StageThread
              unit={thread}
              motionState="idle"
              result={<ConversationNodeLinks location={location} nodes={nodes} variant="result" onViewNodes={revealNodes} />}
            >
              <div>Created from the selected storyboard direction.</div>
            </StageThread>
          </div>
        </div>
      </aside>
    </main>
  );
}

const style = document.createElement("style");
style.textContent = `
  html, body, #root { width: 100%; height: 100%; margin: 0; background: #0a0a0a; color: #f5f5f5; }
  .coordination-mock { position: relative; height: 100%; overflow: hidden; font-family: Inter, sans-serif; }
  .coordination-mock__canvas { height: 100%; width: calc(100% - 390px); }
  .coordination-mock__chat { width: 390px; }
`;
document.head.append(style);

createRoot(document.getElementById("root")!).render(
  <ReactFlowProvider><MockAcceptance /></ReactFlowProvider>,
);
