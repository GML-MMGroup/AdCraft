import type { Draft, Mention } from "./mediaMentions.ts";

// Only nodes created from a confirmed selection carry a reference. Pasting the same
// text or two assets sharing a display name must never create a new binding.
const references = new WeakMap<Node, Mention>();

export function renderMentionEditor(editor: HTMLDivElement, draft: Draft) {
  const content = document.createDocumentFragment();
  let offset = 0;
  for (const { start, end, item } of draft.bindings) {
    const tag = document.createElement("span");
    tag.className = "agent-chat__mention-tag";
    tag.setAttribute("contenteditable", "false");
    tag.textContent = draft.text.slice(start, end);
    tag.title = item.detail;
    references.set(tag, item);
    content.append(draft.text.slice(offset, start), tag);
    offset = end;
  }
  content.append(draft.text.slice(offset));
  editor.replaceChildren(content);
}

export function readMentionEditor(editor: HTMLDivElement): Draft {
  const draft: Draft = { text: "", bindings: [] };
  for (const node of editor.childNodes) {
    const start = draft.text.length;
    draft.text += node.textContent ?? "";
    const item = references.get(node);
    if (item) draft.bindings.push({ start, end: draft.text.length, item });
  }
  return draft;
}

// Clicking the label can otherwise leave the browser caret inside a non-editable span.
export function placeCaretAfterTag(editor: HTMLDivElement, target: EventTarget) {
  if (!(target instanceof Node) || !references.has(target)) return;
  editor.focus();
  const range = document.createRange();
  range.setStartAfter(target);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

// Use the same UTF-16 offsets as textarea.selectionStart and Draft.bindings.
export function editorSelection(editor: HTMLDivElement) {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !editor.contains(selection.getRangeAt(0).commonAncestorContainer)) {
    const end = editor.textContent.length;
    return { start: end, end };
  }
  const range = selection.getRangeAt(0);
  const prefix = document.createRange();
  prefix.selectNodeContents(editor);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  return { start, end: start + range.toString().length };
}

export function setEditorCaret(editor: HTMLDivElement, offset: number) {
  editor.focus();
  for (const node of editor.childNodes) {
    const length = node.textContent?.length ?? 0;
    if (node.nodeType === Node.TEXT_NODE && offset <= length) {
      window.getSelection()?.collapse(node, offset);
      return;
    }
    offset -= length;
  }
}
