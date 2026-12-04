import { useUiLocale } from "../../../i18n/locale.tsx";
import { skillDisplayTitle } from "../skills/skillDisplayCopy.ts";
import { useCallback, useEffect, useRef, useState } from "react";

import { agentCanvasApi, isV2ApiError } from "../../../api/agentCanvasApi.ts";
import { createOperationKey } from "../../../api/operationKey.ts";
import type {
  ActiveStyleSkillSummaryV2,
  VideoSkillCatalogResponseV2,
  VideoSkillPublicDetailV2,
} from "../../../types-v2.ts";
import { SkillGallery, type SkillGalleryItem } from "../skills/SkillGallery.tsx";
import { SkillPickerDialog } from "../skills/SkillPickerDialog.tsx";
import { loadVideoSkillCatalog } from "../skills/loadVideoSkillCatalog.ts";

type StyleSelectorProps = {
  workflowId: string;
  activeStyle: ActiveStyleSkillSummaryV2 | null;
  onWorkflowRefresh: () => Promise<void> | void;
  onSkillSelected?: (title: string | null) => void;
  draftSelection?: {
    selected: { skill_id: string; version: string } | null;
    onSelect: (skill: VideoSkillPublicDetailV2) => void;
  };
  triggerLabel?: string;
  responseLocale?: string;
};

export function AgentCanvasStyleSelector({
  workflowId,
  activeStyle,
  onWorkflowRefresh,
  onSkillSelected,
  draftSelection,
  triggerLabel,
  responseLocale = "en",
}: StyleSelectorProps) {
  const locale = useUiLocale(responseLocale);
  const chinese = locale.startsWith("zh");
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<VideoSkillCatalogResponseV2 | null>(null);
  const [activeCategoryId, setActiveCategoryId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [activatingSkillId, setActivatingSkillId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lastActiveStyleRunIdRef = useRef<string | null>(
    activeStyle?.skill_run_id ?? null,
  );

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const nextCatalog = await loadVideoSkillCatalog();
      setCatalog(nextCatalog);
      setActiveCategoryId((current) => {
        if (current && nextCatalog.categories.some((category) => category.category_id === current)) {
          return current;
        }
        if (activeStyle && nextCatalog.categories.some(
          (category) => category.category_id === activeStyle.category,
        )) {
          return activeStyle.category;
        }
        return null;
      });
    } catch (catalogError) {
      setError(chinese ? "视听风格加载失败，请重试。" : catalogError instanceof Error ? catalogError.message : "Styles could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, [activeStyle, chinese]);

  useEffect(() => {
    setOpen(false);
    setCatalog(null);
    setError(null);
  }, [workflowId]);

  useEffect(() => {
    const nextRunId = activeStyle?.skill_run_id ?? null;
    if (nextRunId === lastActiveStyleRunIdRef.current) return;
    lastActiveStyleRunIdRef.current = nextRunId;
    if (
      open && activeStyle && catalog?.categories.some(
        (category) => category.category_id === activeStyle.category,
      )
    ) setActiveCategoryId(activeStyle.category);
  }, [activeStyle, catalog?.categories, open]);

  async function togglePicker() {
    const nextOpen = !open;
    setOpen(nextOpen);
    if (nextOpen && !catalog && !loading) await loadCatalog();
  }

  async function activateStyle(skill: VideoSkillPublicDetailV2) {
    if (draftSelection) {
      draftSelection.onSelect(skill);
      setOpen(false);
      return;
    }
    if (activatingSkillId) return;
    onSkillSelected?.(skillDisplayTitle(skill, locale));
    setActivatingSkillId(skill.skill_id);
    setError(null);
    try {
      const activated = await agentCanvasApi.createAgentCanvasVideoSkillRun(
        workflowId,
        {
          skill_id: skill.skill_id,
          skill_version: skill.version,
          source_skill_run_id: activeStyle?.skill_run_id ?? null,
        },
        createOperationKey("style"),
      );
      if (!activated.active_creative_direction_snapshot_id) {
        throw new Error("The selected Style is not ready yet. Your previous Style remains active.");
      }
      await onWorkflowRefresh();
      setOpen(false);
    } catch (activationError) {
      onSkillSelected?.(activeStyle ? skillDisplayTitle(activeStyle, locale) : null);
      if (isV2ApiError(activationError)) {
        if (activationError.code === "style_skill_activation_conflict") {
          try {
            await onWorkflowRefresh();
          } catch {
            // Keep the authoritative conflict visible even when its refresh also fails.
          }
        } else if (activationError.code === "video_skill_not_found") {
          await loadCatalog();
        }
      }
      setError(
        activationError instanceof Error
          ? activationError.message
          : "The selected Style could not be activated.",
      );
    } finally {
      setActivatingSkillId(null);
    }
  }

  const selectedStyle = draftSelection ? draftSelection.selected : activeStyle && {
    skill_id: activeStyle.skill_id, version: activeStyle.skill_version,
  };
  const styles: SkillGalleryItem[] = (open && catalog ? catalog.items : []).map(skill => ({
    ...skill,
    selected: skill.skill_id === selectedStyle?.skill_id && skill.version === selectedStyle.version,
    disabled: Boolean(activatingSkillId),
    activating: activatingSkillId === skill.skill_id,
    onChoose: () => void activateStyle(skill),
  }));

  if (open && catalog && selectedStyle && !styles.some(skill => skill.selected)) {
    const current = activeStyle?.skill_id === selectedStyle.skill_id && activeStyle.skill_version === selectedStyle.version
      ? activeStyle : null;
    styles.push({
      ...selectedStyle, title: current?.title ?? selectedStyle.skill_id, summary: current?.summary ?? "",
      preview: null, selected: true, disabled: true, unavailable: true,
    });
  }

  return (
    <div className="agent-chat__style-selector">
      <button
        type="button"
        className={`agent-chat__style-trigger${open ? " is-active" : ""}`}
        aria-label={triggerLabel ?? (chinese ? "技能" : "Skill")}
        title={triggerLabel ?? (chinese ? "技能" : "Skill")}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => void togglePicker()}
      >
        <img src="/imgs/ui-icons/skill.svg" alt="" aria-hidden="true" />
        {triggerLabel ? <span>{triggerLabel}</span> : null}
      </button>

      {open ? <SkillPickerDialog
        title={chinese ? "选择视听风格" : "Choose visual language"}
        label={chinese ? "选择视听风格" : "Choose video Style"}
        dismissLabel={chinese ? "取消选择视听风格" : "Dismiss Choose video Style"}
        closeLabel={chinese ? "关闭视听风格选择" : "Close Style picker"}
        dismissDisabled={Boolean(activatingSkillId)} onClose={() => setOpen(false)}>
        <div className="brand-skill-picker__feedback">
          {loading ? <p role="status">{chinese ? "正在加载风格…" : "Loading Styles…"}</p> : null}
          {error ? <p role="alert">{error}</p> : null}
          {error && !catalog ? <button type="button" onClick={() => void loadCatalog()}>{chinese ? "重试" : "Retry"}</button> : null}
        </div>
        {catalog ? <SkillGallery styles={styles} categories={catalog.categories} category={activeCategoryId}
          onCategoryChange={setActiveCategoryId} locale={locale} /> : null}
      </SkillPickerDialog> : null}
    </div>
  );
}
