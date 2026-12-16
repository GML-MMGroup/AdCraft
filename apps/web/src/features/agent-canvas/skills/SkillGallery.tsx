import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { VideoSkillCategoryV2, VideoSkillPreviewV2 } from "../../../types-v2.ts";
import { SkillCardContent } from "../chat/SkillCardContent.tsx";
import { skillCategoryTitle, skillDisplaySummary, skillDisplayTitle } from "./skillDisplayCopy.ts";

type GalleryTab = "styles" | "methods" | "selected";

export type SkillGalleryItem = {
  skill_id: string;
  version: string | null;
  title: string;
  summary: string;
  preview: VideoSkillPreviewV2 | null;
  category?: string;
  selected: boolean;
  disabled?: boolean;
  unavailable?: boolean;
  activating?: boolean;
  reason?: string | null;
  onChoose?: (fromSelected: boolean) => void;
};

function SkillGalleryViewport({ children }: { children: ReactNode }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<HTMLSpanElement>(null);
  const endRef = useRef<HTMLSpanElement>(null);
  const [moreAbove, setMoreAbove] = useState(false);
  const [moreBelow, setMoreBelow] = useState(false);

  useEffect(() => {
    const root = scrollRef.current;
    const start = startRef.current;
    const end = endRef.current;
    if (!root || !start || !end || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.target === start) setMoreAbove(!entry.isIntersecting);
        if (entry.target === end) setMoreBelow(!entry.isIntersecting);
      }
    }, { root });
    observer.observe(start);
    observer.observe(end);
    return () => observer.disconnect();
  }, []);

  return <div className="brand-skill-gallery__viewport" data-more-above={moreAbove} data-more-below={moreBelow}>
    <div className="brand-skill-gallery__scroll" ref={scrollRef}>
      <span className="brand-skill-gallery__boundary" ref={startRef} aria-hidden="true" />
      {children}
      <span className="brand-skill-gallery__boundary" ref={endRef} aria-hidden="true" />
    </div>
    <div className="brand-skill-gallery__edge-blur" data-edge="top" aria-hidden="true" hidden={!moreAbove}><span /></div>
    <div className="brand-skill-gallery__edge-blur" data-edge="bottom" aria-hidden="true" hidden={!moreBelow}><span /></div>
  </div>;
}

