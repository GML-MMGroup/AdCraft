import type { useTranslation } from "../../../i18n/useTranslation.ts";
import { translateUi } from "../../../i18n/uiMessages.ts";
import type { AgentCanvasWorkflowV2, CanvasNodeTypeV2, CanvasNodeV2, ChatMediaReferenceV2, ProjectAssetSummaryV2 } from "../../../types-v2.ts";
import { mediaAssetCanvasPreviewRenditionPath, mediaAssetContentPath } from "../../../workflow/mediaPreview.ts";
import { canvasNodeDisplayName } from "../canvas/canvasNodeDisplayName.ts";
import { canvasNodeIdentity } from "../canvas/canvasNodeIdentity.ts";

export type Mention = {
  key: string;
  group: "Generated media" | "Nodes" | "Image assets";
  label: string;
  aliases: string[];
  nodeType: CanvasNodeTypeV2;
  caption?: string;
  detail: string;
  thumbnail?: string;
  nodeId?: string;
  assetId?: string;
  media?: ChatMediaReferenceV2;
};
type Range = { start: number; end: number };
export type MentionQuery = Range & { query: string };
export type Binding = Range & { item: Mention };
export type Draft = { text: string; bindings: Binding[] };
export const emptyDraft: Draft = { text: "", bindings: [] };

export function compactVersion(version: string) {
  return version.length > 16 ? "…" + version.slice(-8) : version;
}

function multiView(node: CanvasNodeV2) {
  return node.creative_role === "product"
    && (node.structured_content?.asset_kind ?? node.parameters?.asset_kind ?? node.metadata?.asset_kind) === "multi_view";
}

export function mentionCandidates(
  workflow: AgentCanvasWorkflowV2, images: ProjectAssetSummaryV2[], t: ReturnType<typeof useTranslation>,
): Mention[] {
  const nodes = workflow.nodes.filter(node => node.workflow_id === workflow.workflow_id);
  const outputs = new Set(nodes.map(node => node.output_asset_id));
  const products = nodes.filter(multiView);
  const assets = new Map(workflow.assets.map(asset => [asset.asset_id, asset]));
  const media: Mention[] = [];
  const other: Mention[] = [];
  for (const node of nodes) {
    const nodeId = node.node_id;
    const name = canvasNodeDisplayName(node, t);
    const asset = node.output_asset_id && assets.get(node.output_asset_id);
    if (!asset || !asset.version_id || asset.version_id !== node.output_asset_version_id
      || asset.media_type !== (node.node_type === "editing" ? "video" : node.node_type)
      || (asset.source_node_id && asset.source_node_id !== nodeId)
      || asset.workflow_id !== workflow.workflow_id || node.status !== "ready" || asset.status !== "ready") {
      if (!node.output_asset_id || node.node_type === "text" || node.node_type === "script") {
        other.push({
          key: "node:" + nodeId, nodeId, nodeType: node.node_type, group: "Nodes",
          label: node.title, aliases: [name], detail: name,
        });
      }
      continue;
    }
    const identity = canvasNodeIdentity(node);
    const number = identity?.family === "storyboard" ? identity.number
      : multiView(node) && products.length === 1 ? 1 : null;
    const key = multiView(node) ? "Product multi-view {number}"
      : asset.media_type === "video" ? "Storyboard video {number}" : "Storyboard image {number}";
    const label = number ? t(key, { number }) : node.title || name;
    const aliases = [name, node.title, asset.display_name, asset.media_type];
    if (multiView(node)) aliases.push("产品多视角图", "Product multi-view");
    if (number) aliases.push(translateUi("zh-CN", key, { number }), translateUi("en-US", key, { number }));
    const kind = t(asset.media_type === "audio" ? "Audio" : asset.media_type === "video" ? "Video" : "Image");
    const duration = asset.duration_seconds ? " · " + asset.duration_seconds + "s" : "";
    const caption = kind + duration + (node.title && node.title !== label ? " · " + node.title : "");
    media.push({
      key: JSON.stringify([asset.asset_id, asset.version_id]), nodeId, label, aliases, group: "Generated media",
      nodeType: asset.media_type, caption, detail: caption + " · " + asset.version_id,
      thumbnail: mediaAssetCanvasPreviewRenditionPath(asset) || (asset.media_type === "image" ? mediaAssetContentPath(asset) : ""),
      media: { node_id: nodeId, asset_id: asset.asset_id, version_id: asset.version_id, media_type: asset.media_type, label },
    });
  }
  for (const asset of images) {
    if (outputs.has(asset.asset_id) || asset.status !== "ready" || asset.source_type === "generated") continue;
    other.push({
      key: "asset:" + asset.asset_id, assetId: asset.asset_id, nodeType: "image", group: "Image assets", label: asset.display_name,
      aliases: [], detail: t("Image"), thumbnail: mediaAssetContentPath(asset),
    });
  }
  return [...media, ...other];
}

