import { describe, expect, it } from "vitest";
import { translateUi } from "../../../i18n/uiMessages.ts";
import type { AgentCanvasWorkflowV2 } from "../../../types-v2.ts";
import {
  editDraft, emptyDraft, hasUnconfirmedMention, instruction, matchesMention, mentionCandidates, mentionQuery, replaceMention, searchMentions, serializeMentions,
} from "./mediaMentions.ts";

function candidates(multiple = false) {
  const nodes = ["product", "storyboard_sequence", "storyboard_video", "bgm"].map((role, index) => ({
    workflow_id: "w", node_id: role, title: "Demo", creative_role: role,
    node_type: ["image", "image", "video", "audio"][index], status: "ready",
    metadata: { sequence_index: 4 }, structured_content: { asset_kind: "multi_view" },
    output_asset_id: role, output_asset_version_id: "v1",
  }));
  if (multiple) nodes.push({ ...nodes[0], node_id: "second", output_asset_id: "second", title: "Other" });
  const assets = nodes.map(node => ({
    workflow_id: "w", asset_id: node.node_id, version_id: "v1", status: "ready", display_name: "Demo", media_type: node.node_type,
  }));
  return mentionCandidates({
    workflow_id: "w", nodes: [...nodes, { ...nodes[0], workflow_id: "other" },
      { ...nodes[0], creative_role: "general_image", node_id: "stale", output_asset_version_id: "v2" }],
    assets,
  } as AgentCanvasWorkflowV2, [], (key, values) => translateUi("zh-CN", key, values));
}

describe("media mentions", () => {
  it("uses sequence identity and separates media types, stale versions and other workflows", () => {
    const items = candidates();
    expect(items.map(item => item.media?.media_type)).toEqual(["image", "image", "video", "audio"]);
    expect(items.map(item => item.label)).toEqual(["产品多视角图1", "分镜图4", "分镜视频4", "Demo"]);
    expect(items[1]).toMatchObject({ nodeType: "image", caption: "图片 · Demo", detail: "图片 · Demo · v1" });
    expect(items[3]).toMatchObject({ nodeType: "audio", caption: "音频", detail: "音频 · v1" });
    expect(matchesMention(items[1], "Storyboard Image 4")).toBe(true);
    expect(matchesMention(items[2], "分镜图")).toBe(false);
    expect(mentionQuery({ text: "Use @Storyboard image 4", bindings: [] }, 23)?.query).toBe("Storyboard image 4");
  });

  it("ranks exact numbered aliases ahead of earlier partial matches and preserves unnumbered products", () => {
    const [product, shot] = candidates();
    const items = [10, 1].map(number => ({
      ...shot, label: "Storyboard image " + number, aliases: ["分镜图" + number],
    }));
    expect(searchMentions(items, "分镜图1")[0]).toBe(items[1]);
    expect(searchMentions(items, "storyboard image 1")[0]).toBe(items[1]);
    expect(product.label).toBe("产品多视角图1");
    const many = candidates(true);
    for (const query of ["产品多视角图", "Product multi-view"]) {
      expect(searchMentions(many, query).map(item => item.label)).toEqual(["Demo", "Other"]);
    }
  });

  it("excludes email addresses and requires explicit selection for pasted names", () => {
    const items = candidates();
    const text = "user@demo.com";
    expect(mentionQuery({ text, bindings: [] }, text.length)).toBeNull();
    expect(hasUnconfirmedMention(text, items)).toBe(false);
    expect(hasUnconfirmedMention("使用@分镜图4的构图", items)).toBe(true);
    expect(mentionQuery({ text: "参考＠分镜", bindings: [] }, 5)).toEqual({ start: 2, end: 5, query: "分镜" });
  });

  it("quotes only confirmed references, without consuming digits or changing the draft on retry", () => {
    const [, shot] = candidates();
    const tag = "@" + shot.label;
    const text = "参考 " + tag + "09，保留 " + tag + " 和 user@demo.com";
    const draft = { text, bindings: [{ start: 3, end: 3 + tag.length, item: shot }] };
    const expected = "参考 “@分镜图4”09，保留 @分镜图4 和 user@demo.com";
    expect(serializeMentions(draft)).toBe(expected);
    expect(serializeMentions(draft)).toBe(expected);
    expect(draft.text).toBe(text);
    expect(serializeMentions({ text, bindings: [] })).toBe(text);
    for (const quoted of ["“@分镜图4”", '"@分镜图4"']) {
      expect(serializeMentions({ text: quoted, bindings: [{ start: 1, end: 1 + tag.length, item: shot }] })).toBe(quoted);
    }
  });

  it("preserves document order, deduplicates exact versions and releases only the edited binding", () => {
    const [product,,,b] = candidates();
    const a = { ...product, label: b.label };
    const start = { start: 0, end: 0 };
    const first = replaceMention(emptyDraft, start, a).next;
    const both = replaceMention(first, start, b).next;
    expect(instruction(both)).toBe("");
    expect(both.bindings.map(binding => binding.item.nodeId)).toEqual(["bgm", "product"]);
    const duplicate = replaceMention(both, start, b).next;
    expect(duplicate).toEqual(both);
    const changed = editDraft(both, "@" + both.text.slice(2), 1);
    expect(changed.bindings.map(binding => binding.item.nodeId)).toEqual(["product"]);
    const removed = replaceMention(both, both.bindings[0]).next;
    expect(removed.bindings.map(binding => binding.item.nodeId)).toEqual(["product"]);
  });
});
