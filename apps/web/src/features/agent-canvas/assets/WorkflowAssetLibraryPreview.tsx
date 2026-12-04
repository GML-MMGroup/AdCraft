import { PanelLeftClose } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AssetsIcon } from "../../../icons";
import { localeText, useLocale } from "../../../i18n/locale";
import { useTranslation } from "../../../i18n/useTranslation";
import type { CanvasPositionV2, V2AssetLibraryCategory } from "../../../types-v2";
import type { AgentAssetSourceNodeSelection } from "./assetSelection";
import { useLibraryAssetDrag } from "./useLibraryAssetDrag";
import { WorkflowAssetGallery } from "./WorkflowAssetGallery";
import "./workflow-asset-library-preview.css";

export function WorkflowAssetLibraryPreview({ onCreateNode, canvasDropPosition }: {
  onCreateNode: (selection: AgentAssetSourceNodeSelection, position?: CanvasPositionV2) => Promise<void>;
  canvasDropPosition: (screen: CanvasPositionV2) => CanvasPositionV2 | null;
}) {
  const t = useTranslation();
  const { locale } = useLocale();
  const labels = (locale === "zh-CN" ? localeText.zh : localeText.en).assetsPage;
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const closeTimer = useRef<number | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<"my" | "recommended">("my");
  const [category, setCategory] = useState<V2AssetLibraryCategory>("characters");
  const busy = useRef(false);
  const [pendingAssetId, setPendingAssetId] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);

  const addNode = useCallback(async (selection: AgentAssetSourceNodeSelection, position?: CanvasPositionV2) => {
    if (busy.current) return;
    busy.current = true;
    setPendingAssetId(selection.assetId);
    setAddError(null);
    try {
      await onCreateNode(selection, position);
      if (root.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
      setOpen(false);
    } catch (error) {
      setAddError(error instanceof Error ? error.message : t("Unable to create a source node."));
      setOpen(true);
    } finally {
      busy.current = false;
      setPendingAssetId(null);
    }
  }, [onCreateNode, t]);

  const drag = useLibraryAssetDrag((selection, screen) => {
    const position = canvasDropPosition(screen);
    if (position) void addNode(selection, position);
  });
  const cancelDrag = drag.cancel;

  const dismiss = useCallback(() => {
    cancelDrag();
    setAddError(null);
    if (root.current?.contains(document.activeElement)) trigger.current?.focus();
    setOpen(false);
  }, [cancelDrag]);

  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (event.isPrimary && event.target instanceof Node && !root.current?.contains(event.target)) dismiss();
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") dismiss();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    window.addEventListener("blur", dismiss);
    return () => {
      window.clearTimeout(closeTimer.current);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("blur", dismiss);
    };
  }, [open, dismiss]);

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Tracks hover, focus and captured card drags across the panel's controls.
    <div ref={root} role="group" aria-label={labels.title}
      {...drag.handlers}
      onPointerEnter={event => {
        window.clearTimeout(closeTimer.current);
        if (event.pointerType !== "touch") setOpen(true);
      }}
      onPointerLeave={event => {
        if (event.pointerType === "touch" || !open || drag.session.current || busy.current) return;
        closeTimer.current = window.setTimeout(() => {
          if (!drag.session.current && !busy.current && !root.current?.querySelector(":focus-visible")) setOpen(false);
        }, 180);
      }}
      onBlur={event => {
        if (!drag.session.current && !busy.current && !event.currentTarget.matches(":hover") && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button ref={trigger} className="rail-item workflow-asset-trigger" type="button"
        aria-label={labels.title} aria-expanded={open} aria-controls={open ? id : undefined}
        onFocus={event => { if (event.currentTarget.matches(":focus-visible")) setOpen(true); }}
        onClick={() => setOpen(true)}
      >
        <span className="rail-icon"><AssetsIcon /></span>
        <span className="tooltip">{labels.title}</span>
      </button>
      {open && (
        <div className={`workflow-asset-flyout${drag.dragImage ? " is-dragging" : ""}`}>
          <section className="workflow-asset-panel" id={id} aria-labelledby={`${id}-title`}>
            <header>
              <h2 id={`${id}-title`}>{t("Asset Library")}</h2>
              <button type="button" aria-label={t("Close assets")} title={t("Close assets")} onClick={dismiss}>
                <PanelLeftClose size={15} aria-hidden="true" />
              </button>
            </header>
            <fieldset className="workflow-asset-scopes">
              <legend className="sr-only">{labels.scope}</legend>
              {(["my", "recommended"] as const).map(value => (
                <label key={value}>
                  <input type="radio" name={`${id}-scope`} value={value}
                    checked={scope === value} onChange={() => setScope(value)} />
                  <span>{labels[value]}</span>
                </label>
              ))}
            </fieldset>
            <fieldset className="workflow-asset-categories">
              <legend className="sr-only">{labels.category}</legend>
              {(["characters", "scenes", "props"] as const).map(value => (
                <label key={value}>
                  <input type="radio" name={`${id}-category`} value={value}
                    checked={category === value} onChange={() => setCategory(value)} />
                  <span>{labels.categories[value]}</span>
                </label>
              ))}
            </fieldset>
            {addError && <p className="workflow-asset-error" role="alert">{addError}</p>}
            <WorkflowAssetGallery key={`${scope}-${category}`} scope={scope} category={category}
              pendingAssetId={pendingAssetId} onAdd={addNode} onStartDrag={drag.start} />
          </section>
        </div>
      )}
      <div className="workflow-asset-drag-ghost" ref={drag.ghost} hidden={!drag.dragImage} aria-hidden="true">
        {drag.dragImage}
      </div>
    </div>
  );
}
