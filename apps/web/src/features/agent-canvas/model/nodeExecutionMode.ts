import type { CanvasNodeV2 } from "../../../types-v2.ts";

export function isSourceOnlyNode(node: Pick<CanvasNodeV2, "execution_mode">): boolean {
  return node.execution_mode === "source_only";
}

/** Guided image choices already have a persisted position and do not create a draft placement receipt. */
export function isGuidedSourceImage(node: Pick<CanvasNodeV2, "execution_mode" | "creative_role" | "metadata">): boolean {
  return isSourceOnlyNode(node)
    && (node.creative_role === "character" || node.creative_role === "scene" || node.creative_role === "product")
    && node.metadata.source_role === node.creative_role
    && (node.metadata.source_type === "upload" || node.metadata.source_type === "derived");
}

export function assertGenerativeNode(node: Pick<CanvasNodeV2, "execution_mode">): void {
  if (isSourceOnlyNode(node)) {
    throw new Error("Source-only nodes cannot create Provider tasks or variations.");
  }
}
