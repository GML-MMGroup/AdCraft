import { useTranslation } from "../../../i18n/useTranslation.ts";
import type { DecisionBundleV2, GuidedInteractionV1 } from "../../../types-v2.ts";
import { GuidedQuestionBubble } from "./GuidedQuestionBubble.tsx";

export function ReadOnlyDecisions({ bundle }: { bundle: DecisionBundleV2 }) {
  const t = useTranslation();
  return bundle.questions.map(question => {
    const answer = bundle.answers.find(item => item.question_id === question.question_id);
    const selected = question.options.filter(option => answer?.selected_option_ids.includes(option.option_id));
    const value = answer?.custom_answer || selected.map(option => option.label).join(" · ");
    return (
      <GuidedQuestionBubble key={question.question_id} label={question.prompt}>
        <p>{answer?.skipped || bundle.status === "skipped" ? t("Skipped")
          : value ? t("Selected option: {title}", { title: value })
          : question.options.map(option => option.label).join(" · ")}</p>
      </GuidedQuestionBubble>
    );
  });
}

export function ReadOnlyInteraction({ interaction }: { interaction: GuidedInteractionV1 }) {
  const { content, title } = interaction;
  switch (content.content_kind) {
    case "concept_choice":
      return <GuidedQuestionBubble label={title}>
        <p>{content.options.map(option => option.title).join(" · ")}</p>
      </GuidedQuestionBubble>;
    case "questionnaire":
      return content.questions.map(question => (
        <GuidedQuestionBubble key={question.question_id} label={question.prompt}>
          <p>{question.options.map(option => option.title).join(" · ")}</p>
        </GuidedQuestionBubble>
      ));
    case "brand_form":
      return content.rows.map(row => <GuidedQuestionBubble key={row.question_id} label={row.prompt} />);
    case "product_source":
      return <GuidedQuestionBubble label={content.prompt} />;
    case "reference_source":
      return <GuidedQuestionBubble label={content.question} />;
    case "media_review":
      return <GuidedQuestionBubble label={title}><p>{content.summary}</p></GuidedQuestionBubble>;
  }
}
