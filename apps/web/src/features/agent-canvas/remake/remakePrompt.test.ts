import { describe, expect, it } from "vitest";
import { remakePrompt } from "./remakePrompt";

describe("video remake references", () => {
  for (let mask = 0; mask < 16; mask++) {
    it(`numbers only the supplied references for combination ${mask}`, () => {
      const video = mask & 1 ? "clip" : undefined;
      const product = mask & 2 ? "bottle" : undefined;
      const character = mask & 4 ? "actor" : undefined;
      const scene = mask & 8 ? "studio" : undefined;
      const text = remakePrompt({ video, product, character, scene }, "自然光", true);
      const images = [product, character, scene].filter(Boolean);
      expect(text.includes("Video 1")).toBe(Boolean(video));
      expect(text.match(/Image \d+/g) ?? []).toEqual(images.map((_, index) => `Image ${index + 1}`));
      expect(text.includes("中的产品")).toBe(Boolean(product));
      expect(text.includes("中的角色")).toBe(Boolean(character));
      expect(text.includes("中的场景")).toBe(Boolean(scene));
      expect(text.endsWith("自然光")).toBe(true);
    });
  }
  it("reuses the image index when character and scene share a reference", () => {
    const text = remakePrompt({ product: "bottle", character: "photo", scene: "photo" }, "", false);
    expect(text).toContain("product in Image 1");
    expect(text).toContain("character in Image 2");
    expect(text).toContain("location shown in Image 2");
  });
  it("omits a prompt when both references and direction are empty", () => {
    expect(remakePrompt({}, " ", true)).toBe("");
  });
});
