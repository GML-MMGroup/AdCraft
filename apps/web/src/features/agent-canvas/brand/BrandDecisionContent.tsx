import { renderMarkdownAwareText } from "../canvas/AgentCanvasMarkdown.tsx";
import { useUiLocale } from "../../../i18n/locale.tsx";
import { skillDisplayTitle } from "../skills/skillDisplayCopy.ts";
import { useTranslation } from "../../../i18n/useTranslation";
import type { UiMessageKey } from "../../../i18n/uiMessages";
import type { ReactNode } from "react";
import { Clock3, Proportions } from "lucide-react";
import type { BrandDecisionPanelV1, BrandHypothesisCandidateV1, BrandSlotValueV1, BrandStageV2 } from "./brandDecisions.ts";
import { TreatmentSections } from "./TreatmentSections.tsx";
import { TREATMENT_STEP_LABELS } from "./treatmentStepLabels.ts";
import { DecisionChevron } from "./DecisionChevron.tsx";
import type { PresentationStreamView } from "../runtime/useAgentCanvasPresentationStreams.ts";
import { AgentThinkingBlock } from "../chat/AgentThinkingBlock.tsx";
import { brandThinkingAnchor } from "../chat/thinkingAnchors.ts";

const SLOT_LABELS: Record<string, UiMessageKey> = {
  brand_name: "Brand name", brand_audience: "Audience", brand_tone: "Brand tone",
  brand_product_focus: "Product focus", brand_product_identity: "Product",
  brand_personality: "Brand personality", brand_positioning: "Positioning",
  brand_price_band: "Price band", brand_product_visual: "Product visual",
  brand_avoid: "Avoid", brand_required_elements: "Required elements", brand_assets: "Brand assets",
  campaign_name: "Campaign name", campaign_aspect_ratio: "Format", campaign_duration: "Duration",
  campaign_goal: "Goal", campaign_platform: "Channel", campaign_audience: "Audience",
  campaign_core_message: "Core message", campaign_cta: "Call to action", campaign_non_goals: "Non-goals",
};
const HYPOTHESIS_FIELDS = [
  ["insight", "Insight"], ["mechanism", "Mechanism"], ["hypothesis", "Creative direction"],
  ["product_role", "Product role"], ["hook_mechanism", "Hook"], ["why", "Rationale"],
] as const;
const TREATMENT_ORDER = ["hook", "story", "character", "scene", "visual", "camera", "editing", "sound"] as const;

function isDeliverySpec(slot: BrandSlotValueV1) {
  return slot.slot_id === "campaign_aspect_ratio" || slot.slot_id === "campaign_duration";
}

function DecisionSlots({ slots }: { slots: BrandSlotValueV1[] }) {
  const t = useTranslation();
  const coreMessage = slots.find(slot => slot.slot_id === "campaign_core_message");
  const specs = slots.filter(isDeliverySpec);
  const facts = slots.filter(slot => slot !== coreMessage && !isDeliverySpec(slot));
  function field(slot: BrandSlotValueV1) {
    const label = SLOT_LABELS[slot.slot_id];
    return <div key={slot.slot_id}>
      <dt>
        {slot.slot_id === "campaign_aspect_ratio" && <Proportions aria-hidden="true" size={14} />}
        {slot.slot_id === "campaign_duration" && <Clock3 aria-hidden="true" size={14} />}
        {label ? t(label) : slot.slot_id.replaceAll("_", " ")}
      </dt>
      <dd>{slot.value}{slot.provenance === "agent_recommended" && <small className="brand-decision-source">{t("Agent recommended")}</small>}</dd>
    </div>;
  }
  return <>
    {coreMessage && <dl className="brand-decision-message">{field(coreMessage)}</dl>}
    {specs.length > 0 && <dl className="brand-decision-delivery">{specs.map(field)}</dl>}
    {facts.length > 0 && <dl className="brand-decision-fields">{facts.map(field)}</dl>}
  </>;
}

function DecisionDetail({ title, label, children, open = false, variant, plain = false }: {
  title: string; label?: string; children: ReactNode; open?: boolean; plain?: boolean; variant?: "selected" | "collection";
}) {
  if (plain) return <section className="brand-decision-text">
    {label && variant !== "selected" && <small>{label}</small>}
    <h4>{title}</h4>
    {children}
  </section>;
  return <details className={`brand-decision-detail${variant ? ` is-${variant}` : ""}`} open={open}>
    <summary>{label ? <small>{label}</small> : null}<span>{title}</span><DecisionChevron /></summary>
    <div className="brand-decision-detail__body">{children}</div>
  </details>;
}

function HypothesisDetail({ candidate, selected, plain = false }: { candidate: BrandHypothesisCandidateV1; selected: boolean; plain?: boolean }) {
  const t = useTranslation();
  return <DecisionDetail plain={plain} title={candidate.label} label={t(selected ? "Selected direction" : "Alternative")} open={selected} variant={selected ? "selected" : undefined}>
    <dl className="brand-decision-fields">
      {HYPOTHESIS_FIELDS.map(([key, label]) => candidate[key] ? <div key={key}>
        <dt>{t(label)}</dt><dd>{candidate[key]}</dd>
      </div> : null)}
    </dl>
  </DecisionDetail>;
}