export function SkillGallery({ styles, methods, categories, category, onCategoryChange, locale }: {
  styles: readonly SkillGalleryItem[];
  methods?: readonly SkillGalleryItem[];
  categories: readonly VideoSkillCategoryV2[];
  category: string | null;
  onCategoryChange: (category: string | null) => void;
  locale: string;
}) {
  const zh = locale.startsWith("zh");
  const id = useId();
  const [tab, setTab] = useState<GalleryTab>("styles");
  const selectedStyles = styles.filter(skill => skill.selected);
  const selectedMethods = methods?.filter(skill => skill.selected) ?? [];
  const selectedCount = selectedStyles.length + selectedMethods.length;
  const tabs = [
    { key: "styles" as const, label: zh ? "视听风格" : "Audiovisual Skills" },
    ...(methods ? [{ key: "methods" as const, label: zh ? "创意风格" : "Creative Skills" }] : []),
    { key: "selected" as const, label: zh ? "已选技能" : "Selected Skills", count: selectedCount },
  ];
  const visibleStyles = tab === "selected" ? selectedStyles : styles.filter(skill => (methods || !skill.unavailable) && (!category || skill.category === category));
  const visibleMethods = tab === "selected" ? selectedMethods : methods ?? [];

  function onTabKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const nextIndex = event.key === "ArrowRight" ? (index + 1) % tabs.length
      : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
        : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : null;
    if (nextIndex === null) return;
    event.preventDefault();
    setTab(tabs[nextIndex].key);
    document.getElementById(`${id}-${tabs[nextIndex].key}`)?.focus();
  }
  function card(skill: SkillGalleryItem, kind: "style" | "method") {
    const title = skillDisplayTitle(skill, locale);
    const tooltip = [skillDisplaySummary(skill, locale), skill.reason, skill.unavailable
      ? (zh ? "此版本已不可用，请重新选择" : "This version is unavailable. Choose another Skill.") : null].filter(Boolean).join("\n");
    const key = `${kind}:${skill.skill_id}@${skill.version}`;
    const className = `brand-skill-gallery__card${skill.selected ? " is-selected" : ""}${skill.disabled ? " is-disabled" : ""}`;
    const content = <>
      <SkillCardContent title={title} preview={skill.preview} selected={skill.selected} activating={skill.activating} chinese={zh} />
      {skill.unavailable ? <span className="brand-skill-gallery__unavailable">{zh ? "需重新选择" : "Unavailable"}</span> : null}
    </>;
    const choose = () => skill.onChoose?.(tab === "selected");

    if (!methods) {
      return <button key={key} type="button" className={className} title={tooltip} data-skill-id={skill.skill_id}
        aria-label={title} aria-pressed={skill.selected} disabled={skill.disabled} onClick={choose}>{content}</button>;
    }
    return <label key={key} className={className} title={tooltip} data-skill-id={skill.skill_id}>
      <input type={kind === "style" && tab !== "selected" ? "radio" : "checkbox"}
        name={kind === "style" ? `${id}-style` : undefined} aria-label={title}
        checked={skill.selected} disabled={skill.disabled} onChange={choose} />
      {content}
    </label>;
  }

  return <>
    <div className="brand-skill-gallery__tabs" role="tablist" aria-label={zh ? "技能板块" : "Skill sections"}>
      {tabs.map((item, index) => <button key={item.key} id={`${id}-${item.key}`} type="button" role="tab"
        aria-selected={tab === item.key} aria-controls={`${id}-panel`} tabIndex={tab === item.key ? 0 : -1}
        onClick={() => setTab(item.key)} onKeyDown={event => onTabKey(event, index)}>
        {item.label}{item.count !== undefined ? <span>{item.count}</span> : null}
      </button>)}
    </div>
    <section id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${tab}`} className="brand-skill-gallery__panel">
      {tab === "styles" ? <div className="brand-skill-gallery__categories" role="group" aria-label={zh ? "风格分类" : "Style categories"}>
        <button type="button" aria-pressed={category === null} onClick={() => onCategoryChange(null)}>{zh ? "全部" : "All"}</button>
        {categories.map(item => <button key={item.category_id} type="button" aria-pressed={category === item.category_id}
          onClick={() => onCategoryChange(item.category_id)}>{skillCategoryTitle(item, locale)}</button>)}
      </div> : null}
      <SkillGalleryViewport key={tab}>
        {tab === "selected" ? <>
          {visibleStyles.length ? <section className="brand-skill-gallery__group"><h3>{zh ? "视听风格" : "Audiovisual style"}<span>{visibleStyles.length}</span></h3><div className="brand-skill-gallery__grid">{visibleStyles.map(skill => card(skill, "style"))}</div></section> : null}
          {visibleMethods.length ? <section className="brand-skill-gallery__group"><h3>{zh ? "创意风格" : "Creative Skills"}<span>{visibleMethods.length}</span></h3><div className="brand-skill-gallery__grid">{visibleMethods.map(skill => card(skill, "method"))}</div></section> : null}
        </> : <div className="brand-skill-gallery__grid">{(tab === "styles" ? visibleStyles : visibleMethods).map(skill => card(skill, tab === "styles" ? "style" : "method"))}</div>}
        {(tab === "styles" ? !visibleStyles.length : tab === "methods" ? !visibleMethods.length : !visibleStyles.length && !visibleMethods.length) ? (
          <div className="brand-skill-gallery__empty">
            <p>{tab === "selected" ? (zh ? "还没有选择技能" : "No Skills selected yet") : (zh ? "暂无可用技能" : "No Skills available")}</p>
            {tab === "selected" ? <button type="button" onClick={() => setTab("styles")}>{zh ? "浏览视听风格" : "Browse audiovisual Skills"}</button> : null}
          </div>
        ) : null}
      </SkillGalleryViewport>
    </section>
  </>;
}
