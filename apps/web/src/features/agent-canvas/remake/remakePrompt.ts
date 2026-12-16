import type { AgentAssetBrowserItem } from "../assets/assetSelection";

export const remakeSlots = ["video", "product", "character", "scene"] as const;
export type RemakeSlot = typeof remakeSlots[number];

export function remakeAssetKey(item: AgentAssetBrowserItem) {
  return JSON.stringify([item.assetId, item.identity.versionId]);
}

export function remakePrompt(
  selected: Partial<Record<RemakeSlot, string>>,
  direction: string,
  chinese: boolean,
) {
  const clauses: string[] = [];
  const imageKeys = [...new Set([selected.product, selected.character, selected.scene].filter(Boolean))];
  const imageLabel = (key: string) => `Image ${imageKeys.indexOf(key) + 1}`;
  if (selected.video) {
    clauses.push(chinese ? "沿用 Video 1 的动作、运镜和剪辑节奏。" : "Follow the action, camera movement and editing rhythm of Video 1.");
  }
  if (selected.product) {
    clauses.push(selected.video
      ? (chinese ? "将视频中的产品换成 Image 1 中的产品。" : "Replace the product in the video with the product in Image 1.")
      : (chinese ? "展示 Image 1 中的产品。" : "Feature the product in Image 1."));
  }
  if (selected.character) {
    const image = imageLabel(selected.character);
    clauses.push(selected.video
      ? (chinese ? `将视频中的角色换成 ${image} 中的角色。` : `Replace the character in the video with the character in ${image}.`)
      : (chinese ? `使用 ${image} 中的角色。` : `Feature the character in ${image}.`));
  }
  if (selected.scene) {
    const image = imageLabel(selected.scene);
    clauses.push(chinese ? `以 ${image} 中的场景为拍摄环境，参考其空间布局和光线。`
      : `Set the video in the location shown in ${image}, following its layout and lighting.`);
  }
  return [...clauses, direction.trim()].filter(Boolean).join(chinese ? "" : " ");
}
