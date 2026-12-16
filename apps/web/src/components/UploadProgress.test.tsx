import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { v2Api } from "../api/v2Client";
import { UploadProgressHost } from "./UploadProgress";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("shows a single combined percentage when a group of files is sent in one request", async () => {
  const sent = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  render(<UploadProgressHost />);
  let group!: Promise<unknown>;
  act(() => {
    group = api.uploadAssetGroup([new File(["a"], "a.png"), new File(["b"], "b.png")], {});
  });
  const xhr = sent.mock.contexts[0] as XMLHttpRequest;
  act(() => {
    xhr.upload.dispatchEvent(new ProgressEvent("progress", { lengthComputable: true, loaded: 3, total: 4 }));
  });
  expect(screen.getByRole("progressbar", { name: "2 files" }).getAttribute("aria-valuenow")).toBe("75");
  await act(async () => {
    xhr.dispatchEvent(new ProgressEvent("abort"));
    await expect(group).rejects.toThrow();
  });
  expect(screen.queryByRole("progressbar")).toBeNull();
});

it("tracks simultaneous V1 and V2 uploads independently through processing, error and completion", async () => {
  const sent = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const headers = vi.spyOn(XMLHttpRequest.prototype, "setRequestHeader");
  render(<UploadProgressHost />);
  const body = new FormData();
  body.append("file", new File(["audio"], "music.wav", { type: "audio/wav" }));
  let first!: Promise<unknown>, second!: Promise<unknown>;
  act(() => {
    first = v2Api.uploadAgentCanvasAsset("workflow", body, "upload-1");
    second = api.uploadAsset(new File(["text"], "brief.txt", { type: "text/plain" }));
  });
  expect(headers).toHaveBeenCalledWith("idempotency-key", "upload-1");
  const [audio, documentUpload] = sent.mock.contexts as XMLHttpRequest[];
  const music = screen.getByRole("progressbar", { name: "music.wav" });
  const brief = screen.getByRole("progressbar", { name: "brief.txt" });
  expect(music.getAttribute("aria-valuenow")).toBe("0");
  act(() => {
    audio.upload.dispatchEvent(new ProgressEvent("progress", { lengthComputable: true, loaded: 65, total: 100 }));
    documentUpload.upload.dispatchEvent(new ProgressEvent("progress", { lengthComputable: false }));
  });
  expect(music.getAttribute("aria-valuenow")).toBe("65");
  expect(brief.hasAttribute("aria-valuenow")).toBe(false);
  await act(async () => {
    audio.upload.dispatchEvent(new ProgressEvent("load"));
    documentUpload.dispatchEvent(new ProgressEvent("error"));
    await expect(second).rejects.toThrow();
  });
  expect(screen.queryByRole("progressbar", { name: "brief.txt" })).toBeNull();
  expect(music.getAttribute("aria-valuenow")).toBe("100");
  expect(screen.getByText("Processing file…")).toBeTruthy();
  await act(async () => {
    Object.defineProperties(audio, { status: { value: 201 }, responseText: { value: JSON.stringify({
      workflow_id: "workflow", asset: {
        asset_id: "audio", version_id: "v", media_type: "audio", display_name: "Music",
        source_type: "upload", status: "ready", mime_type: "audio/wav", checksum: "checksum",
        preview_url: null, media_url: null, width: null, height: null, duration_seconds: 3,
      },
    }) } });
    audio.dispatchEvent(new ProgressEvent("load"));
    await expect(first).resolves.toMatchObject({ asset: { asset_id: "audio" } });
  });
  expect(screen.queryByRole("progressbar")).toBeNull();
});