function compact(text: string) {
  return text.toLowerCase().replace(/[\s_-]/g, "");
}

export function matchesMention(item: Mention, query: string) {
  return [item.label, ...item.aliases].some(alias => compact(alias).includes(compact(query)));
}

export function searchMentions(items: Mention[], query: string) {
  const needle = compact(query);
  if (!needle) return items;
  const exact: Mention[] = [];
  const partial: Mention[] = [];
  for (const item of items) {
    if ([item.label, ...item.aliases].some(alias => compact(alias) === needle)) exact.push(item);
    else if (matchesMention(item, query)) partial.push(item);
  }
  return [...exact, ...partial];
}

export function mentionQuery(draft: Draft, caret: number): MentionQuery | null {
  const head = draft.text.slice(0, caret);
  const match = /[@＠]([^\r\n@＠.,，。？！、!?;；:：]{0,256})$/u.exec(head);
  if (!match || /[a-zA-Z0-9._+-]$/.test(head.slice(0, match.index))
    || draft.bindings.some(b => match.index >= b.start && match.index < b.end)) return null;
  return { start: match.index, end: caret, query: match[1] };
}

// A single edit moves only the untouched suffix. Never rebind pasted or retyped labels by name.
export function editDraft(draft: Draft, text: string, caret: number): Draft {
  if (text === draft.text) return draft;
  let end = draft.text.length;
  const delta = text.length - end;
  while (end > 0 && end + delta > caret && draft.text[end - 1] === text[end + delta - 1]) end--;
  let start = 0;
  while (start < caret && start < end && draft.text[start] === text[start]) start++;
  return { text, bindings: draft.bindings.flatMap(b => b.end <= start ? [b]
    : b.start >= end ? [{ ...b, start: b.start + delta, end: b.end + delta }] : []) };
}

export function replaceMention(draft: Draft, range: Range, item?: Mention) {
  const { start, end } = range;
  const before = draft.text.slice(0, start);
  const after = draft.text.slice(end);
  const insert = item && !draft.bindings.some(b => b.item.key === item.key && (b.end <= start || b.start >= end));
  const tag = insert ? "@" + item.label : "";
  const prefix = tag && /\S$/.test(before) ? " " : "";
  const suffix = tag && !/^\s/.test(after) ? " " : "";
  const left = before + prefix + tag;
  const caret = left.length + suffix.length;
  const next = editDraft({
    ...draft, bindings: draft.bindings.filter(b => b.end <= start || b.start >= end),
  }, left + suffix + after, caret);
  if (!insert) return { next, caret };
  const binding = { item, start: before.length + prefix.length, end: left.length };
  return { next: { text: next.text, bindings: [...next.bindings, binding].sort((a, b) => a.start - b.start) }, caret };
}

// Quote confirmed spans only at submission. The editable draft and its offsets stay unchanged.
export function serializeMentions(draft: Draft) {
  return draft.bindings.reduceRight((text, { start, end, item }) => {
    const left = draft.text[start - 1];
    const right = draft.text[end];
    if ((left === "“" && right === "”") || (left === '"' && right === '"')) return text;
    return text.slice(0, start) + "“@" + item.label + "”" + text.slice(end);
  }, draft.text);
}

export function instruction(draft: Draft) {
  return draft.bindings.reduceRight((text, b) => text.slice(0, b.start) + " " + text.slice(b.end), draft.text).trim();
}

export function hasUnconfirmedMention(text: string, items: Mention[]) {
  if (!/[@＠]/.test(text)) return false;
  const words = compact(text.replace(/[a-zA-Z0-9._+-][@＠]/g, ""));
  return items.some(item => [item.label, ...item.aliases].some(alias => alias && ["@", "＠"].some(at => words.includes(at + compact(alias)))));
}
