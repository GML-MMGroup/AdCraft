import { useId, useState } from "react";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { useUiLocale } from "../../../i18n/locale.tsx";
import { guidedInteractionCopy } from "./guidedInteractionCopy.ts";

import type {
  GuidedInteractionSubmitRequestV1,
  GuidedInteractionV1,
} from "../../../types-v2.ts";
import { QuestionDeck } from "./QuestionDeck";
import { QuestionOption, QuestionOptions } from "./QuestionCard";
import type { DecisionDockIssue } from "./decisionDockIssue.ts";

type QuestionnaireAnswer = {
  kind: "option" | "custom" | "skip";
  value?: string;
};

export interface QuestionnaireDecisionDockProps {
  interaction: GuidedInteractionV1;
  pending: boolean;
  issue: DecisionDockIssue | null;
  onSubmit: (request: GuidedInteractionSubmitRequestV1) => Promise<boolean>;
}

function answerIsValid(answer: QuestionnaireAnswer | undefined): boolean {
  return Boolean(answer) && (answer?.kind !== "custom" || Boolean(answer.value?.trim()));
}

export function QuestionnaireDecisionDock({
  interaction,
  pending,
  issue,
  onSubmit,
}: QuestionnaireDecisionDockProps) {
  const t = useTranslation();
  const locale = useUiLocale();
  const copy = (text: string) => guidedInteractionCopy(text, t);
  const questions = interaction.content.content_kind === "questionnaire"
    ? interaction.content.questions
    : null;
  const fieldIdBase = useId();
  const [answers, setAnswers] = useState<Record<string, QuestionnaireAnswer>>({});

  if (!questions) return null;

  const answeredCount = questions.filter((question) => (
    answerIsValid(answers[question.question_id])
  )).length;
  const complete = answeredCount > 0 && questions.every((question) => (
    !question.required || answerIsValid(answers[question.question_id])
  ));
  const locked = pending || interaction.status !== "open";
  const canSubmit = !locked && complete && interaction.allowed_actions.includes("answer");
  const isProductionDurationQuestionnaire = questions.some(
    (question) => question.question_id === "production_duration_seconds",
  );

  const submit = () => {
    if (!canSubmit) return;
    const answersPayload: Extract<
      GuidedInteractionSubmitRequestV1,
      { submission_kind: "questionnaire" }
    >["answers"] = [];

    questions.forEach((question) => {
      const answer = answers[question.question_id];
      if (!answerIsValid(answer) || !answer) return;
      if (answer.kind === "skip") {
        answersPayload.push({ answer_kind: "skip", question_id: question.question_id });
        return;
      }
      if (answer.kind === "custom") {
        answersPayload.push({
          answer_kind: "custom",
          question_id: question.question_id,
          value: answer.value!.trim(),
        });
        return;
      }
      answersPayload.push({
        answer_kind: "option",
        question_id: question.question_id,
        option_id: answer.value!,
      });
    });

    void onSubmit({
      submission_kind: "questionnaire",
      expected_interaction_revision: interaction.revision,
      expected_session_revision: interaction.expected_session_revision,
      answers: answersPayload,
    });
  };

  function recordAnswer(id: string, answer: QuestionnaireAnswer) {
    setAnswers(current => ({ ...current, [id]: answer }));
  }

  return <QuestionDeck title={copy(interaction.title)} instructions={isProductionDurationQuestionnaire ? undefined : copy(interaction.context)}
    rows={questions} answered={questions.map(question => answerIsValid(answers[question.question_id]))}
    pending={locked} issue={issue} confirmLabel={t("Submit answers")} canSubmit={canSubmit} onConfirm={submit}
    renderFields={(question, advance) => {
      const id = question.question_id;
      const answer = answers[id];
      const fieldIssue = issue?.fieldId === id ? issue : null;
      const errorId = `${fieldIdBase}-${id}-error`;
      const duration = id === "production_duration_seconds";
      return <>
        <QuestionOptions label={copy(question.prompt)}>
          {question.options.map(option => {
            const selected = answer?.kind === "option" && answer.value === option.option_id;
            return <QuestionOption key={option.option_id} name={`${fieldIdBase}-${id}`} value={option.option_id}
              title={<>{copy(option.title)}{option.recommended && <em>{locale.startsWith("zh") ? t("Recommended direction") : "Recommended"}</em>}</>}
              description={duration ? undefined : copy(option.summary)} checked={selected} disabled={locked}
              onClick={selected ? advance : undefined}
              onChange={() => { recordAnswer(id, { kind: "option", value: option.option_id }); advance?.(); }} />;
          })}
        </QuestionOptions>
        {question.allow_custom && <label className="agent-chat__brand-form-custom-input">
          <span>{t(duration ? "Custom duration in seconds" : "Custom answer")}</span>
          <input aria-label={duration ? t("Custom duration in seconds") : t("Custom answer for {prompt}", { prompt: copy(question.prompt) })}
            aria-invalid={fieldIssue ? "true" : undefined} aria-describedby={fieldIssue ? errorId : undefined}
            type={duration ? "number" : "text"} inputMode={duration ? "numeric" : undefined} disabled={locked}
            placeholder={t(duration ? "Duration in seconds" : "Type your answer")}
            value={answer?.kind === "custom" ? answer.value ?? "" : ""}
            onChange={event => recordAnswer(id, { kind: "custom", value: event.target.value })} />
        </label>}
        {fieldIssue && <small id={errorId} className="agent-chat__decision-dock-field-error">{copy(fieldIssue.summary)}</small>}
        {answer?.kind === "custom" && advance && <button type="button" className="brand-card-use-answer"
          disabled={locked || !answerIsValid(answer)} onClick={advance}>{t("Use this answer")}</button>}
        {question.allow_skip && interaction.allowed_actions.includes("skip") &&
          <button type="button" className="brand-card-use-answer" disabled={locked} aria-pressed={answer?.kind === "skip"}
            onClick={() => { recordAnswer(id, { kind: "skip" }); advance?.(); }}>
            {t("Skip {prompt}", { prompt: copy(question.prompt) })}
          </button>}
      </>;
    }} />;
}
