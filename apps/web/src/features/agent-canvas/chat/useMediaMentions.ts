import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref, type RefObject } from "react";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { editorSelection, placeCaretAfterTag, readMentionEditor, renderMentionEditor, setEditorCaret } from "./mentionEditor.ts";
import { useComposerContext } from "./useComposerContext.ts";
import type { AgentCanvasWorkflowV2 } from "../../../types-v2.ts";
import {
  editDraft, emptyDraft, hasUnconfirmedMention, instruction, matchesMention, mentionCandidates, mentionQuery, searchMentions,
  replaceMention, type Binding, type Draft, type Mention, type MentionQuery,
} from "./mediaMentions.ts";

export type DragImage = { workflowId: string; nodeId: string; assetId: string; versionId: string | null };
export type ComposerDrop = {
  hover: (point: { clientX: number; clientY: number } | null, image: DragImage) => boolean;
  drop: (image: DragImage) => void;
};

export function useMediaMentions({
  workflow, onWorkflowRefresh, textarea, dropRef, disabled, collapsed, guidedKey,
}: {
  workflow: AgentCanvasWorkflowV2;
  onWorkflowRefresh?: () => Promise<void> | void;
  textarea: RefObject<HTMLTextAreaElement | null>;
  dropRef?: Ref<ComposerDrop>;
  disabled: boolean;
  guidedKey?: string;
  collapsed: boolean;
}) {
  const t = useTranslation();
  const menuId = useId();
  const composer = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  const editedDraft = useRef<Draft | null>(null);
  const composing = useRef(false);
  const nextCaret = useRef<number | null>(null);
  // A guided answer has no media channel. Keep the ordinary draft intact until the card closes.
  const [ordinaryDraft, setOrdinaryDraft] = useState<Draft>(emptyDraft);
  const [guidedDraft, setGuidedDraft] = useState<Draft>(emptyDraft);
  const draft = guidedKey ? guidedDraft : ordinaryDraft;
  const setDraft = guidedKey ? setGuidedDraft : setOrdinaryDraft;
  const [target, setTarget] = useState(false);
  const [dropError, setDropError] = useState(false);
  const [query, setQuery] = useState<MentionQuery | null>(null);
  const [index, setIndex] = useState(0);
  const pointerHighlight = useRef(false);
  const context = useComposerContext({ workflow, onWorkflowRefresh, assetsEnabled: Boolean(query) });
  const images = context.availableImageAssets;
  const items = useMemo(() => mentionCandidates(workflow, images, t), [workflow, images, t]);
  const options = query && !disabled ? searchMentions(items, query.query) : [];
  const active = options[index] ?? options[0];
  const activeId = active ? menuId + "-" + options.indexOf(active) : undefined;
  const media = draft.bindings.flatMap(b => b.item.media ?? []);
  const nodeIds = [...new Set([...draft.bindings.flatMap(b => b.item.nodeId ?? []), ...context.selectedNodeIds])];
  const assetIds = [...new Set([...draft.bindings.flatMap(b => b.item.assetId ?? []), ...context.selectedAssetIds])];
  const stale = draft.bindings.some(b => !items.some(item => item.key === b.item.key && item.nodeId === b.item.nodeId));
  const remaining = instruction(draft);
  const staleMessage = t("This media changed or is unavailable. Select it again.");
  const error = stale ? staleMessage
    : nodeIds.length > 16 || assetIds.length > 16 ? t("Select at most 16 nodes and 16 images per message.")
    : draft.bindings.length && !remaining ? t("Add an instruction before sending.")
    : hasUnconfirmedMention(remaining, items) ? t("Select a matching reference from the list.") : null;

  function menu(value: MentionQuery | null) {
    const noMatchAfterSpace = value?.query.includes(" ") && !items.some(item => matchesMention(item, value.query));
    setQuery(noMatchAfterSpace ? null : value);
    setIndex(0);
  }

  useLayoutEffect(() => {
    composing.current = false;
    nextCaret.current = null;
    setOrdinaryDraft(emptyDraft);
    setDropError(false);
    setTarget(false);
    setQuery(null);
  }, [workflow.workflow_id]);

  useLayoutEffect(() => {
    setGuidedDraft(emptyDraft);
    composing.current = false;
    setQuery(null);
  }, [guidedKey, workflow.workflow_id]);

  useEffect(() => {
    if (disabled || collapsed) {
      setTarget(false);
      setQuery(null);
    }
  }, [disabled, collapsed]);

  useLayoutEffect(() => {
    // Leave browser edits in place to preserve the selection and ongoing IME composition.
    if (editor.current && editedDraft.current !== draft) renderMentionEditor(editor.current, draft);
    editedDraft.current = null;
    const caret = nextCaret.current;
    if (caret === null) return;
    nextCaret.current = null;
    if (editor.current) setEditorCaret(editor.current, caret);
    else {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(caret, caret);
    }
  }, [draft, textarea]);

  useEffect(() => {
    // Keep a partially visible row under the pointer instead of scrolling it on hover.
    if (activeId && !pointerHighlight.current) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
    pointerHighlight.current = false;
  }, [activeId, query]);

  function selection() {
    if (editor.current) return editorSelection(editor.current);
    return { start: textarea.current?.selectionStart ?? draft.text.length, end: textarea.current?.selectionEnd ?? draft.text.length };
  }

  function replace(range: Pick<Binding, "start" | "end">, item?: Mention) {
    const { next, caret } = replaceMention(draft, range, item);
    nextCaret.current = caret;
    setDraft(next);
    setDropError(false);
    menu(null);
  }

  function choose(item: Mention) {
    if (!query || disabled) return;
    // An uploaded image becomes an inline mention instead of remaining attached twice.
    if (item.assetId && context.selectedAssetIds.includes(item.assetId)) context.actions.removeAsset(item.assetId);
    replace(query, item);
  }

  function change(input: HTMLTextAreaElement | HTMLDivElement) {
    const caret = selection().start;
    const next = input instanceof HTMLTextAreaElement ? editDraft(draft, input.value, caret) : readMentionEditor(input);
    if (input === editor.current) {
      editedDraft.current = next;
      if (!next.bindings.length) nextCaret.current = caret;
    }
    setDraft(next);
    setDropError(false);
    menu(disabled || composing.current ? null : mentionQuery(next, caret));
  }

  useImperativeHandle(dropRef, () => {
    function resolve(image: DragImage) {
      return image.versionId && image.workflowId === workflow.workflow_id && items.find(item =>
        item.nodeId === image.nodeId && item.media?.media_type === "image"
        && item.media.asset_id === image.assetId && item.media.version_id === image.versionId);
    }
    return {
      hover(point, image) {
        const hit = Boolean(point && !collapsed && composer.current?.contains(document.elementFromPoint(point.clientX, point.clientY)));
        setTarget(hit && !disabled && Boolean(resolve(image)));
        return hit;
      },
      drop(image) {
        setTarget(false);
        const item = resolve(image);
        if (disabled || collapsed) return;
        if (!item) setDropError(true);
        else replace(query ?? selection(), item);
      },
    };
  });

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return true;
    if (!query) return false;
    if (event.key === "Escape") menu(null);
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (options.length) setIndex((options.indexOf(active) + (event.key === "ArrowUp" ? -1 : 1) + options.length) % options.length);
    } else if (event.key === "Enter" && !event.shiftKey) {
      if (active) choose(active);
    } else {
      if (["ArrowLeft", "ArrowRight", "Home", "End", "Tab"].includes(event.key)) menu(null);
      return false;
    }
    event.preventDefault();
    return true;
  }

  return {
    draft, setDraft, context, assetIds, nodeIds, open: !disabled && Boolean(query), media, composer, target, error, notice: dropError ? staleMessage : error,
    menuId, activeId, options, choose, change, keyDown, editor,
    highlight: (next: number) => {
      pointerHighlight.current = true;
      setIndex(next);
    },
    close: () => menu(null),
    atCaret: (event: React.MouseEvent<HTMLElement>) => {
      if (disabled || composing.current) return;
      if (editor.current) placeCaretAfterTag(editor.current, event.target);
      menu(mentionQuery(draft, selection().start));
    },
    remove: (binding: Binding) => replace(binding),
    toggle: () => {
      (editor.current ?? textarea.current)?.focus();
      menu(query ? null : { ...selection(), query: "" });
    },
    composition: (input: HTMLTextAreaElement | HTMLDivElement, active: boolean) => {
      composing.current = active;
      if (active) menu(null);
      else change(input);
    },
  };
}
