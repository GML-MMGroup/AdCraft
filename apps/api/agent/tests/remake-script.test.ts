import { afterEach, expect, it, vi } from "vitest";
import { analyzeRemakeClip } from "../src/remake-script.js";

afterEach(() => vi.unstubAllGlobals());

it("submits the selected clip and labeled optional replacement images together", async () => {
  const content = '{"shots":[{"start":0,"end":14,"description":"Close on product."}]}';
  const chunk = { choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] };
  const send = vi.fn<typeof fetch>(async () => new Response(
    "data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  ));
  vi.stubGlobal("fetch", send);
  const admitOutsideCall = vi.fn().mockResolvedValue(undefined);
  const response = await analyzeRemakeClip({
    runId: "script-1",
    video: "clip", duration: 14, direction: "", locale: "zh-CN", images: [{ role: "scene", url: "data:image/jpeg;base64,scene" }],
    model: "fixture", baseUrl: "https://example.invalid", apiKey: "fixture",
  }, new AbortController().signal, { admitOutsideCall });
  expect(admitOutsideCall).toHaveBeenCalledExactlyOnceWith("script-1");
  expect(send).toHaveBeenCalledOnce();
  const payload = JSON.parse(String(send.mock.calls[0]![1]!.body));
  expect(payload.messages[0].content).toBeTruthy();
  expect(payload.messages[1].content).toEqual([
    { type: "video_url", video_url: { url: "data:video/mp4;base64,clip", fps: 4 } },
    { type: "text", text: "Replacement scene" },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,scene" } },
    { type: "text", text: expect.stringContaining("Simplified Chinese") },
  ]);
  expect(response).toEqual({ shots: [{ start: 0, end: 14, description: "Close on product." }] });
});
