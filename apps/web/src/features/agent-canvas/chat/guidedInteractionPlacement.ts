import type { GuidedInteractionV1 } from "../../../types-v2.ts";
import type { BrandDecisionPanelV1 } from "../brand/brandDecisions.ts";

export function guidedInteractionContentVersion(
  interaction: GuidedInteractionV1 | null,
): string {
  return interaction
    ? `${interaction.interaction_id}:${interaction.revision}:${interaction.status}`
    : "";
}

export function shouldRenderStandaloneInteraction(
  interaction: GuidedInteractionV1 | null,
  decisions?: BrandDecisionPanelV1 | null,
): boolean {
  if (!interaction || (interaction.status !== "open" && interaction.status !== "submitted")) return false;
  const { content } = interaction;
  // The Skills picker can confirm a new Brand stage before the chat session refreshes.
  if (decisions?.workflow_id === interaction.workflow_id && decisions.mode === "brand"
    && content.content_kind === "concept_choice"
    && (content.capability_id === "brand_skill-stack" || content.capability_id === "brand_skill-stack-early")
    && decisions.journey.stage_revision > content.stage_revision
    && content.capability_id !== `brand_${decisions.journey.stage}`) return false;
  return true;
}
