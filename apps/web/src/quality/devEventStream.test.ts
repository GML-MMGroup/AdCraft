// @vitest-environment node
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import config from "../../vite.config.ts";

describe("development API proxy", () => {
  it.each([
    ["text/event-stream; charset=utf-8", false, 1],
    ["text/event-stream", true, 0],
    ["application/json", false, 0],
  ] as const)("forwards an interrupted SSE response (%s, complete=%s)", (type, complete, ends) => {
    const url = "/api/v2/workflows/test/events/stream";
    const options = Object.entries(config.server?.proxy ?? {})
      .find(([pattern]) => new RegExp(pattern).test(url))?.[1];
    if (typeof options === "string" || !options?.configure) throw new Error("Missing API proxy");

    const proxy = new EventEmitter();
    options.configure(proxy as Parameters<typeof options.configure>[0], options);
    const upstream = Object.assign(new EventEmitter(), { headers: { "content-type": type }, complete });
    const browser = { end: vi.fn(), destroyed: false, writableEnded: false };
    proxy.emit("proxyRes", upstream, { url }, browser);
    upstream.emit("close");
    expect(browser.end).toHaveBeenCalledTimes(ends);
  });
});
