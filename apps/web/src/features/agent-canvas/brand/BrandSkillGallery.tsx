import { useState } from "react";
import type { VideoSkillCatalogResponseV2 } from "../../../types-v2.ts";
import { SkillGallery, type SkillGalleryItem } from "../skills/SkillGallery.tsx";
import type { BrandCreativeMethod, BrandDecisionPanelV1, BrandSkillIdentity } from "./brandDecisions.ts";
import { creativeMethodPreview } from "./brandSkillPreviews.ts";

export type BrandStyleSelection = { skill_id: string; version: string | null; title: string };

export function BrandSkillGallery({ catalog, styleCatalog, panel, methods, style, disabled, locale, onToggleMethod, onSelectStyle }: {
  catalog: readonly BrandCreativeMethod[];
  styleCatalog: VideoSkillCatalogResponseV2;
  panel: BrandDecisionPanelV1;
  methods: readonly BrandSkillIdentity[];
  style: BrandStyleSelection | null;
  disabled: boolean;
  locale: string;
  onToggleMethod: (method: BrandSkillIdentity) => void;
  onSelectStyle: (style: BrandStyleSelection | null) => void;
}) {
  const [category, setCategory] = useState<string | null>(null);
  const entries = panel.skill_stack?.entries ?? [];
  function styleCard(skill: BrandStyleSelection & Pick<SkillGalleryItem, "summary" | "preview" | "category">, available: boolean): SkillGalleryItem {
    const selected = style?.skill_id === skill.skill_id && style.version === skill.version;
    return {
      ...skill, selected, unavailable: !available,
      reason: entries.find(entry => entry.skill_kind === "audiovisual_style" && entry.skill_id === skill.skill_id && entry.version === skill.version)?.reason,
      disabled: disabled || (!selected && !available),
      onChoose: fromSelected => onSelectStyle(selected && fromSelected ? null : skill),
    };
  }
  const styleCards = styleCatalog.items.map(skill => styleCard(skill, true));
  if (style && !styleCards.some(item => item.selected)) styleCards.push(styleCard({ ...style, preview: null, summary: "" }, false));

  function methodCard(skill: BrandSkillIdentity & { title: string; summary: string }, available: boolean): SkillGalleryItem {
    const selected = methods.some(method => method.skill_id === skill.skill_id && method.version === skill.version);
    return {
      ...skill, selected, unavailable: !available,
      preview: available ? creativeMethodPreview(skill.skill_id, styleCatalog.items) : null,
      reason: entries.find(entry => entry.skill_kind === "creative_method" && entry.skill_id === skill.skill_id && entry.version === skill.version)?.reason,
      disabled: disabled || (!selected && (!available || methods.length >= 7)),
      onChoose: () => onToggleMethod({ skill_id: skill.skill_id, version: skill.version }),
    };
  }
  const methodCards = catalog.map(skill => methodCard(skill, true))
    .sort((a, b) => Number(Boolean(b.preview?.media_url)) - Number(Boolean(a.preview?.media_url)));
  // Keep retired versions in the gallery until the user replaces or removes them.
  for (const method of methods) {
    if (methodCards.some(item => item.skill_id === method.skill_id && item.version === method.version)) continue;
    const entry = entries.find(item => item.skill_kind === "creative_method" && item.skill_id === method.skill_id);
    methodCards.push(methodCard({ ...method, title: entry?.title ?? method.skill_id, summary: "" }, false));
  }

  return <SkillGallery styles={styleCards} methods={methodCards} categories={styleCatalog.categories}
    category={category} onCategoryChange={setCategory} locale={locale} />;
}
