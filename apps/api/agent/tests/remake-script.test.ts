import { expect, it, vi } from "vitest";
import { analyzeRemakeClip } from "../src/remake-script.js";

const { stream } = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock("@earendil-works/pi-ai/api/openai-completions", () => ({ stream }));

it("submits the selected clip and labeled optional replacement images together", async () => {
  stream.mockReturnValue({ result: async () => ({ stopReason: "stop", content: [
    { type: "text", text: '{"shots":[{"start":0,"end":14,"description":"Close on product."}]}' },
  ] }) });
  const response = await analyzeRemakeClip({
    video: "clip", duration: 14, direction: "", locale: "zh-CN", images: [{ role: "scene", url: "data:image/jpeg;base64,scene" }],
    model: "fixture", baseUrl: "https://example.invalid", apiKey: "fixture",
  }, new AbortController().signal);
  const [,, options] = stream.mock.calls[0]!;
  const payload = options.onPayload({ messages: [{ role: "system", content: "skill" }, { role: "user", content: "" }] });
  expect(payload.messages[0].content).toEqual("skill");
  expect(payload.messages[1].content).toEqual([
    { type: "video_url", video_url: { url: "data:video/mp4;base64,clip", fps: 4 } },
    { type: "text", text: "Replacement scene" },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,scene" } },
    { type: "text", text: expect.stringContaining("Simplified Chinese") },
  ]);
  expect(response).toEqual({ shots: [{ start: 0, end: 14, description: "Close on product." }] });
});
