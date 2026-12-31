import type { CanvasNodeV2, NodePromptPreparationV1 } from "../../../types-v2.ts";
import { isSourceOnlyNode } from "./nodeExecutionMode.ts";

export function promptInterruptionReason(code?: string | null) {
  if (code === "codex_executor_active") return "Prompt preparation paused when execution switched to Codex.";
  if (code === "provider_billing_confirmation_required") return "Prompt preparation paused because provider charges need confirmation.";
  return null;
}

export function promptPreparationForNode(node: CanvasNodeV2): NodePromptPreparationV1 | null {
  return node.prompt_preparation;
}

export function isNodePromptReady(node: CanvasNodeV2): boolean {
  if (isSourceOnlyNode(node)) return false;
  const preparation = promptPreparationForNode(node);
  return preparation?.status === "ready"
    && Boolean(node.generation_prompt?.trim())
    && Boolean(preparation.prompt_digest?.trim());
}

export function isRunnableDraft(node: CanvasNodeV2, codex: boolean): boolean {
  return node.status === "draft"
    && ["text", "script", "image", "video", "audio"].includes(node.node_type)
    && (codex
      ? !isSourceOnlyNode(node) && Boolean(node.generation_prompt?.trim() || node.summary_prompt?.trim())
      : isNodePromptReady(node));
}

export function hasPromptReadyDraft(nodes: CanvasNodeV2[], usesCodex?: (nodeId: string) => boolean): boolean {
  return nodes.some(node => isRunnableDraft(node, Boolean(usesCodex?.(node.node_id))));
}
