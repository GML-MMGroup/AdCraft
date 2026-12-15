import { createOperationKey } from "../../../api/operationKey";
import type { AgentAssetBrowserItem } from "../assets/assetSelection";
import { remakeSlots, type RemakeSlot } from "./remakePrompt";

type RemakeDraft = {
  selected: Partial<Record<RemakeSlot, AgentAssetBrowserItem>>;
  direction: string;
  mode: "direct" | "script";
  segment: "ending" | "opening";
  operationId: string;
};

export function readRemakeDraft(workflowId: string): RemakeDraft {
  const draft: RemakeDraft = { selected: {}, direction: "", mode: "direct", segment: "ending", operationId: createOperationKey("remake") };
  try {
    const raw = sessionStorage.getItem(`adcraft:video-remake:${workflowId}`);
    if (!raw) return draft;
    const saved = JSON.parse(raw);
    if (saved?.mode === "script") draft.mode = "script";
    if (saved?.segment === "opening") draft.segment = "opening";
    if (typeof saved?.operationId === "string") draft.operationId = saved.operationId;
    if (typeof saved?.direction === "string") draft.direction = saved.direction;
    for (const slot of remakeSlots) {
      const item = saved?.selected?.[slot];
      if (item?.status === "ready" && typeof item.assetId === "string"
        && item.identity?.assetId === item.assetId && typeof item.displayName === "string"
        && item.mediaType === (slot === "video" ? "video" : "image")
        && (item.source === "project" ? item.projectAsset?.asset_id === item.assetId
          : item.mediaType === "image" && typeof item.identity.versionId === "string")) {
        draft.selected[slot] = item;
      }
    }
  } catch {
    // A missing or unreadable browser draft should leave the panel usable.
  }
  return draft;
}

export function writeRemakeDraft(workflowId: string, draft: RemakeDraft | null) {
  const key = `adcraft:video-remake:${workflowId}`;
  try {
    if (draft && (draft.mode === "script" || draft.direction || remakeSlots.some(slot => draft.selected[slot]))) {
      sessionStorage.setItem(key, JSON.stringify(draft));
    } else {
      sessionStorage.removeItem(key);
    }
  } catch {
    // The in-memory draft remains available when browser storage is restricted.
  }
}
