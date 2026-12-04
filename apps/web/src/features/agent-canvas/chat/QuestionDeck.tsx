import { useEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { BookOpen, Info } from "lucide-react";
import { useTranslation } from "../../../i18n/useTranslation";
import { QuestionCardCover, QuestionConfirmButton } from "./QuestionCard";
import type { DecisionDockIssue } from "./decisionDockIssue";
import { guidedInteractionCopy } from "./guidedInteractionCopy";

const coversByTopic: Record<string, string> = {
  brand_product_identity: "product", brand_product_focus: "focus", brand_positioning: "positioning",
  brand_audience: "audience", brand_personality: "personality", brand_tone: "tone",
  brand_price_band: "price", brand_avoid: "avoid", brand_product_visual: "visual",
  brand_name: "name", brand_required_elements: "elements",
  campaign_name: "name", campaign_goal: "focus", campaign_audience: "audience",
  campaign_core_message: "positioning", campaign_platform: "elements", campaign_aspect_ratio: "visual",
  campaign_duration: "price", campaign_cta: "personality", campaign_non_goals: "avoid",
  production_duration_seconds: "price",
};

function questionCover(topic: string) {
  return Object.hasOwn(coversByTopic, topic) ? coversByTopic[topic] : "tone";
}

// Use the nearest visible copy of each question, including at the wrap from last to first.
function coverOffset(i: number, current: number, count: number) {
  const difference = i - current;
  return Math.abs(difference) <= count / 2 ? difference : difference - Math.sign(difference) * count;
}

type Question = { question_id: string; prompt: string; slot_id?: string };

type DeckProps<T extends Question> = {
  title: string;
  instructions?: string;
  labelFor?: (row: T) => string | undefined;
  testId?: string;
  rows: T[];
  answered: boolean[];
  renderFields: (row: T, advance?: () => void) => ReactNode;
  issue?: DecisionDockIssue | null;
  pending: boolean;
  status?: string;
  confirmLabel: string;
  secondaryAction?: ReactNode;
  canSubmit: boolean;
  onConfirm: () => void;
};

const twoDigits = (value: number) => String(value).padStart(2, "0");

export function QuestionDeck<T extends Question>({ title, instructions, rows, answered, renderFields, labelFor, testId,
  issue, pending, status, confirmLabel, secondaryAction, canSubmit, onConfirm }: DeckProps<T>) {
  const t = useTranslation("en-US");
  const total = rows.length;
  const [questionId, setQuestionId] = useState<string | undefined>(() => rows[answered.indexOf(false)]?.question_id ?? rows[0]?.question_id);
  const index = Math.max(0, rows.findIndex(row => row.question_id === questionId));
  const tray = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ id: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  const alert = useRef<HTMLDivElement>(null);
  const questionWithIssue = issue?.fieldId;
  const firstUnansweredIndex = answered.indexOf(false);
  const visibleId = rows[index]?.question_id;
  const previousId = useRef(visibleId);

  useEffect(() => {
    if (previousId.current !== visibleId) {
      previousId.current = visibleId;
      tray.current?.querySelector<HTMLElement>('[data-side="current"] h3')?.focus({ preventScroll: true });
    }
  }, [visibleId]);

  useEffect(() => {
    if (questionWithIssue) setQuestionId(questionWithIssue);
  }, [questionWithIssue]);

  useEffect(() => {
    if (issue) alert.current?.focus({ preventScroll: true });
  }, [issue]);

  function move(step: number) {
    if (total > 1) setQuestionId(rows[(index + step + total) % total].question_id);
  }
  // An intentional horizontal trackpad gesture changes one question. Vertical
  // (including diagonal, mostly vertical) scrolling belongs to the chat.
  useEffect(() => {
    const element = tray.current;
    if (!element || total < 2) return;
    let distance = 0, lastEvent = 0, moved = false;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaX) < Math.abs(event.deltaY) * 1.4 || !event.deltaX) return;
      if (event.target instanceof Element && event.target.closest('input:not([type=radio]):not([type=checkbox]),textarea')) return;
      event.preventDefault();
      const now = performance.now();
      if (now - lastEvent > 160) { moved = false; distance = 0; }
      lastEvent = now;
      distance += event.deltaX * (event.deltaMode === 1 ? 16 : 1);
      if (moved || Math.abs(distance) < 42) return;
      moved = true;
      const step = Math.sign(distance);
      setQuestionId(current => {
        const at = Math.max(0, rows.findIndex(row => row.question_id === current));
        return rows[(at + step + total) % total].question_id;
      });
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [rows, total]);

  function start(event: PointerEvent<HTMLDivElement>) {
    suppressClick.current = false;
    if (!event.isPrimary || event.button !== 0 || total < 2
      || (event.target instanceof Element && event.target.closest('input:not([type=radio]):not([type=checkbox]),textarea'))) return;
    pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  }
  function track(event: PointerEvent<HTMLDivElement>) {
    const start = pointer.current;
    if (!start || start.id !== event.pointerId) return;
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { pointer.current = null; return; }
    if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      const tray = event.currentTarget;
      tray.setPointerCapture(event.pointerId);
      tray.dataset.swiping = "true";
      const offset = Math.max(-36, Math.min(36, dx * .4));
      tray.style.setProperty("--deck-drag-x", `${offset}px`);
      tray.style.setProperty("--deck-roll", `${offset / 12}deg`);
      suppressClick.current = true;
    }
  }
  function resetDrag() {
    pointer.current = null;
    if (!tray.current) return;
    delete tray.current.dataset.swiping;
    tray.current.style.removeProperty("--deck-drag-x");
    tray.current.style.removeProperty("--deck-roll");
  }
  function finish(event: PointerEvent<HTMLDivElement>) {
    const start = pointer.current;
    resetDrag();
    if (start?.id !== event.pointerId) return;
    const dx = event.clientX - start.x;
    if (Math.abs(dx) >= 38 && Math.abs(dx) > Math.abs(event.clientY - start.y) * 1.4) {
      suppressClick.current = true;
      move(dx < 0 ? 1 : -1);
    }
  }

  return <article className="brand-question-deck" aria-label={title} aria-busy={pending} data-testid={testId}>
    <header className="brand-deck-heading"><BookOpen aria-hidden="true" /><strong>{title}</strong>
      {instructions && <details className="brand-deck-help"><summary aria-label={t("Answer instructions")}><Info /></summary>
        <p>{instructions}</p></details>}
      <span>{t("{count} of {total} answered", { count: answered.filter(Boolean).length, total })}</span>
    </header>
    <div className="brand-deck-tray" ref={tray}
      onPointerDown={start} onPointerMove={track} onPointerUp={finish}
      onPointerCancel={resetDrag} onLostPointerCapture={event => {
        if (event.target === event.currentTarget) resetDrag();
      }}
      onClickCapture={event => {
        if (suppressClick.current && event.detail) { event.preventDefault(); event.stopPropagation(); suppressClick.current = false; }
      }}>
      {rows.map((row, i) => {
        const offset = coverOffset(i, index, total);
        const visible = Math.abs(offset) <= 2;
        const nextIndex = i + 1 < total ? i + 1 : firstUnansweredIndex;
        const advance = nextIndex >= 0 && nextIndex !== i
          ? () => setQuestionId(rows[nextIndex].question_id)
          : undefined;
        const label = labelFor?.(row);
        const prompt = guidedInteractionCopy(row.prompt, t);
        const name = label ?? prompt;
        const current = offset === 0;
        const cover = questionCover(row.slot_id ?? row.question_id);
        const coverUrl = visible && cover ? `/brand-question-covers/${cover}.webp` : undefined;
        return <section key={row.question_id} className="brand-question-card" data-offset={offset}
          data-side={current ? "current" : undefined} data-cover={cover}
          data-offscreen={!visible || undefined} aria-hidden={!visible || undefined}
          style={coverUrl ? { "--card-art": `url("${coverUrl}")` } as CSSProperties : undefined}
          aria-label={t("Question {number} of {total}", { number: i + 1, total })}>
          <div className="brand-card-face" inert={!current} aria-hidden={!current || undefined}>
            <QuestionCardCover title={row.slot_id ? prompt.replace(/（也可直接输入自定义描述）\s*$/, "") : prompt} label={label}
              meta={`${twoDigits(i + 1)} / ${twoDigits(total)}`} imageUrl={coverUrl} />
            <div className="brand-card-fields">{renderFields(row, advance)}</div>
          </div>
          {visible && !current && <button type="button" className="brand-card-pick"
            aria-label={`${t("Go to question {number}", { number: twoDigits(i + 1) })} · ${name}`}
            onClick={() => setQuestionId(row.question_id)} />}
        </section>;
      })}
    </div>
    {issue && !rows.some(row => row.question_id === issue.fieldId) && <div className="brand-deck-error" role="alert" ref={alert} tabIndex={-1}>
      {guidedInteractionCopy(issue.summary, t)}{issue.detail && <details><summary>{t("Technical details")}</summary>{issue.detail}</details>}
    </div>}
    {status ? <p role="status">{status}</p> :
      <QuestionConfirmButton label={pending ? t("Submitting") : confirmLabel} disabled={pending || !canSubmit} onClick={onConfirm} />}
    {secondaryAction}
  </article>;
}
