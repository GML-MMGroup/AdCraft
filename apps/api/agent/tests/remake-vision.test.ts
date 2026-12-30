import { afterEach, expect, it, vi } from "vitest";
import { matchRemake } from "../src/remake-vision.js";

afterEach(() => vi.unstubAllGlobals());

it("sends actual ordered image parts for source frames and replacement images via Pi", async () => {
  const result = {base_prompt:"Keep the cut in Video 1.", matches:[]};
  const parts = [{choices:[{index:0,delta:{role:"assistant",content:JSON.stringify(result)},finish_reason:null}]},
    {choices:[{index:0,delta:{},finish_reason:"stop"}]}];
  const mock = vi.fn(async () => new Response(parts.map(chunk => "data: "+JSON.stringify(chunk)+"\n\n").join("")+"data: [DONE]\n\n",
    {headers:{"Content-Type":"text/event-stream"}}));
  vi.stubGlobal("fetch",mock);
  const input = { model:"vision-test", apiKey:"fixture", baseUrl:"https://fixture.invalid/v3", direction:"Use this mug.", locale:"en-US",
    observations:[{label:"Video 1 frame 0 at 0.0s",jpeg:"b25l"},{label:"Image 1",jpeg:"dHdv"}] };
  const admitOutsideCall = vi.fn().mockResolvedValue(undefined);
  expect(await matchRemake(
    { ...input, runId: "vision-1" }, new AbortController().signal, { admitOutsideCall },
  )).toEqual(result);
  expect(admitOutsideCall).toHaveBeenCalledExactlyOnceWith("vision-1");
  expect(mock).toHaveBeenCalledOnce();
  const calls = mock.mock.calls as unknown as [string, RequestInit][];
  const body = JSON.parse(String(calls[0]![1].body));
  const content = body.messages.at(-1).content;
  expect(content.filter((x:{type:string})=>x.type === "image_url").map((x:{image_url:{url:string}})=>x.image_url.url))
    .toEqual(["data:image/jpeg;base64,b25l","data:image/jpeg;base64,dHdv"]);
  expect(content[1].text).toContain("frame 0"); expect(content[3].text).toBe("Image 1");
});
