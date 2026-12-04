import { useEffect, useId, useMemo, useRef, useState } from "react";

import type {
  DecisionBundleActionRequestV2,
  DecisionBundleAnswerV2,
  DecisionBundleQuestionV2,
  DecisionBundleV2,
} from "../../../types-v2.ts";

import { useTranslation } from "../../../i18n/useTranslation";
import { QuestionDeck } from "./QuestionDeck";
import { QuestionOption, QuestionOptions } from "./QuestionCard";

type AnswerDraft = DecisionBundleAnswerV2;

function initialAnswers(bundle: DecisionBundleV2): Record<string, AnswerDraft> {
  return Object.fromEntries(bundle.answers.map((answer) => [answer.question_id, answer]));
}

function answerForQuestion(
  question: DecisionBundleQuestionV2,
  answers: Record<string, AnswerDraft>,
): AnswerDraft {
  return answers[question.question_id] ?? {
    question_id: question.question_id,
    selected_option_ids: [],
    custom_answer: null,
    skipped: false,
  };
}

function isComplete(answer: AnswerDraft) {
  return answer.skipped || answer.selected_option_ids.length > 0 || Boolean(answer.custom_answer?.trim());
}

export function DecisionBundleCard({
  bundle,
  pending,
  onApply,
}: {
  bundle: DecisionBundleV2;
  pending: boolean;
  onApply: (bundleId: string, request: DecisionBundleActionRequestV2) => Promise<void>;
}) {
  const t = useTranslation("en-US");
  const fieldId = useId();
  const bundleRef = useRef(bundle);
  bundleRef.current = bundle;
  const [answers, setAnswers] = useState<Record<string, AnswerDraft>>(() => initialAnswers(bundle));
  const editable = bundle.status === "open" && !pending;
  const complete = useMemo(
    () => bundle.questions.every((question) => isComplete(answerForQuestion(question, answers))),
    [answers, bundle.questions],
  );

  useEffect(() => {
    setAnswers(initialAnswers(bundleRef.current));
  }, [bundle.bundle_id, bundle.revision]);

  function updateAnswer(question: DecisionBundleQuestionV2, next: AnswerDraft) {
    setAnswers((current) => ({ ...current, [question.question_id]: next }));
  }

  function toggleOption(question: DecisionBundleQuestionV2, optionId: string) {
    const current = answerForQuestion(question, answers);
    const selected = question.selection_mode === "single"
      ? [optionId]
      : current.selected_option_ids.includes(optionId)
        ? current.selected_option_ids.filter((id) => id !== optionId)
        : [...current.selected_option_ids, optionId];
    updateAnswer(question, {
      ...current,
      selected_option_ids: selected,
      custom_answer: null,
      skipped: false,
    });
  }

  return <QuestionDeck key={bundle.bundle_id} title={bundle.title} instructions={bundle.introduction}
    rows={bundle.questions} answered={bundle.questions.map(question => isComplete(answerForQuestion(question, answers)))}
    pending={pending} status={bundle.status === "open" ? undefined : bundle.status.replaceAll("_", " ")}
    confirmLabel={t("Submit decisions")} canSubmit={editable && complete}
    onConfirm={() => void onApply(bundle.bundle_id, { action: "submit", expected_revision: bundle.revision,
      answers: bundle.questions.map(question => answerForQuestion(question, answers)) })}
    secondaryAction={bundle.status === "open" && <button type="button" className="brand-card-use-answer"
      disabled={!editable} onClick={() => void onApply(bundle.bundle_id, { action: "skip_bundle", expected_revision: bundle.revision })}>
      {t("Skip these decisions")}
    </button>}
    renderFields={(question, advance) => {
      const answer = answerForQuestion(question, answers);
      const single = question.selection_mode === "single";
      return <>
        <QuestionOptions multiple={!single} label={question.prompt}>
          {question.options.map(option => {
            const checked = answer.selected_option_ids.includes(option.option_id);
            return <QuestionOption key={option.option_id} type={single ? "radio" : "checkbox"}
              name={`${fieldId}-${question.question_id}`} aria-label={option.label} title={option.label}
              description={option.description} checked={checked} disabled={!editable}
              onClick={single && checked ? advance : undefined}
              onChange={() => { toggleOption(question, option.option_id); if (single) advance?.(); }} />;
          })}
        </QuestionOptions>
        {question.allow_custom_answer && <label className="agent-chat__brand-form-custom-input">
          <span>{t("Custom answer")}</span>
          <input type="text" aria-label={t("Custom answer for {prompt}", { prompt: question.prompt })}
            value={answer.custom_answer ?? ""} disabled={!editable} placeholder={t("Type your answer")}
            onChange={event => updateAnswer(question, { ...answer, selected_option_ids: [],
              custom_answer: event.target.value || null, skipped: false })} />
        </label>}
        {advance && (!single || answer.custom_answer) && <button type="button" className="brand-card-use-answer"
          disabled={!editable || !isComplete(answer)} onClick={advance}>{t("Use this answer")}</button>}
        {question.allow_skip && <button type="button" className="brand-card-use-answer" aria-pressed={answer.skipped}
          disabled={!editable} onClick={() => {
            updateAnswer(question, { ...answer, selected_option_ids: [], custom_answer: null, skipped: !answer.skipped });
            if (!answer.skipped) advance?.();
          }}>{t("Skip this question")}</button>}
      </>;
    }} />;
}
