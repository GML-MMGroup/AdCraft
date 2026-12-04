import type {
  GuidedInteractionSubmitRequestV1,
  GuidedInteractionV1,
} from "../../../types-v2.ts";
import { BrandCreativeRoute } from "./BrandCreativeRoute.tsx";
import { ConceptChoiceDecisionDock } from "./ConceptChoiceDecisionDock.tsx";
import { BrandFormInteraction } from "./BrandFormInteraction.tsx";
import type { BrandFormAnswers } from "./BrandFormInteraction.tsx";
import type { DecisionDockIssue } from "./decisionDockIssue.ts";
import { MediaReviewDecisionDock } from "./MediaReviewDecisionDock.tsx";
import { ProductSourceDecisionDock } from "./ProductSourceDecisionDock.tsx";
import { QuestionnaireDecisionDock } from "./QuestionnaireDecisionDock.tsx";
import { ReferenceSourceDecisionDock } from "./ReferenceSourceDecisionDock.tsx";
import type { ProductMainHandoff } from "./productSourceHandoff.ts";

export interface GuidedInteractionCardProps {
  interaction: GuidedInteractionV1;
  pending: boolean;
  disabled?: boolean;
  issue?: DecisionDockIssue | null;
  selectedConceptOptionId?: string | null;
  referenceOccurrenceLabel?: string | null;
  onSelectConceptOption?: (optionId: string) => void;
  onConfirmConceptOption?: () => void;
  onSelectConceptCustom?: () => void;
  onSubmitCustom?: (text: string) => Promise<boolean>;
  brandFormAnswers?: BrandFormAnswers;
  onBrandFormAnswersChange?: (answers: BrandFormAnswers) => void;
  onSubmit: (request: GuidedInteractionSubmitRequestV1) => Promise<boolean>;
  pendingProductMainHandoff?: ProductMainHandoff | null;
  onClearProductMainHandoff?: () => void;
  onProjectsRefresh?: () => Promise<boolean> | void;
  questionTitle?: string;
  conceptRoleName?: string | null;
  treatmentSubstep?: string | null;
}

export function GuidedInteractionCard({
  interaction,
  pending,
  disabled = false,
  issue = null,
  selectedConceptOptionId = null,
  referenceOccurrenceLabel = null,
  onSelectConceptOption,
  onConfirmConceptOption,
  onSelectConceptCustom,
  onSubmitCustom,
  brandFormAnswers,
  onBrandFormAnswersChange,
  onSubmit,
  pendingProductMainHandoff = null,
  onClearProductMainHandoff,
  onProjectsRefresh,
  questionTitle,
  conceptRoleName = null,
  treatmentSubstep = null,
}: GuidedInteractionCardProps) {
  if (interaction.status !== "open" && interaction.status !== "submitted") return null;

  if (interaction.content.content_kind === "questionnaire") {
    return (
      <QuestionnaireDecisionDock
        key={interaction.interaction_id}
        interaction={interaction}
        pending={pending}
        issue={issue}
        onSubmit={onSubmit}
      />
    );
  }

  if (interaction.content.content_kind === "brand_form") {
    return (
      <BrandFormInteraction
        key={interaction.interaction_id}
        interaction={interaction}
        pending={pending}
        disabled={disabled}
        issue={issue}
        answers={brandFormAnswers}
        onAnswersChange={onBrandFormAnswersChange}
        onSubmit={onSubmit}
      />
    );
  }

  if (interaction.content.content_kind === "concept_choice" && interaction.content.capability_id === "brand_creative-route") {
    return <BrandCreativeRoute questionTitle={questionTitle} key={interaction.interaction_id} interaction={interaction} pending={pending}
      disabled={disabled} issue={issue} onSubmit={onSubmit} />;
  }

  if (interaction.content.content_kind === "concept_choice") {
    return (
      <ConceptChoiceDecisionDock
        key={interaction.interaction_id}
        interaction={interaction}
        pending={pending}
        disabled={disabled}
        issue={issue}
        selectedOptionId={selectedConceptOptionId}
        onSelectOption={onSelectConceptOption ?? (() => undefined)}
        onConfirmOption={onConfirmConceptOption}
        onSelectCustom={onSelectConceptCustom}
        onSubmitCustom={onSubmitCustom}
        questionTitle={questionTitle}
        roleName={conceptRoleName}
        treatmentSubstep={treatmentSubstep}
      />
    );
  }

  if (interaction.content.content_kind === "product_source") {
    return (
      <ProductSourceDecisionDock
        key={`${interaction.workflow_id}:${interaction.content.question_id}:${interaction.content.input_kind}:${interaction.content.source_role ?? "product"}:${interaction.content.occurrence_id ?? "-"}`}
        interaction={interaction}
        pending={pending}
        issue={issue}
        pendingProductMainHandoff={pendingProductMainHandoff}
        onClearProductMainHandoff={onClearProductMainHandoff}
        onProjectsRefresh={onProjectsRefresh}
        onSubmit={onSubmit}
      />
    );
  }

  if (interaction.content.content_kind === "reference_source") {
    return (
      <ReferenceSourceDecisionDock
        key={interaction.interaction_id}
        interaction={interaction}
        occurrenceLabel={referenceOccurrenceLabel}
        pending={pending}
        issue={issue}
        onSubmit={onSubmit}
      />
    );
  }

  return (
    <MediaReviewDecisionDock
      key={interaction.interaction_id}
      interaction={interaction}
      pending={pending}
      issue={issue}
      onSubmit={onSubmit}
    />
  );
}
