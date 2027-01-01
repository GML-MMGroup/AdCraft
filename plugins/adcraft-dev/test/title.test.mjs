import assert from "node:assert/strict";
import test from "node:test";

import { titleFrom } from "../../adcraft/skills/adcraft/scripts/lib/title.mjs";

test("titles are the first whole phrase that fits, in any language", () => {
  const cases = [
    ["Red maple leaf", "Red maple leaf"],
    ["画一只猫。", "画一只猫"],
    ["竖版热咖啡摄影海报。晨光从侧后方照亮一杯刚煮好的热咖啡，奶白色手工陶瓷杯放在胡桃木桌上", "竖版热咖啡摄影海报"],
    ["请为我的咖啡店制作一条15秒广告，主打冷萃咖啡。整体要清爽、现代、有质感，突出冰爽口感", "请为我的咖啡店制作一条15秒广告，主打冷萃咖啡"],
    ["写实自然摄影，岸边低机位固定镜头，清晨阳光透过一道碧蓝海浪，浪尖向前翻卷，碎成白色泡沫", "写实自然摄影，岸边低机位固定镜头"],
    ["A hand-painted poster of an iced lemon soda, bright studio light, square format", "A hand-painted poster of an iced lemon soda"],
    ["Dr. Smith's clinic poster", "Dr. Smith's clinic poster"],
    ["A 3.5 second clip of waves. Slow motion and natural light, no people in the frame.", "A 3.5 second clip of waves"],
    ["你好。画一张海报", "你好。画一张海报"],
    ["  Make  an ad\nfor my café  ", "Make an ad"],
    ["one two three four five six seven eight nine ten eleven twelve", "one two three four five six seven eight nine ten"],
    ["猫", "猫"], ["...", "."],
  ];
  for (const [text, title] of cases) assert.equal(titleFrom(text), title);
});

test("ratios, amounts and short forms stay whole", () => {
  const cases = [
    ["Banner in 16:9 for a mountain bike shop with fresh snow and tall pine trees", "Banner in 16:9 for a mountain bike shop with"],
    ["Poster for 1,250 runners at the city marathon with banners and confetti", "Poster for 1,250 runners at the city marathon"],
    ["Poster for Dr. Wang's dental clinic. Warm light and friendly faces in every frame", "Poster for Dr. Wang's dental clinic"],
    ["城市夜景延时摄影竖版9：16画面车流光轨穿过高架桥远处摩天楼灯火通明蓝调时刻", "城市夜景延时摄影竖版9：16画面车流光轨穿过高架桥"],
    ["Red" + " ".repeat(60) + "maple leaf", "Red maple leaf"],
  ];
  for (const [text, title] of cases) assert.equal(titleFrom(text), title);
});

test("text without any break is cut between whole characters", () => {
  for (const [character, count] of [["茶", 24], ["a", 48], ["🍋", 24], ["👨‍👩‍👧‍👦", 4], ["e\u0301", 24]]) {
    assert.equal(titleFrom(character.repeat(60)), character.repeat(count));
  }
});

test("a very long prompt is named quickly", { timeout: 2000 }, () => {
  assert.equal(titleFrom("word ".repeat(100_000)), "word word word word word word word word word");
});
