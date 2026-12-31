import type { CanvasNodeV2, CanvasRunRequestV2, GenerationExecutorV1 } from "../../../types-v2.ts";
import { assertGenerativeNode } from "../model/nodeExecutionMode.ts";

export type NodeRunOptions = {
  retryFailed?: boolean;
  requireExecutor?: GenerationExecutorV1;
  confirmProviderBilling?: true;
};

export function nodeRunRequest(node: CanvasNodeV2, options: NodeRunOptions = {}): CanvasRunRequestV2 {
  assertGenerativeNode(node);
  const { retryFailed, requireExecutor = "provider", confirmProviderBilling } = options;
  const retry = retryFailed || node.status === "failed";
  return {
    require_executor: requireExecutor,
    ...(requireExecutor === "provider" && confirmProviderBilling && { confirm_provider_billing: confirmProviderBilling }),
    scope: "selected_nodes",
    node_ids: [node.node_id],
    expected_node_revisions: { [node.node_id]: node.revision },
    retry_failed: retry,
    source_action: retry ? "retry_failed" : "node_run",
  };
}
