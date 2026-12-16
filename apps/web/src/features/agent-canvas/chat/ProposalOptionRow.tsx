import { useUiLocale } from "../../../i18n/locale.tsx";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { QuestionOptionContent } from "./QuestionCard";
import type { MouseEventHandler } from "react";

export function ProposalOptionRow({
  index,
  marker,
  selectionRole = "button",
  optionId,
  title,
  summary,
  recommended = false,
  custom = false,
  badge,
  selected = false,
  disabled = false,
  readOnly = false,
  card = false,
  onSelect,
}: {
  index: number;
  marker?: string;
  selectionRole?: "button" | "radio";
  optionId: string;
  title: string;
  summary: string;
  recommended?: boolean;
  custom?: boolean;
  badge?: string;
  selected?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  card?: boolean;
  onSelect?: MouseEventHandler<HTMLButtonElement>;
}) {
  const t = useTranslation("en-US");
  const locale = useUiLocale("en-US");
  const optionTitle = <>{title}
    {recommended && <em>{locale.startsWith("zh") ? t("Recommended direction") : "Recommended"}</em>}
    {badge && <em>{badge}</em>}
  </>;
  const content = (
    <>
      <span className="agent-chat__proposal-option-index" aria-hidden="true">
        {custom ? "+" : marker ?? String(index + 1).padStart(2, "0")}
      </span>
      <span className="agent-chat__proposal-option-copy">
        <strong>{optionTitle}</strong>
        <span>{summary}</span>
      </span>
      {selectionRole === "radio" ? (
        <span className="agent-chat__proposal-option-check" aria-hidden="true">
          {selected ? "✓" : null}
        </span>
      ) : null}
    </>
  );

  if (readOnly) {
    return (
      <article
        className={`agent-chat__proposal-option${selected ? " is-selected" : ""}${custom ? " is-custom" : ""}`}
        aria-label={t(selected ? "Selected option: {title}" : "Option: {title}", { title })}
        data-option-id={optionId}
      >
        {content}
      </article>
    );
  }

  return (
    <button
      type="button"
      className={`${card ? "agent-chat__brand-form-option" : "agent-chat__proposal-option"}${selected ? " is-selected" : ""}${custom ? " is-custom" : ""}`}
      role={selectionRole === "radio" ? "radio" : undefined}
      aria-checked={selectionRole === "radio" ? selected : undefined}
      aria-pressed={selectionRole === "button" ? selected : undefined}
      data-option-id={optionId}
      disabled={disabled}
      onClick={onSelect}
    >
      {card ? <QuestionOptionContent directAction={selectionRole === "button"} title={optionTitle} description={summary} /> : content}
    </button>
  );
}
