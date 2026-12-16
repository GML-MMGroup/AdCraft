import { useTranslation } from "../../../i18n/useTranslation";
import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";

import { ChevronDownIcon, ChevronRightIcon } from "../../../icons.tsx";
import type { DecisionDockIssue } from "./decisionDockIssue.ts";
import { QuestionCardCover, QuestionConfirmButton } from "./QuestionCard";
import { guidedInteractionCopy } from "./guidedInteractionCopy.ts";

export interface DecisionDockFrameProps {
  title: string;
  cover?: string;
  context?: string;
  eyebrow?: string;
  meta?: string;
  pending: boolean;
  issue: DecisionDockIssue | null;
  footerSummary?: ReactNode;
  submitLabel?: string;
  submitDisabled?: boolean;
  onSubmit?: () => void;
  showSubmitBar?: boolean;
  className?: string;
  children: ReactNode;
}

export function DecisionDockFrame({
  title,
  cover = "visual",
  context,
  eyebrow,
  meta,
  pending,
  issue,
  footerSummary = "",
  submitLabel = "Submit",
  submitDisabled = false,
  onSubmit,
  showSubmitBar = true,
  className,
  children,
}: DecisionDockFrameProps) {
  // Keep the standalone dock usable in isolation (including its component
  // tests); the application-level LocaleProvider still overrides this
  // fallback when the dock is rendered inside the product.
  const t = useTranslation("en-US");
  const copy = (text: string) => guidedInteractionCopy(text, t);
  const issueRef = useRef<HTMLDivElement>(null);
  const actionLocked = pending || submitDisabled;

  useEffect(() => {
    if (issue && !issue.fieldId) issueRef.current?.focus({ preventScroll: true });
  }, [issue]);

  const imageUrl = `/brand-question-covers/${cover}.webp`;
  return (
    <article style={{ "--card-art": `url("${imageUrl}")` } as CSSProperties} className={`agent-chat__decision-dock question-card-dock${className ? ` ${className}` : ""}`} aria-label={copy(title)} aria-busy={pending}>
      <div className="agent-chat__decision-dock-body">
        <QuestionCardCover title={copy(title)} label={eyebrow} meta={meta} imageUrl={imageUrl} />
        <div className="brand-card-fields question-dock-fields">
          {context && <p className="question-dock-context">{copy(context)}</p>}
          {children}
        </div>
      </div>
      {issue && !issue.fieldId ? (
        <div
          ref={issueRef}
          tabIndex={-1}
          className="agent-chat__decision-dock-issue"
          role="alert"
        >
          <strong>{copy(issue.summary)}</strong>
          {issue.detail ? (
            <details>
              <summary>{t("Technical details")}</summary>
              <code>{issue.detail}</code>
            </details>
          ) : null}
        </div>
      ) : null}
      {showSubmitBar ? (
        <footer className="question-card-actions">
          {footerSummary && <span>{footerSummary}</span>}
          <QuestionConfirmButton label={pending ? t("Submitting") : submitLabel === "Submit" ? t("Submit") : submitLabel}
            disabled={Boolean(actionLocked)} onClick={onSubmit} />
        </footer>
      ) : null}
    </article>
  );
}

export interface DecisionDockDisclosureProps {
  id: string;
  label: string;
  count: number | null;
  expanded: boolean;
  disabled: boolean;
  onExpandedChange: (expanded: boolean) => void;
  children: ReactNode;
}

export function DecisionDockDisclosure({
  id,
  label,
  count,
  expanded,
  disabled,
  onExpandedChange,
  children,
}: DecisionDockDisclosureProps) {
  const buttonLabel = count === null ? label : `${label} · ${count}`;

  return (
    <div className="agent-chat__decision-dock-disclosure">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={id}
        disabled={disabled}
        onClick={() => onExpandedChange(!expanded)}
      >
        <span>{buttonLabel}</span>
        <span aria-hidden="true">
          {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
        </span>
      </button>
      {expanded ? (
        <div id={id} role="region" aria-label={label}>
          {children}
        </div>
      ) : null}
    </div>
  );
}
