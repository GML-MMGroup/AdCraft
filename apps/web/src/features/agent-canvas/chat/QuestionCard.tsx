import { Check, ChevronRight } from "lucide-react";
import type { InputHTMLAttributes, ReactNode } from "react";
import "./brand-question-deck.css";

export function QuestionCardCover({ title, label, meta, imageUrl }: {
  title: string;
  label?: string;
  meta?: string;
  imageUrl?: string;
}) {
  return <header className="brand-card-cover">
    {imageUrl && <img src={imageUrl} alt="" draggable={false} />}
    <div className="brand-card-index">
      {label && <strong>{label}</strong>}
      {meta && <span>{meta}</span>}
    </div>
    <h3 tabIndex={-1}>{title}</h3>
  </header>;
}

type QuestionOptionProps = Pick<InputHTMLAttributes<HTMLInputElement>,
  "name" | "value" | "aria-label" | "disabled" | "onClick" | "onChange"> & {
  type?: "radio" | "checkbox";
  title: ReactNode;
  description?: ReactNode;
  checked: boolean;
  custom?: boolean;
};

export function QuestionOption({ type = "radio", title, description, checked, custom, ...input }: QuestionOptionProps) {
  return <label className={`agent-chat__brand-form-option${checked ? " is-selected" : ""}${custom ? " is-custom" : ""}`}>
    <input {...input} type={type} checked={checked} />
    <QuestionOptionContent title={title} description={description} />
  </label>;
}

export function QuestionOptionContent({ title, description, directAction }: {
  title: ReactNode; description?: ReactNode; directAction?: boolean;
}) {
  return <>
    {directAction ? <ChevronRight className="question-option-arrow" aria-hidden="true" />
      : <span className="agent-chat__brand-form-option-mark" aria-hidden="true">✓</span>}
    <span className="agent-chat__brand-form-option-copy">
      <strong>{title}</strong>
      {description && <small>{description}</small>}
    </span>
  </>;
}

export function QuestionConfirmButton({ label, disabled, onClick }: {
  label: string; disabled: boolean; onClick?: () => void;
}) {
  return <button type="button" className="brand-deck-confirm" disabled={disabled} aria-disabled={disabled} onClick={onClick}>
    <Check aria-hidden="true" />{label}
  </button>;
}

export function QuestionOptions({ label, multiple = false, children }: {
  label: string; multiple?: boolean; children: ReactNode;
}) {
  if (multiple) return <div className="agent-chat__brand-form-options" role="group" aria-label={label}>{children}</div>;
  return <div className="agent-chat__brand-form-options" role="radiogroup" aria-label={label}
    onKeyDown={event => {
      if (!(event.target instanceof HTMLElement)) return;
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('input[type="radio"]:enabled, button[role="radio"]:enabled'));
      const index = controls.indexOf(event.target);
      if (index < 0) return;
      const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
      if (step) {
        // Browse the choices without committing an answer and advancing the deck.
        event.preventDefault();
        controls[(index + step + controls.length) % controls.length].focus({ preventScroll: true });
      } else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
        event.preventDefault();
        event.target.click();
      }
    }}>
    {children}
  </div>;
}