export function BrandDecisionContent({
  decisions,
  stage,
  selectedOnly,
  presentationStreams = [],
}: {
  decisions: BrandDecisionPanelV1;
  stage: BrandStageV2;
  selectedOnly: boolean;
  presentationStreams?: readonly PresentationStreamView[];
}) {
  const t = useTranslation();
  const locale = useUiLocale();
  const slots = decisions.slot_values.filter(slot => slot.stage === stage && slot.value.trim()
    && (!selectedOnly || slot.provenance === "user_confirmed" || slot.confirmed_at));
  const card = !selectedOnly && decisions.open_card?.stage === stage ? decisions.open_card : null;
  const hypotheses = stage === "hypothesis" ? decisions.hypotheses : [];
  const selected = hypotheses.find(candidate => candidate.candidate_id === decisions.selected_hypothesis_id);
  const alternatives = selectedOnly ? [] : hypotheses.filter(candidate => candidate !== selected);
  const specs = stage === "adspec" ? decisions.adspec?.items.filter(item => !selectedOnly || item.state === "locked") ?? [] : [];
  const skills = stage === "skill-stack" || stage === "skill-stack-early"
    ? decisions.skill_stack?.entries.filter(entry => !selectedOnly || entry.selected) ?? [] : [];
  const steps = stage === "treatment" ? decisions.treatment_steps : [];
  const script = stage === "treatment" && (!selectedOnly || decisions.treatment_locked)
    ? decisions.treatment_document?.full_script : null;
  const thinking = card ? brandThinkingAnchor(presentationStreams, [card.card_id]) : null;
  if (!slots.length && !card && !selected && !alternatives.length && !specs.length && !skills.length && !steps.length && !script) {
    return <p className="brand-decision-panel__empty">{t(stage === "production"
      ? "Continue production on the canvas. Your creative brief is available above."
      : "Decisions will appear here as you complete this stage in chat.")}</p>;
  }
  return <>
    {slots.length > 0 && <DecisionSlots slots={slots} />}
    {card ? <>
      {thinking ? <AgentThinkingBlock
        reasoningText={thinking.reasoning_text}
        phase="done"
        durationSeconds={thinking.reasoning_started_at !== null && thinking.terminal_at_ms !== null
          ? Math.max(0, (thinking.terminal_at_ms - thinking.reasoning_started_at) / 1_000)
          : null}
      /> : null}
      <div className="brand-decision-pending">
        <p className="brand-decision-caption">{t("Pending your choice")}</p><p>{card.question}</p>
        {card.options.map(option => <DecisionDetail key={option.option_id} title={option.label}>
          {option.why ? <p>{option.why}</p> : null}<TreatmentSections detail={option.detail}/>
        </DecisionDetail>)}
      </div>
    </> : null}
    {stage === "hypothesis" ? <>
      {selected ? <HypothesisDetail key={selected.candidate_id} candidate={selected} selected plain={selectedOnly}/> : null}
      {alternatives.length ? <DecisionDetail variant="collection" title={t(selected ? "Other directions ({count})" : "Candidate directions ({count})", { count: alternatives.length })}>
        {alternatives.map(candidate => <HypothesisDetail key={candidate.candidate_id} candidate={candidate} selected={false}/>)}
      </DecisionDetail> : null}
    </> : null}
    {specs.length > 0 ? <div className="brand-decision-spec">
      {(["locked", "open", "variable"] as const).map(state => {
        const items = specs.filter(item => item.state === state);
        if (!items.length) return null;
        return <section key={state}>
          <h3>{t(({ locked: "Locked", open: "To resolve", variable: "Creative freedom" } as const)[state])}{!selectedOnly && <small>{items.length}</small>}</h3>
          <ul>{items.map(item => <li key={item.item_key}>{item.item_text}</li>)}</ul>
        </section>;
      })}
    </div> : null}
    {skills.length > 0 ? <div className="brand-decision-skills">
      {(["creative_method", "audiovisual_style"] as const).map(kind => {
        const entries = skills.filter(entry => entry.skill_kind === kind);
        if (!entries.length) return null;
        const chosen = entries.filter(entry => entry.selected);
        const other = entries.filter(entry => !entry.selected);
        const renderSkill = (entry: typeof entries[number]) => <DecisionDetail plain={selectedOnly} key={entry.skill_id} title={skillDisplayTitle(entry, locale)} label={t(entry.selected ? "Selected" : "Alternative")} variant={entry.selected ? "selected" : undefined}>
          {entry.reason ? <p>{entry.reason}</p> : !selectedOnly && <p>{t("No rationale provided.")}</p>}
        </DecisionDetail>;
        return <section key={kind}><h3>{t(kind === "creative_method" ? "Creative method" : "Audiovisual style")}</h3>
          {chosen.map(renderSkill)}
          {other.length ? <DecisionDetail variant="collection" title={t("Other options ({count})", { count: other.length })}>{other.map(renderSkill)}</DecisionDetail> : null}
        </section>;
      })}
    </div> : null}
    {steps.length > 0 || script ? <div className="brand-decision-treatment">
      {script ? <DecisionDetail plain={selectedOnly} title={script.title} open>
        {renderMarkdownAwareText(script.screenplay)}
      </DecisionDetail> : null}
      {TREATMENT_ORDER.flatMap((key, index) => {
        const step = steps.find(item => item.step_key === key);
        const stepName = TREATMENT_STEP_LABELS[key] ? t(TREATMENT_STEP_LABELS[key]!) : key;
        return step ? [<DecisionDetail plain={selectedOnly} key={key} title={step.selected_label} label={selectedOnly ? stepName : `${String(index + 1).padStart(2, "0")} / ${stepName}`} open={decisions.journey.treatment_substep === key}>
          <TreatmentSections detail={step.structured_detail}/>
          {!step.structured_detail?.sections.length && step.detail ? <p>{step.detail}</p> : null}
        </DecisionDetail>] : [];
      })}
    </div> : null}
  </>;
}
