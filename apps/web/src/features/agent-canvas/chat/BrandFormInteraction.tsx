import { useTranslation } from "../../../i18n/useTranslation";
import { guidedInteractionCopy } from "./guidedInteractionCopy.ts";
import { useId, useMemo, useRef, useState } from "react";

import type {
  GuidedBrandFormRowV1,
  GuidedInteractionSubmitRequestV1,
  GuidedInteractionV1,
} from "../../../types-v2.ts";
import { QuestionDeck } from "./QuestionDeck";
import { QuestionOption, QuestionOptions } from "./QuestionCard";
import { brandSlotLabels } from "./brandFormSummary";
import type { DecisionDockIssue } from "./decisionDockIssue.ts";

export type BrandFormAnswer = {
  selectedOptionId: string;
  customText: string;
};

export type BrandFormAnswers = Record<string, BrandFormAnswer>;

export interface BrandFormInteractionProps {
  interaction: GuidedInteractionV1;
  pending: boolean;
  disabled?: boolean;
  issue: DecisionDockIssue | null;
  answers?: BrandFormAnswers;
  onAnswersChange?: (answers: BrandFormAnswers) => void;
  onSubmit: (request: GuidedInteractionSubmitRequestV1) => Promise<boolean>;
}

function answerIsComplete(
  row: Extract<GuidedInteractionV1["content"], { content_kind: "brand_form" }>["rows"][number],
  answer: BrandFormAnswer | undefined,
): boolean {
  if (!answer?.selectedOptionId || !row.options.some((option) => option.option_id === answer.selectedOptionId)) return false;
  return answer.selectedOptionId !== row.custom_option_id || Boolean(answer.customText.trim());
}

