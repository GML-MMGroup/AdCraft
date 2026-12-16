import "../../../styles/brand-chinese-font.css";
import { useTranslation } from "../../../i18n/useTranslation";
import type { UiMessageKey } from "../../../i18n/uiMessages";
import { BrandDecisionContent } from "./BrandDecisionContent.tsx";
import { TREATMENT_STEP_LABELS } from "./treatmentStepLabels.ts";
import { BRAND_STAGE_LABELS as STAGE_LABELS } from "./brandStageLabels.ts";
import { DecisionChevron } from "./DecisionChevron.tsx";
import { BrandStageIcon } from "./BrandStageIcon.tsx";
import { BrandProjectName } from "./BrandProjectName.tsx";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { PresentationStreamView } from "../runtime/useAgentCanvasPresentationStreams.ts";
import type {
  BrandDecisionPanelV1,
  BrandStageV2,
} from "./brandDecisions.ts";
import "./brand-decision-panel.css";

const STAGE_ORDER = [
  "brand-memory",
  "campaign",
  "skill-stack-early",
  "hypothesis",
  "adspec",
  "skill-stack",
  "treatment",
  "production",
] as const satisfies readonly BrandStageV2[];

const STAGE_COVERS: Record<typeof STAGE_ORDER[number], string> = {
  "brand-memory": "product",
  campaign: "focus",
  "skill-stack-early": "elements",
  hypothesis: "personality",
  adspec: "visual",
  "skill-stack": "elements",
  treatment: "positioning",
  production: "price",
};

const STAGE_STATUS_LABELS: Record<
  BrandDecisionPanelV1["journey"]["stage_status"],
  UiMessageKey
> = {
  ready: "Ready",
  working: "Working",
  waiting_user: "Waiting for you",
  completed: "Completed",
};

