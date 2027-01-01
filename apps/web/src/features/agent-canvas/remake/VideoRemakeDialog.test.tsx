import { V2ApiError, agentCanvasApi } from "../../../api/agentCanvasApi";
import { LocaleProvider } from "../../../i18n/locale";
import type { CanvasNodeCreateRequestV2, CanvasNodeV2 } from "../../../types-v2";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VideoRemakeDialog } from "./VideoRemakeDialog";

function stubVideoUpload(displayName: string, durationSeconds = 12) {
  const asset = { asset_id: "clip", version_id: "v1", media_type: "video", display_name: displayName,
    source_type: "upload", status: "ready", mime_type: "video/mp4", checksum: "checksum",
    preview_url: null, media_url: null, width: 1280, height: 720, duration_seconds: durationSeconds };
  const result = { workflow_id: "wf", asset };
  vi.spyOn(agentCanvasApi, "remakePlan").mockResolvedValue({
    duration: durationSeconds, model_ref: "fast", model: "Seedance 2.0 Fast", limit: 15.2,
    aspect_ratio: "9:16", output_resolution: "720x1280", generate_audio: true,
    segments: durationSeconds > 15.2 ? [
      { start_seconds: 0, end_seconds: 15, output_seconds: 15 },
      { start_seconds: 15, end_seconds: durationSeconds, output_seconds: 15 },
    ] : [{ start_seconds: 0, end_seconds: durationSeconds, output_seconds: 12 }],
  });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ workflow_id: "wf", assets: [asset] }));
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const currentUpload = () => send.mock.contexts.at(-1) as XMLHttpRequest;
  return {
    asset,
    progress(loaded: number) {
      act(() => currentUpload().upload.dispatchEvent(new ProgressEvent("progress", {
        lengthComputable: true, loaded, total: 200,
      })));
    },
    fail() {
      currentUpload().dispatchEvent(new ProgressEvent("error"));
    },
    finish() {
      const xhr = currentUpload();
      Object.defineProperties(xhr, { status: { value: 200 }, responseText: { value: JSON.stringify(result) } });
      xhr.dispatchEvent(new ProgressEvent("load"));
    },
  };
}

const dialogMethods = Object.getOwnPropertyDescriptors(HTMLDialogElement.prototype);
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sessionStorage.clear();
  for (const name of ["showModal", "close"] as const) {
    const previous = dialogMethods[name];
    if (previous) Object.defineProperty(HTMLDialogElement.prototype, name, previous);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, name);
  }
});

function openRemake(id = "wf", onClose = vi.fn()) {
  return render(<VideoRemakeDialog
    workflow={{ workflow_id: id, project_id: id, workflow_schema_version: 2, canvas_model: "agent_canvas_v1",
      revision: 1, layout_revision: 1, nodes: [], bindings: [], assets: [] }}
    actions={{ createNode: vi.fn(), patchNode: vi.fn(), createBinding: vi.fn() }}
    origin={() => ({ x: 0, y: 0 })} onClose={onClose} onDraftReady={vi.fn()} onSubmissionChange={vi.fn()} onGenerate={vi.fn()} />);
}

function chooseVideo() {
  fireEvent.change(screen.getByLabelText("Upload · Reference video"), {
    target: { files: [new File(["clip"], "clip.mp4", { type: "video/mp4" })] },
  });
}

