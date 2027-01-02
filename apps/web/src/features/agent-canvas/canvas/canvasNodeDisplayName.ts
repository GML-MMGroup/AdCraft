import { translateUi, uiMessages, type MessageValues, type UiMessageKey } from "../../../i18n/uiMessages.ts";
import type { CanvasNodeV2 } from "../../../types-v2.ts";
import { AGENT_CANVAS_NODE_LABELS } from "../model/nodeDefaults.ts";
import { canvasNodeIdentity } from "./canvasNodeIdentity.ts";
import { projectCharacterNodePresentation } from "./characterNodePresentation.ts";
import { creativeRoleDisplayName } from "./creativeRoleDisplayName.ts";

type Translate = (key: UiMessageKey, values?: MessageValues) => string;
const english: Translate = (key, values) => translateUi("en-US", key, values);

export function canvasNodeTitle(node: CanvasNodeV2, t: Translate) {
  const label = AGENT_CANVAS_NODE_LABELS[node.node_type];
  return node.title === label ? t(label) : node.title;
}

/** Labels use persisted creative identity, never canvas position, array order, or run state. */
export function canvasNodeDisplayName(node: CanvasNodeV2, t: Translate = english): string {
  if (node.creative_role === "general_image") {
    const role = node.structured_content?.remake_reference_role;
    if (role === "character") return t("Character image");
    if (role === "product") return t("Product image");
    if (role === "scene") return t("Scene reference");
  }
  // The remake dialog persists the title in the locale used to create the node.
  if (node.creative_role === "general_video"
    && (node.title === "Remake a video" || node.title === uiMessages["Remake a video"])) {
    return t("Remake a video");
  }
  if (node.creative_role === "general_video") {
    const { remake_index: index, remake_count: count, remake_source: source } = node.structured_content ?? {};
    if (typeof index === "number" && typeof count === "number" && Number.isSafeInteger(index)
      && Number.isSafeInteger(count) && index >= 0 && index < count) {
      return t(source ? "Reference {index}/{count}" : "Remake {index}/{count}", { index: index + 1, count });
    }
    if (node.title === "Final video" && node.metadata?.source_export_id) return t("Final video");
  }
  if (node.creative_role === "editing" && (node.title === "Assemble remake" || node.title === uiMessages["Assemble remake"])) {
    return t("Assemble remake");
  }
  const number = canvasNodeIdentity(node)?.number ?? null;
  const character = projectCharacterNodePresentation(node);
  if (character) {
    const numberedLabel = character.phase === "main" ? "Character {number} · Main"
      : character.phase === "turnaround" ? "Character {number} · Turnaround" : "Character {number}";
    const label = number === null ? t(character.phaseLabel) : t(numberedLabel, { number });
    const subject = node.structured_content.subject_identity;
    return node.execution_mode === "source_only" && typeof subject === "string" && subject.trim()
      ? `${subject.trim()} · ${label}` : label;
  }

  if (node.creative_role === "storyboard_sequence" || node.creative_role === "storyboard_video") {
    if (number !== null) {
      return t(node.creative_role === "storyboard_sequence" ? "Storyboard {number}" : "Storyboard Video {number}", { number });
    }
    return t(node.creative_role === "storyboard_sequence" ? "Storyboard Sequence" : "Storyboard Video");
  }

  return t(creativeRoleDisplayName(node.creative_role));
}
