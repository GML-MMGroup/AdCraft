import { readFile } from "node:fs/promises";
import type { Model } from "@earendil-works/pi-ai";
import { ModelAdmission, piClient } from "./model-client.js";
import type { PythonInternalClient } from "./python-internal-client.js";

interface ClipRequest {
  runId: string;
  video: string;
  duration: number;
  direction: string;
  images: { role: string; url: string }[];
  locale: string;
  model: string;
  baseUrl: string;
  apiKey: string;
}

export async function analyzeRemakeClip(
  raw: unknown, signal: AbortSignal, python: Pick<PythonInternalClient, "admitOutsideCall">,
): Promise<unknown> {
  const input = raw as ClipRequest;
  if (!input?.video || !input.duration || !input.apiKey || !Array.isArray(input.images) || input.images.length > 3) {
    throw new Error("Incomplete clip request.");
  }
  const skill = await readFile(new URL("../skills/video_agent_script_authoring/references/remake.md", import.meta.url), "utf8");
  const model: Model<"openai-completions"> = {
    api: "openai-completions", provider: "volcengine_ark", id: input.model, name: input.model,
    baseUrl: input.baseUrl, reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096,
    compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
  };
  const language = input.locale === "zh-CN" ? "Simplified Chinese" : "English";
  const brief = [
    `Write every shot description entirely in ${language}. The shot list is the production script for the NEW ad.`,
    `The clip is ${input.duration} seconds. Timestamp boundaries must cover exactly 0 to ${input.duration}.`,
    input.images.length
      ? "Inspect each labeled replacement photo first. Use its recognizable features wherever that subject appears."
      : "Use the clip and creative direction for casting, product and location.",
    "The clip supplies timing and story beats. The labeled replacement photos supply the new subjects.",
    "When a product photo is supplied, replace the old product and end card throughout. Refer to the new packaging as shown.",
    "Invent short new copy only where necessary. Remove source brand names, logos and slogans.",
    "Preserve the source tone. Ground any product claims in the supplied product information.",
    JSON.stringify({ creativeDirection: input.direction }),
  ].join("\n");
  const content = [
    { type: "video_url", video_url: { url: "data:video/mp4;base64," + input.video, fps: 4 } },
    ...input.images.flatMap(image => [
      { type: "text", text: "Replacement " + image.role },
      { type: "image_url", image_url: { url: image.url } },
    ]),
    { type: "text", text: brief },
  ];
  const admission = new ModelAdmission(python, input.runId);
  const result = await piClient(admission, input.apiKey, input.baseUrl).stream(model, {
    systemPrompt: skill,
    messages: [{ role: "user", content: brief, timestamp: Date.now() }],
  }, {
    apiKey: input.apiKey,
    signal,
    maxTokens: 4096,
    onPayload: rawPayload => {
      // Pi's generic message type does not expose Ark's native video_url content part.
      const payload = rawPayload as { messages: Array<{ role: string; content: unknown }> };
      return {
        ...payload,
        reasoning_effort: "minimal",
        response_format: { type: "json_object" },
        messages: payload.messages.map(message => message.role === "user" ? { ...message, content } : message),
      };
    },
  }).result();
  admission.throwIfRefused();
  if (result.stopReason !== "stop") throw new Error("Clip analysis did not finish.");
  return JSON.parse(result.content.filter(part => part.type === "text").map(part => part.text).join(""));
}