function BrandDecisionPanelContent({
  decisions,
  cardsOnly = false,
  refreshing,
  onRefresh,
  onChooseSkills,
  presentationStreams = [],
  projectName,
  onRenameProject,
}: {
  decisions: BrandDecisionPanelV1;
  cardsOnly?: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onChooseSkills?: () => void;
  presentationStreams?: readonly PresentationStreamView[];
  projectName?: string;
  onRenameProject?: (projectId: string, name: string) => Promise<boolean>;
}) {
  const t = useTranslation();
  const [openStage, setOpenStage] = useState<BrandStageV2 | null>(null);
  const deckRef = useRef<HTMLDivElement>(null);
  const openCardRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const deck = deckRef.current;
    const card = openCardRef.current;
    if (!deck || !card) return;
    const viewport = deck.getBoundingClientRect();
    const bounds = card.getBoundingClientRect();
    if (bounds.top < viewport.top) deck.scrollTop += bounds.top - viewport.top;
    else if (bounds.bottom > viewport.bottom) deck.scrollTop += Math.min(bounds.bottom - viewport.bottom, bounds.top - viewport.top);
  }, [openStage]);

  const earlyRoute = decisions.early_skills_confirmed
    || ["brand-memory", "campaign", "skill-stack-early"].includes(decisions.journey.stage);
  const stages = STAGE_ORDER.filter(stage => stage !== (earlyRoute ? "skill-stack" : "skill-stack-early"));
  // Route selection belongs to the next visible creative stage in the workbench.
  const currentStage = decisions.journey.stage === "creative-route"
    ? earlyRoute ? "treatment" : "skill-stack"
    : decisions.journey.stage;
  const stageIndex = (stage: typeof STAGE_ORDER[number]) => stages.indexOf(stage);
  const currentStageIndex = stageIndex(currentStage);
  const panelId = useId();
  const substep = decisions.journey.treatment_substep;
  const substepLabel = substep ? TREATMENT_STEP_LABELS[substep] : null;

  const projectOverview = (
    <header className="brand-decision-panel__header">
      <div>
        {!cardsOnly && <p className="brand-decision-panel__eyebrow">{t("Brand decisions")}</p>}
        <BrandProjectName name={projectName || decisions.brand_name || t("Untitled Project")}
          onRename={onRenameProject ? (name) => onRenameProject(decisions.project_id, name) : undefined} />
        <div className="brand-decision-panel__stage">
          <span>{t(STAGE_LABELS[currentStage])}{substep ? ` · ${substepLabel ? t(substepLabel) : substep}` : ""}</span>
          <span className={`brand-decision-panel__status is-${decisions.journey.stage_status}`}>
            <i aria-hidden="true" />{t(STAGE_STATUS_LABELS[decisions.journey.stage_status])}
          </span>
        </div>
      </div>
      <button
        type="button"
        className="brand-decision-panel__refresh"
        onClick={onRefresh}
        disabled={refreshing}
        aria-label={t(refreshing ? "Refreshing…" : "Refresh")}
        title={t(refreshing ? "Refreshing…" : "Refresh")}
      >
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M19 8a7.5 7.5 0 1 0 .6 7M19 3v5h-5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      <div className="brand-decision-panel__progress">
        <div className="brand-decision-panel__progress-track" aria-hidden="true">
          {stages.map((stage, index) => <span key={stage} className={index < currentStageIndex || (index === currentStageIndex && decisions.journey.stage_status === "completed") ? "is-complete" : index === currentStageIndex ? "is-current" : undefined} />)}
        </div>
        <span aria-label={t("Stage {current} of {total}", { current: currentStageIndex + 1, total: stages.length })}>
          {String(currentStageIndex + 1).padStart(2, "0")} / {String(stages.length).padStart(2, "0")}
        </span>
      </div>
    </header>
  );

  return (
    <aside className={`brand-decision-panel${cardsOnly ? " brand-decision-panel--cards-only" : ""}`} aria-label={t("Brand decision panel")}>
      {!cardsOnly && projectOverview}
      <div ref={deckRef} className="brand-decision-panel__sections" role="group" aria-label={t("Brand decisions")}>
        {stages.map((stage) => {
          const isCurrent = stage === currentStage;
          const isCompleted = stageIndex(stage) < currentStageIndex || (isCurrent && decisions.journey.stage_status === "completed");
          const expanded = stage === openStage;
          return (
            <section
              key={stage}
              ref={expanded ? openCardRef : undefined}
              data-stage={stage}
              data-expanded={expanded}
              className={`brand-card-surface brand-decision-panel__section${isCurrent ? " is-current" : ""}${isCompleted ? " is-completed" : !isCurrent ? " is-upcoming" : ""}`}
            >
              <button
                type="button"
                className="brand-card-cover brand-decision-panel__section-toggle"
                aria-expanded={expanded}
                aria-current={isCurrent ? "step" : undefined}
                aria-controls={`${panelId}-${stage}`}
                onClick={() => setOpenStage(expanded ? null : stage)}
              >
                <img src={`/brand-question-covers/${STAGE_COVERS[stage]}.webp`} alt="" draggable={false} />
                <span className="brand-card-cover-title">{t(STAGE_LABELS[stage])}</span>
                <span className="brand-card-index">
                  <BrandStageIcon stage={stage} />
                  <span>{isCompleted && "✓ "}{t(isCompleted ? "Done" : isCurrent ? "Now" : "Upcoming")}</span>
                </span>
                <DecisionChevron />
              </button>
              <div id={`${panelId}-${stage}`} hidden={!expanded}>
                {expanded ? <div className="brand-decision-panel__section-body">
                  {cardsOnly && stage === "brand-memory" && projectOverview}
                  <BrandDecisionContent decisions={decisions} stage={stage} selectedOnly={cardsOnly} presentationStreams={presentationStreams}/>
                  {!cardsOnly && (stage === "skill-stack" || stage === "skill-stack-early") && isCurrent && onChooseSkills ? (
                    <button type="button" className="brand-decision-panel__option"
                      disabled={refreshing || decisions.open_card?.stage !== stage}
                      onClick={onChooseSkills}>{t("Choose Skills")}</button>
                  ) : null}
                </div> : null}
              </div>
            </section>
          );
        })}
      </div>
    </aside>
  );
}

// Reset disclosure preferences only when navigating to a different workflow.
export function BrandDecisionPanel(props: Parameters<typeof BrandDecisionPanelContent>[0]) {
  return <BrandDecisionPanelContent key={props.decisions.workflow_id} {...props}/>;
}