export function BrandFormInteraction({
  interaction,
  pending,
  disabled = false,
  issue,
  answers: controlledAnswers,
  onAnswersChange,
  onSubmit,
}: BrandFormInteractionProps) {
  const t = useTranslation("en-US");
  const copy = (text: string) => guidedInteractionCopy(text, t);
  const content = interaction.content.content_kind === "brand_form" ? interaction.content : null;
  const [internalAnswers, setInternalAnswers] = useState<BrandFormAnswers>({});
  const drafts = controlledAnswers ?? internalAnswers;
  // Prefills remain editable drafts until the user explicitly selects an option.
  const answers = useMemo<BrandFormAnswers>(() => Object.fromEntries(
    content?.rows.map((row) => [row.question_id, drafts[row.question_id] ?? {
      selectedOptionId: "",
      customText: row.prefill_value ?? "",
    }]) ?? [],
  ), [content, drafts]);
  const [submitted, setSubmitted] = useState(false);
  const submittedState = submitted || interaction.status === "submitted";
  const fieldIdBase = useId();
  const focusCustom = useRef<string | null>(null);

  if (!content) return null;

  const complete = content.rows.length > 0 && content.rows.every((row) => answerIsComplete(row, answers[row.question_id]));
  const canSubmit = complete
    && (interaction.allowed_actions.includes("select") || interaction.allowed_actions.includes("custom"))
    && !submittedState
    && !pending
    && !disabled;

  const setAnswers = (update: (current: BrandFormAnswers) => BrandFormAnswers) => {
    const next = update(answers);
    if (onAnswersChange) onAnswersChange(next);
    else setInternalAnswers(next);
  };

  const updateAnswer = (questionId: string, selectedOptionId: string) => {
    setAnswers((current) => ({
      ...current,
      [questionId]: { selectedOptionId, customText: current[questionId]?.customText ?? "" },
    }));
    setSubmitted(false);
  };

  const updateCustomText = (questionId: string, customText: string) => {
    setAnswers((current) => ({
      ...current,
      [questionId]: {
        selectedOptionId: current[questionId]?.selectedOptionId ?? "",
        customText,
      },
    }));
    setSubmitted(false);
  };

  const submit = async () => {
    if (!canSubmit) return;
    const request: Extract<GuidedInteractionSubmitRequestV1, { submission_kind: "brand_form" }> = {
      submission_kind: "brand_form",
      form_id: content.form_id,
      expected_interaction_revision: interaction.revision,
      expected_session_revision: interaction.expected_session_revision,
      confirm: true,
      answers: content.rows.map((row) => {
        const answer = answers[row.question_id]!;
        const base = {
          question_id: row.question_id,
          selected_option_id: answer.selectedOptionId,
        };
        return answer.selectedOptionId === row.custom_option_id
          ? { ...base, custom_text: answer.customText.trim() }
          : base;
      }),
    };
    const accepted = await onSubmit(request);
    if (accepted) setSubmitted(true);
  };

  const renderFields = (row: GuidedBrandFormRowV1, advance?: () => void) => {
    const answer = answers[row.question_id];
    const rowIssue = issue?.fieldId === row.question_id ? issue : null;
    const errorId = `${fieldIdBase}-${row.question_id}-error`;
    const customSelected = answer?.selectedOptionId === row.custom_option_id;
    const customLabel = copy(row.options.find((option) => option.option_id === row.custom_option_id)?.label || t("Custom"));
    // Unselected prefills stay visible as editable drafts; otherwise the
    // field only appears once Custom is chosen.
    const showCustomInput = customSelected || row.prefill_value != null || Boolean(rowIssue);
    return <>
      <QuestionOptions label={copy(row.prompt)}>
        {row.options.filter((option) => option.option_id !== row.custom_option_id).map((option) => {
          const selected = answer?.selectedOptionId === option.option_id;
          return <QuestionOption key={option.option_id} name={`${interaction.interaction_id}-${row.question_id}`}
            title={option.label} description={option.why} value={option.option_id} checked={selected}
            disabled={pending || submittedState || disabled} onClick={selected ? advance : undefined}
            onChange={() => { updateAnswer(row.question_id, option.option_id); advance?.(); }} />;
        })}
        <QuestionOption custom name={`${interaction.interaction_id}-${row.question_id}`}
          title={customLabel} value={row.custom_option_id} checked={customSelected}
          disabled={pending || submittedState || disabled} onChange={() => {
            focusCustom.current = row.question_id;
            updateAnswer(row.question_id, row.custom_option_id);
          }} />
      </QuestionOptions>
      {showCustomInput ? <label className="agent-chat__brand-form-custom-input">
        <span>{t("Custom content")}</span>
        <input
          aria-label={t("Custom content: {prompt}", { prompt: copy(row.prompt) })}
          aria-describedby={rowIssue ? errorId : undefined}
          aria-invalid={rowIssue ? "true" : undefined}
          type="text"
          ref={node => {
            if (node && customSelected && focusCustom.current === row.question_id) {
              focusCustom.current = null;
              node.focus({ preventScroll: true });
            }
          }}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229
              && customSelected && answer?.customText.trim() && advance) {
              event.preventDefault();
              advance();
            }
          }}
          value={answer?.customText ?? ""}
          placeholder={t(customSelected ? "Type your answer" : "Submitted only when Custom is selected")}
          disabled={pending || submittedState || disabled || (row.prefill_value == null && !customSelected)}
          onChange={(event) => updateCustomText(row.question_id, event.target.value)}
        />
        {!customSelected && answer?.customText.trim() ? (
          <small className="agent-chat__brand-form-custom-hint">
            {t("Select “{option}” to submit this text.", { option: customLabel })}
          </small>
        ) : null}
        {rowIssue ? <small id={errorId} className="agent-chat__decision-dock-field-error">{copy(rowIssue.summary)}</small> : null}
      </label> : null}
      {customSelected && advance && <button type="button" className="brand-card-use-answer"
        disabled={!answer?.customText.trim() || pending || submittedState || disabled} onClick={advance}>
        {t("Use this answer")}
      </button>}
    </>;
  };

  return <QuestionDeck title={copy(content.title)} instructions={copy(content.instructions)} rows={content.rows}
    testId="brand-form" renderFields={renderFields} labelFor={row => {
      const label = brandSlotLabels.get(row.slot_id);
      return label && t(label);
    }}
    answered={content.rows.map(row => answerIsComplete(row, answers[row.question_id]))}
    issue={issue} pending={pending} status={submittedState ? t("Confirmed. Preparing the next stage.") : undefined}
    confirmLabel={t(content.stage === "brand-memory" ? "Confirm brand details" : "Confirm entire form")}
    canSubmit={canSubmit} onConfirm={() => void submit()} />;
}