it("shows transferred bytes as a percentage until the reference video is ready", async () => {
  const upload = stubVideoUpload("Uploaded clip");
  openRemake();
  chooseVideo();
  const bar = screen.getByRole("progressbar", { name: "Reference video" });
  expect(screen.getByText("clip.mp4")).toBeTruthy();
  upload.progress(74);
  expect(bar.getAttribute("aria-valuenow")).toBe("37");
  expect(screen.getByText("37%")).toBeTruthy();
  upload.progress(200);
  expect(screen.getByText("Processing video…")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Generate video" }) as HTMLButtonElement).disabled).toBe(true);
  upload.finish();
  await screen.findByText("Uploaded clip");
  expect(screen.queryByRole("progressbar")).toBeNull();
  await waitFor(() => expect((screen.getByRole("button", { name: "Generate video" }) as HTMLButtonElement).disabled).toBe(false));
});

it.each(["Product image", "Character image", "Scene reference"])("shows upload progress inside the %s slot", async name => {
  const upload = stubVideoUpload("Image");
  Object.assign(upload.asset, { media_type: "image", mime_type: "image/png", duration_seconds: null });
  openRemake();
  fireEvent.change(screen.getByLabelText("Upload · " + name), {
    target: { files: [new File(["image"], "new.png", { type: "image/png" })] },
  });
  const bar = screen.getByRole("progressbar", { name });
  expect(screen.getByText("new.png")).toBeTruthy();
  upload.progress(120);
  expect(bar.getAttribute("aria-valuenow")).toBe("60");
  upload.progress(200);
  expect(screen.getByText("Processing image…")).toBeTruthy();
  upload.finish();
  await screen.findByText("Image");
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(agentCanvasApi.remakePlan).not.toHaveBeenCalled();
});

it("displays the segment and model call counts before generation, only for direct remakes", async () => {
  const upload = stubVideoUpload("Long clip", 29.51263);
  openRemake();
  chooseVideo();
  upload.finish();
  const warning = await screen.findByText(/29.51/);
  expect(warning.textContent).toContain("29.51");
  expect(warning.textContent).toContain("15.2");
  expect(warning.textContent).toContain("Seedance 2.0 Fast");
  expect(screen.getByText(/2 segments.*2 model calls/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Generate segments" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Script remake" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect((screen.getByRole("button", { name: "Break down into script" }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Direct remake" }));
  expect(await screen.findByText(/2 segments.*2 model calls/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove Reference video" }));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("retains one call for a reference at the provider input limit", async () => {
  const upload = stubVideoUpload("Allowed clip", 15.2);
  openRemake();
  chooseVideo();
  upload.finish();
  expect(await screen.findByText(/1 segment.*1 model call/)).toBeTruthy();
  expect((screen.getByRole("button", { name: "Generate video" }) as HTMLButtonElement).disabled).toBe(false);
});

it("blocks generation while checking and lets users retry an unreadable reference", async () => {
  const upload = stubVideoUpload("Unknown clip");
  vi.mocked(agentCanvasApi.remakePlan).mockRejectedValueOnce(new Error("Offline"));
  openRemake();
  chooseVideo();
  upload.finish();
  expect((await screen.findByRole("alert")).textContent).toContain("Offline");
  expect((screen.getByRole("button", { name: "Generate video" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByText(/1 segment.*1 model call/);
});

it("explains which default is missing in Chinese and retries without another upload", async () => {
  const upload = stubVideoUpload("参考短片");
  vi.mocked(agentCanvasApi.remakePlan).mockRejectedValueOnce(new V2ApiError({
    status: 409, code: "model_default_not_configured", details: { default_key: "video" },
    message: "No installation default is configured for this node type.",
    violations: [], suggestedActions: [], payload: null,
  }));
  const createNode = vi.fn();
  render(<LocaleProvider initialLocale="zh-CN">
    <VideoRemakeDialog
      workflow={{ workflow_id: "wf", project_id: "pf", workflow_schema_version: 2, canvas_model: "agent_canvas_v1",
        revision: 1, layout_revision: 1, nodes: [], bindings: [], assets: [] }}
      actions={{ createNode, patchNode: vi.fn(), createBinding: vi.fn() }}
      origin={() => ({ x: 0, y: 0 })} onClose={vi.fn()} onDraftReady={vi.fn()} onSubmissionChange={vi.fn()} onGenerate={vi.fn()} />
  </LocaleProvider>);
  fireEvent.change(screen.getByLabelText("上传 · 参考视频"), {
    target: { files: [new File(["clip"], "clip.mp4", { type: "video/mp4" })] },
  });
  upload.finish();
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("尚未设置默认视频模型");
  expect(alert.textContent).toContain("API 空间");
  expect((screen.getByRole("button", { name: "生成视频" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText(/预计调用模型 1 次/);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(createNode).not.toHaveBeenCalled();
});

it.each(["recommended", "my"])("connects one shared %s character image to both video segments", async source => {
  const upload = stubVideoUpload("Long clip", 22);
  sessionStorage.setItem("adcraft:video-remake:wf", JSON.stringify({ selected: { character: {
    source, status: "ready", assetId: "actor", identity: { assetId: "actor", versionId: "actor-v1" },
    displayName: "Actor", mediaType: "image", projectAsset: null,
  } } }));
  vi.spyOn(agentCanvasApi, "remakeClip").mockImplementation(async (_, request) => ({
    workflow_id: "wf", asset: { ...upload.asset, asset_id: "cut-" + request.index, version_id: "v-" + request.index },
  } as Awaited<ReturnType<typeof agentCanvasApi.remakeClip>>));
  let next = 0;
  const createNode = vi.fn(async (input: CanvasNodeCreateRequestV2) => ({
    ...input, node_id: input.source_asset_id ?? "node-" + next++, revision: 1,
    output_asset_version_id: input.source_asset_id === "actor" ? "actor-v1" : null,
  } as CanvasNodeV2));
  const createBinding = vi.fn().mockResolvedValue({ binding_id: "link" });
  const submit = vi.fn();
  render(<VideoRemakeDialog
    workflow={{ workflow_id: "wf", project_id: "pf", workflow_schema_version: 2, canvas_model: "agent_canvas_v1",
      revision: 1, layout_revision: 1, nodes: [], bindings: [], assets: [] }}
    actions={{ createNode, createBinding, patchNode: vi.fn() }} origin={() => ({ x: 0, y: 0 })}
    onClose={vi.fn()} onDraftReady={vi.fn()} onGenerate={submit} onSubmissionChange={vi.fn()} />);
  chooseVideo();
  upload.finish();
  fireEvent.click(await screen.findByRole("button", { name: "Generate segments" }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const actors = createNode.mock.calls.filter(([node]) => node.source_asset_id === "actor");
  expect(actors).toHaveLength(1);
  expect(actors[0][0].structured_content).toMatchObject({ remake_reference_role: "character" });
  const links = createBinding.mock.calls.map(([input]) => input).filter(input => input.input_role === "image_reference");
  expect(links.map(link => link.target_node_id)).toEqual(submit.mock.calls[0][1].nodes.map((n: CanvasNodeV2) => n.node_id));
  for (const link of links) expect(link).toMatchObject({
    source: { kind: "node_output", source_node_id: "actor" }, order: 2, label: "Character image",
  });
});

it.each(["actor-v2", null])("does not submit when the selected library version cannot be confirmed (%s)", async version => {
  sessionStorage.setItem("adcraft:video-remake:wf", JSON.stringify({ selected: { character: {
    source: "recommended", status: "ready", assetId: "actor", identity: { assetId: "actor", versionId: "actor-v1" },
    displayName: "Actor", mediaType: "image", projectAsset: null,
  } } }));
  const createNode = vi.fn(async (input: CanvasNodeCreateRequestV2) => ({
    ...input, node_id: input.source_asset_id ?? "video", output_asset_version_id: version,
  } as CanvasNodeV2));
  const createBinding = vi.fn();
  const submit = vi.fn();
  render(<VideoRemakeDialog
    workflow={{ workflow_id: "wf", project_id: "pf", workflow_schema_version: 2, canvas_model: "agent_canvas_v1",
      revision: 1, layout_revision: 1, nodes: [], bindings: [], assets: [] }}
    actions={{ createNode, createBinding, patchNode: vi.fn() }} origin={() => ({ x: 0, y: 0 })}
    onClose={vi.fn()} onDraftReady={vi.fn()} onGenerate={submit} onSubmissionChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Generate video" }));
  expect((await screen.findByRole("alert")).textContent).toContain("This reference version changed");
  expect(createBinding).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("cuts real references, connects segments in order and reuses the batch after a run submission error", async () => {
  const upload = stubVideoUpload("Long clip", 29.51263);
  const cut = vi.spyOn(agentCanvasApi, "remakeClip").mockImplementation(async (_, request) => ({
    workflow_id: "wf", asset: { ...upload.asset, asset_id: "cut-" + request.index, version_id: "v-" + request.index },
  } as Awaited<ReturnType<typeof agentCanvasApi.remakeClip>>));
  const submit = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(undefined);
  const onSubmissionChange = vi.fn();
  let nextId = 0;
  const createNode = vi.fn(async (req: CanvasNodeCreateRequestV2) => ({
    ...req, node_id: "n" + nextId++, status: "draft", revision: 1,
  } as CanvasNodeV2));
  const createBinding = vi.fn().mockResolvedValue({ binding_id: "link" });
  const patchNode = vi.fn(async (nodeId, patch, options) => options.onSaved({ ...patch, node_id: nodeId, revision: 3 }));
  render(<VideoRemakeDialog
    workflow={{ workflow_id: "wf", project_id: "pf", workflow_schema_version: 2, canvas_model: "agent_canvas_v1",
      revision: 1, layout_revision: 1, nodes: [], bindings: [], assets: [] }}
    actions={{ createNode, createBinding, patchNode }} origin={() => ({ x: 0, y: 0 })}
    onClose={vi.fn()} onDraftReady={vi.fn()} onGenerate={submit} onSubmissionChange={onSubmissionChange} />);
  chooseVideo();
  upload.finish();
  const generate = await screen.findByRole("button", { name: "Generate segments" });
  expect(cut).not.toHaveBeenCalled();
  fireEvent.click(generate);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect((await screen.findByRole("alert")).textContent).toBe("Offline");
  expect(cut.mock.calls.map(([, r]) => r.index)).toEqual([0, 1]);
  expect(createNode.mock.calls.map(([node]) => node.source_asset_id).filter(Boolean)).toEqual(["cut-0", "cut-1"]);
  expect(createNode.mock.calls.at(-1)?.[0]).toMatchObject({
    node_type: "editing", structured_content: { manifest: { output: { aspect_ratio: "9:16", resolution: "720x1280" } } },
  });
  expect(patchNode.mock.calls.map(([, patch]) => patch.parameters)).toEqual(Array(2).fill({
    duration_seconds: 15, aspect_ratio: "9:16", generate_audio: true,
  }));
  const [editor, batch] = submit.mock.calls[0];
  expect(batch.nodes.map((n: CanvasNodeV2) => n.revision)).toEqual([3, 3]);
  const links = createBinding.mock.calls.map(([b]) => b).filter(b => b.target_node_id === editor.node_id);
  expect(links.map(b => b.source.source_node_id)).toEqual(batch.nodes.map((n: CanvasNodeV2) => n.node_id));
  expect(links.map(b => b.metadata.remake_duration_seconds)).toEqual([15, expect.closeTo(14.51263, 6)]);
  fireEvent.click(screen.getByRole("button", { name: "Generate segments" }));
  await waitFor(() => expect(onSubmissionChange).toHaveBeenLastCalledWith("submitted"));
  expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
  expect(createNode).toHaveBeenCalledTimes(5);
  expect(createBinding).toHaveBeenCalledTimes(4);
  expect(cut).toHaveBeenCalledTimes(2);
  expect(patchNode).toHaveBeenCalledTimes(2);
});

it("clears failed video progress and starts a new upload when the same file is selected again", async () => {
  const upload = stubVideoUpload("Retried clip");
  openRemake();
  chooseVideo();
  upload.progress(80);
  upload.fail();
  expect((await screen.findByRole("alert")).textContent).toBe("Reference upload failed.");
  expect(screen.queryByRole("progressbar")).toBeNull();
  chooseVideo();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("0");
  upload.finish();
  await screen.findByText("Retried clip");
});

it("keeps file-picker cancellation inside the input and restores the project draft on reopen", async () => {
  const onClose = vi.fn();
  const upload = stubVideoUpload("My clip");
  const view = openRemake("first", onClose);
  chooseVideo();
  upload.finish();
  await screen.findByText("My clip");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep the cut" } });
  fireEvent(screen.getByLabelText("Upload · Reference video"), new Event("cancel", { bubbles: true }));
  expect(onClose).not.toHaveBeenCalled();
  fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  expect(onClose).toHaveBeenCalledOnce();
  view.unmount();
  const reopened = openRemake("first");
  expect(screen.getByText("My clip")).toBeTruthy();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep the cut");
  reopened.unmount();
  openRemake("second");
  expect(screen.queryByText("My clip")).toBeNull();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
});

it("keeps the remake draft when admission is refused after a project change", async () => {
  const onSubmissionChange = vi.fn();
  const createNode = vi.fn().mockResolvedValue({ node_id: "v", node_type: "video", status: "draft" });
  const view = render(<VideoRemakeDialog
    workflow={{ workflow_id: "wf", project_id: "pf", workflow_schema_version: 2, canvas_model: "agent_canvas_v1",
      revision: 1, layout_revision: 1, nodes: [], bindings: [], assets: [] }}
    actions={{ createNode, patchNode: vi.fn(), createBinding: vi.fn() }}
    origin={() => ({ x: 0, y: 0 })} onClose={vi.fn()} onDraftReady={vi.fn()}
    onGenerate={vi.fn().mockResolvedValue("refused")} onSubmissionChange={onSubmissionChange} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep the cut" } });
  fireEvent.click(screen.getByRole("button", { name: "Generate video" }));
  await waitFor(() => expect(onSubmissionChange).toHaveBeenCalledTimes(2));
  view.unmount();
  openRemake();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep the cut");
  expect(onSubmissionChange).toHaveBeenLastCalledWith("refused");
});

it("closes immediately, continues creating the video, and restores the same draft if submission fails", async () => {
  const node = { node_id: "target", node_type: "video", status: "draft" } as CanvasNodeV2;
  let finishCreating!: (value: CanvasNodeV2) => void;
  const createNode = vi.fn(() => new Promise<CanvasNodeV2>(resolve => { finishCreating = resolve; }));
  const submit = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(undefined);
  const onSubmissionChange = vi.fn();
  render(<VideoRemakeDialog
    workflow={{ workflow_id: "wf", project_id: "pf", workflow_schema_version: 2, canvas_model: "agent_canvas_v1",
      revision: 1, layout_revision: 1, nodes: [], bindings: [], assets: [] }}
    actions={{ createNode, patchNode: vi.fn(), createBinding: vi.fn() }}
    origin={() => ({ x: 0, y: 0 })} onClose={vi.fn()} onDraftReady={vi.fn()} onGenerate={submit}
    onSubmissionChange={onSubmissionChange} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep the cut" } });
  const generate = screen.getByRole("button", { name: "Generate video" });
  fireEvent.click(generate);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(onSubmissionChange).toHaveBeenCalledWith("pending");
  expect(submit).not.toHaveBeenCalled();
  await act(async () => finishCreating(node));
  expect(screen.getByRole("alert").textContent).toBe("Offline");
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep the cut");
  expect(onSubmissionChange).toHaveBeenLastCalledWith("failed");
  fireEvent.click(screen.getByRole("button", { name: "Generate video" }));
  await waitFor(() => expect(onSubmissionChange).toHaveBeenLastCalledWith("submitted"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(createNode).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit).toHaveBeenLastCalledWith(node);
});

it("turns a video alone into an editable script and a connected draft without submitting a video run", async () => {
  const analyze = vi.spyOn(agentCanvasApi, "analyzeRemakeScript").mockResolvedValue({
    content: "0–14s  Show the product.", duration_seconds: 14, source_start_seconds: 18, aspect_ratio: "16:9",
  });
  const onGenerate = vi.fn();
  const onDraftReady = vi.fn();
  const createNode = vi.fn(async (request: CanvasNodeCreateRequestV2) =>
    ({ ...request, node_id: request.node_type, status: "draft" } as CanvasNodeV2));
  const createBinding = vi.fn().mockResolvedValue({ binding_id: "link" });
  const upload = stubVideoUpload("Uploaded clip");
  try {
    render(<VideoRemakeDialog
      workflow={{ workflow_id: "wf", project_id: "pf", workflow_schema_version: 2, canvas_model: "agent_canvas_v1",
        revision: 1, layout_revision: 1, nodes: [], bindings: [], assets: [] }}
      actions={{ createNode, createBinding, patchNode: vi.fn() }}
      origin={() => ({ x: 0, y: 0 })} onClose={vi.fn()} onDraftReady={onDraftReady} onSubmissionChange={vi.fn()} onGenerate={onGenerate} />);
    fireEvent.click(screen.getByRole("button", { name: "Script remake" }));
    expect((screen.getByRole("button", { name: "Break down into script" }) as HTMLButtonElement).disabled).toBe(true);
    chooseVideo();
    upload.finish();
    await screen.findByText("Uploaded clip");
    fireEvent.click(screen.getByRole("button", { name: "Break down into script" }));
    await waitFor(() => expect(onDraftReady).toHaveBeenCalledOnce());
    expect(analyze).toHaveBeenCalledWith("wf", expect.objectContaining({ asset_id: "clip", version_id: "v1", segment: "ending", images: [] }));
    expect(createNode.mock.calls.map(([node]) => node.node_type)).toEqual(["script", "video"]);
    expect(createNode.mock.calls[0][0].structured_content?.content).toBe("0–14s  Show the product.");
    expect(createBinding).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      input_role: "text_context", source: { kind: "node_output", source_node_id: "script" }, target_node_id: "video",
    }));
    expect(onGenerate).not.toHaveBeenCalled();
  } finally {
    analyze.mockRestore();
  }
});
