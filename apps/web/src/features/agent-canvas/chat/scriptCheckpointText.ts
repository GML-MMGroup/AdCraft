import { agentCanvasApi } from "../../../api/agentCanvasApi.ts";

function stageText(outline: string, stage: string): string {
  // The checkpoint publisher appends these two prefixes to the original narrative.
  const stylePrefix = "\nStyle lock: ";
  const planPrefix = "\nStoryboard plan: ";
  const style = outline.indexOf(stylePrefix);
  const plan = outline.indexOf(planPrefix, style < 0 ? 0 : style + stylePrefix.length);
  const beforePlan = plan < 0 ? outline : outline.slice(0, plan);
  switch (stage) {
    case "narrative_direction": return (style < 0 ? beforePlan : beforePlan.slice(0, style)).trim();
    case "style_lock": return style < 0 ? "" : beforePlan.slice(style + stylePrefix.length).trim();
    case "storyboard_plan": return plan < 0 ? "" : outline.slice(plan + planPrefix.length).trim();
    default: return "";
  }
}

export function createScriptCheckpointReader(workflowId: string) {
  const outlines = new Map<string, string>();
  const pending = new Map<string, Promise<string>>();

  return async (documentId: string, stage: string) => {
    const cached = stageText(outlines.get(documentId) ?? "", stage);
    if (cached) return cached;
    // A document read at an earlier stage may not contain this stage yet.
    let request = pending.get(documentId);
    if (!request) {
      request = agentCanvasApi.agentCanvasDocument(workflowId, documentId).then(document => {
        const outline = document.kind === "storyboard_production_plan" ? document.content.narrative_outline : "";
        outlines.set(documentId, outline);
        return outline;
      }).finally(() => pending.delete(documentId));
      pending.set(documentId, request);
    }
    return stageText(await request, stage);
  };
}
