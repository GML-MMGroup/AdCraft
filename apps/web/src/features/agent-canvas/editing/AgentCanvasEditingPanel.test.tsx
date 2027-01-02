import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentCanvasEditingPanel } from "./AgentCanvasEditingPanel.tsx";
import { editingFixture } from "./cutia/fixtures.test-support.ts";
import { CUTIA_CHANNEL } from "./cutia/protocol.ts";
import { CUTIA_PROJECT_KEY, snapshotKey } from "./cutia/project.ts";
import { agentCanvasApi, V2ApiError } from "../../../api/agentCanvasApi.ts";
import { CodexCanvasContext, emptyCodexCanvas } from "../codex/context.ts";
import { LocaleProvider } from "../../../i18n/locale.tsx";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });
function setup(fixture = editingFixture(), isCodex = false, zh = false) {
  const patchNode = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();
  const refresh = vi.fn();
  const onAddRenderedAssetToCanvas = vi.fn().mockResolvedValue(undefined);
  const read = vi.spyOn(agentCanvasApi, "agentCanvasNode").mockResolvedValue(fixture.node);
  const view = (node = fixture.node) => <LocaleProvider initialLocale={zh ? "zh-CN" : "en-US"}>
    <CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex }}>
      <AgentCanvasEditingPanel {...fixture} node={node} patchNode={patchNode} onClose={onClose}
        onRevisionConflict={refresh} onAddRenderedAssetToCanvas={onAddRenderedAssetToCanvas} />
    </CodexCanvasContext.Provider>
  </LocaleProvider>;
  const { rerender } = render(view());
  return { ...fixture, patchNode, onClose, onAddRenderedAssetToCanvas, ...editorFrame(zh), read, refresh,
    update: (node: typeof fixture.node) => rerender(view(node)) };
}

function editorFrame(zh = false) {
  const frame = screen.getByTitle(zh ? "剪辑工作台" : "Editing studio") as HTMLIFrameElement;
  const session = decodeURIComponent(new URL(frame.src).hash.slice(1));
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  const send = async (type: string, payload = {}, overrides = {}) => act(async () => {
    window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: window.location.origin, data: { channel: CUTIA_CHANNEL, session, type, ...payload }, ...overrides }));
  });
  return { frame, session, post, send };
}

describe("Cutia editing host", () => {
  it("translates the default editing title but keeps a custom title", () => {
    const fixture = editingFixture();
    fixture.node.title = "Editing";
    const { update } = setup(fixture, false, true);
    expect(screen.getByText("剪辑").tagName).toBe("STRONG");
    update({ ...fixture.node, title: "Ad 1" });
    expect(screen.getByText("Ad 1").tagName).toBe("STRONG");
  });

  it("identifies missing media in Chinese and allows export once it is unused", async () => {
    const { send, snapshot, patchNode } = setup(editingFixture(), false, true);
    await send("loaded", { missing: ["镜头一"], blocked: true });
    expect(screen.getByRole("alert").textContent).toContain("素材缺失 — 镜头一");
    const render = screen.getByRole("button", { name: "导出视频" });
    expect(render.hasAttribute("disabled")).toBe(true);
    expect(patchNode).not.toHaveBeenCalled();
    snapshot.project.scenes[0].tracks[0].elements = [];
    await send("snapshot", { snapshot, missing: ["镜头一"], blocked: false });
    expect(render.hasAttribute("disabled")).toBe(false);
  });

  it.each(["redo", "copy", "missing URL"])("waits for the selected take before starting Cutia after a %s", async mode => {
    const { workflow, node } = editingFixture();
    const manifest = node.structured_content.manifest as { video_entries: unknown[]; bgm: unknown };
    manifest.bgm = null;
    manifest.video_entries = [{ binding_id: "shot" }];
    workflow.bindings.push({ binding_id: "shot", target_node_id: node.node_id,
      source: { kind: "node_output", source_node_id: "source" } } as typeof workflow.bindings[number]);
    const selected = mode === "redo" ? "v3" : "v2";
    workflow.assets[0].version_id = mode === "redo" ? "v2" : "v3";
    workflow.nodes.push({ ...node, node_id: "source", node_type: "video",
      output_asset_id: "video-1", output_asset_version_id: selected });
    const fresh = structuredClone(workflow);
    Object.assign(fresh.assets[0], { version_id: "v3", duration_seconds: 4 });
    if (mode === "missing URL") Object.assign(fresh.assets[0], { version_id: selected, media_url: null });
    const held = Promise.withResolvers<Awaited<ReturnType<typeof agentCanvasApi.agentCanvasWorkflowWithEtag>>>();
    vi.spyOn(agentCanvasApi, "agentCanvasWorkflowWithEtag").mockReturnValue(held.promise);
    const versions = vi.spyOn(agentCanvasApi, "getNodeVersions").mockResolvedValue({
      workflow_id: workflow.workflow_id, node_id: "source", versions: [{
        version_id: "v2", asset_id: "video-1", content_url: "/api/v2/assets/video-1/content?v=v2",
        media: { mime_type: "video/mp4", duration_seconds: 2, width: 640, height: 360 },
      }],
    } as Awaited<ReturnType<typeof agentCanvasApi.getNodeVersions>>);
    render(<AgentCanvasEditingPanel workflow={workflow} node={node} patchNode={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByTitle("Editing studio")).toBeNull();
    await act(async () => held.resolve({ value: fresh, etag: "new" }));
    const { post, send } = editorFrame();
    await send("ready");
    expect(versions).toHaveBeenCalledTimes(mode === "redo" ? 0 : 1);
    const init = post.mock.calls[0][0].snapshot;
    expect(init.media).toMatchObject([{ versionId: selected, duration: mode === "redo" ? 4 : 2,
      url: "/api/v2/assets/video-1/content?v=" + selected }]);
    expect(init.manifest.clips[0].versionId).toBe(selected);
  });

  it.each([true, false])("opens the cut without a take that cannot be loaded (connected=%s)", async connected => {
    const { workflow, node } = editingFixture();
    workflow.nodes.push({ ...node, node_id: "lost", node_type: "video", output_asset_id: "video-1", output_asset_version_id: "gone" },
      { ...node, node_id: "deleted", node_type: "image", output_asset_id: "no-file", output_asset_version_id: "v1" });
    if (connected) workflow.bindings.push({ binding_id: "shot", target_node_id: node.node_id,
      source: { kind: "node_output", source_node_id: "lost" } } as typeof workflow.bindings[number]);
    vi.spyOn(agentCanvasApi, "agentCanvasWorkflowWithEtag").mockResolvedValue({ value: workflow, etag: "1" });
    const versions = vi.spyOn(agentCanvasApi, "getNodeVersions").mockRejectedValue(new Error("gone"));
    render(<AgentCanvasEditingPanel workflow={workflow} node={node} patchNode={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByTitle("Editing studio")).toBeTruthy();
    expect(versions).toHaveBeenCalledOnce();
    expect(screen.queryAllByText(/source videos are not ready/)).toHaveLength(connected ? 1 : 0);
  });

  it("offers a pinned take of an asset already on the timeline as separate media", async () => {
    const fixture = editingFixture();
    const { workflow, node } = fixture;
    Object.assign(workflow.assets[0], { version_id: "green", source_node_id: "owner" });
    workflow.assets.push({ ...workflow.assets[0], version_id: "red", duration_seconds: 2 });
    workflow.nodes.push(...["green", "red"].map((version, i) => ({ ...node, node_id: i ? "copy" : "owner",
      node_type: "video" as const, title: i ? "My copy" : "New take", output_asset_id: "video-1", output_asset_version_id: version })));
    const { send, post } = setup(fixture, true);
    await send("loaded");
    const option = screen.getByRole("option", { name: "My copy" }) as HTMLOptionElement;
    fireEvent.change(screen.getByLabelText("Add project media"), { target: { value: option.value } });
    expect(post.mock.calls.at(-1)?.[0]).toMatchObject({ type: "import-media",
      media: { versionId: "red", duration: 2, url: "/api/v2/assets/video-1/content?v=red", id: expect.not.stringMatching(/^video-1$/) } });
  });

  it.each([false, true])("keeps a rendered file without uploading over a cut saved in another window (offline=%s)", async offline => {
    const { node, workflow, snapshot, send, read, patchNode, frame, refresh } = setup(editingFixture(), true);
    const held = Promise.withResolvers<void>();
    refresh.mockImplementation(async () => {
      await held.promise;
      workflow.assets[0].version_id = "new";
      if (offline) throw new Error("offline");
    });
    const cut = structuredClone(snapshot);
    cut.project.scenes[0].tracks[0].elements.pop();
    read.mockResolvedValue({ ...node, revision: 2, parameters: { [CUTIA_PROJECT_KEY]: { snapshot: cut, automatic: false } } });
    const upload = vi.spyOn(agentCanvasApi, "uploadAgentCanvasAsset").mockRejectedValue(new Error("unexpected upload"));
    await send("loaded");
    await send("exported", { buffer: new ArrayBuffer(8), snapshotKey: snapshotKey(snapshot) });
    expect(upload).not.toHaveBeenCalled();
    expect(patchNode).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Download exported video" })).toBeTruthy();
    fireEvent.click(screen.getByText("Load newer cut"));
    await act(async () => held.resolve());
    await waitFor(() => expect(frame.isConnected).toBe(false));
    const newer = editorFrame();
    await newer.send("ready");
    expect(newer.post.mock.calls[0][0].snapshot.media[0].versionId).toBe("new");
    expect(screen.getByText("Use the automatic timeline")).toBeTruthy();
    expect(patchNode).not.toHaveBeenCalled();
  });

  it("guards edits, closing and explicit overwrite against intervening saves", async () => {
    const { node, snapshot, send, patchNode, update, read } = setup();
    await send("loaded");
    const other = { ...node, revision: 2, parameters: { [CUTIA_PROJECT_KEY]: { snapshot, automatic: true } } };
    update(other);
    const edit = structuredClone(snapshot);
    edit.project.settings.fps = 24;
    await send("flush", { snapshot: edit, requestId: "edit" });
    await send("flush", { snapshot: edit, requestId: "close" });
    expect(patchNode).not.toHaveBeenCalled();
    const newer = { ...other, revision: 3, parameters: { [CUTIA_PROJECT_KEY]: { snapshot, automatic: false } } };
    read.mockResolvedValue(newer);
    patchNode.mockRejectedValueOnce(new V2ApiError({ status: 412, code: "node_revision_conflict",
      message: "conflict", details: {}, violations: [], suggestedActions: [], payload: null }));
    fireEvent.click(screen.getByText("Keep this cut"));
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(patchNode).toHaveBeenCalledOnce();
    expect(patchNode.mock.calls[0][2].expectedNodeRevision).toBe(2);
    fireEvent.click(screen.getByText("Keep this cut"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(patchNode.mock.calls[1][2].expectedNodeRevision).toBe(3);
    expect(patchNode.mock.calls[1][1].parameters[CUTIA_PROJECT_KEY].snapshot).toEqual(edit);
  });

  it("does not adopt someone else's cut returned just after our write", async () => {
    const { node, snapshot, send, patchNode } = setup();
    await send("loaded");
    const other = { ...node, revision: 3, parameters: { [CUTIA_PROJECT_KEY]: { snapshot, automatic: true } } };
    patchNode.mockImplementationOnce(async (_, _patch, options) => options.onSaved(other));
    const edit = structuredClone(snapshot);
    edit.project.settings.fps = 24;
    await send("flush", { snapshot: edit, requestId: "first" });
    edit.project.settings.fps = 25;
    await send("flush", { snapshot: edit, requestId: "second" });
    expect(patchNode).toHaveBeenCalledOnce();
    expect(screen.getByText("Load newer cut")).toBeTruthy();
  });

  it("accepts a rename and its own previous save before the page catches up", async () => {
    const { node, snapshot, send, patchNode, update } = setup();
    const renamed = { ...node, revision: 5, title: "New name" };
    update(renamed);
    patchNode.mockImplementationOnce(async (_, patch, options) => options.onSaved({ ...renamed, ...patch, revision: 6 }));
    snapshot.project.settings.fps = 24;
    await send("flush", { snapshot, requestId: "first" });
    await send("flush", { snapshot: { ...snapshot, media: [] }, requestId: "next" });
    expect(patchNode.mock.calls.map(call => call[2].expectedNodeRevision)).toEqual([5, 6]);
  });
  it("writes automatic on render, hand edit and undo, ignoring timestamps and viewport changes", async () => {
    const { snapshot, workflow, send, patchNode } = setup(editingFixture(), true);
    const asset = { ...workflow.assets[0], asset_id: "render" };
    vi.spyOn(agentCanvasApi, "uploadAgentCanvasAsset").mockResolvedValue({ workflow_id: "workflow-1", asset, pending_handoff_id: null });
    await send("loaded");
    await send("exported", { buffer: new ArrayBuffer(8), snapshotKey: snapshotKey(snapshot) });
    const lastSaved = () => patchNode.mock.calls.at(-1)![1].parameters[CUTIA_PROJECT_KEY];
    expect(lastSaved().automatic).toBe(true);
    expect(screen.queryByText("Use the automatic timeline")).toBeNull();
    const manual = structuredClone(snapshot);
    Object.assign(manual.project.scenes[0].tracks[0], { muted: true });
    await send("flush", { snapshot: manual, requestId: "edit" });
    expect(lastSaved().automatic).toBe(false);
    expect(screen.getByRole("button", { name: "Use the automatic timeline" })).toBeTruthy();
    Object.assign(snapshot.project.metadata, { updatedAt: new Date(42) });
    Object.assign(snapshot.project, { timelineViewState: { zoomLevel: 4 } });
    await send("flush", { snapshot, requestId: "undo" });
    expect(lastSaved()).toMatchObject({ automatic: true, export: { assetId: "render" } });
    expect(screen.queryByText("Use the automatic timeline")).toBeNull();
  });

  it.each([false, true])("asks before restoring the automatic cut and keeps its earlier render (zh=%s)", async zh => {
    const fixture = editingFixture();
    const { node, snapshot } = fixture;
    const cut = structuredClone(snapshot);
    cut.project.scenes[0].tracks[0].elements.pop();
    const previous = { assetId: "video-1", snapshotKey: snapshotKey(cut), filename: "Hand.mp4" };
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot: cut, export: previous };
    const { frame, patchNode, send } = setup(fixture, true, zh);
    await send("loaded");
    expect(screen.getByText(zh ? "手动剪辑，未核对" : "Hand-made cut, not checked")).toBeTruthy();
    const name = zh ? "恢复自动时间线" : "Use the automatic timeline";
    const restore = screen.getByRole("button", { name });
    const question = () => within(screen.getByRole("dialog", { name: zh ? "恢复自动时间线？" : "Use the automatic timeline?" }));
    fireEvent.click(restore);
    fireEvent.click(question().getByRole("button", { name: zh ? "保留手动剪辑" : "Keep my cut" }));
    expect(patchNode).not.toHaveBeenCalled();
    fireEvent.click(restore);
    fireEvent.click(question().getByRole("button", { name }));
    await waitFor(() => expect(frame.isConnected).toBe(false));
    expect(patchNode).toHaveBeenCalledOnce();
    expect(patchNode.mock.calls[0][1].parameters).toEqual({
      existing: "preserve", [CUTIA_PROJECT_KEY]: { automatic: true, snapshot, export: previous },
    });
    expect(screen.getByText(zh ? "有修改待导出" : "Changes not exported")).toBeTruthy();
    expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.getByRole("button", { name: zh ? "添加到画布" : "Add to Canvas" })).toHaveProperty("disabled", true);
  });

  it.each(["now", "in an earlier version"])("knows its export again after the server sorted the saved fields, made %s", async made => {
    // The server stores JSON with sorted keys.
    const stored = <T,>(value: T): T => (Array.isArray(value) ? value.map(stored) : value && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stored(value[key as keyof T])])) : value) as T;
    const fixture = editingFixture();
    const cut = structuredClone(fixture.snapshot);
    cut.project.scenes[0].tracks[0].elements.pop();
    const { scenes, currentSceneId, settings } = cut.project;
    const key = made === "now" ? snapshotKey(cut) : JSON.stringify({
      scenes: scenes.map(({ id, tracks }) => ({ id, tracks })), currentSceneId, settings,
      media: cut.media.map(({ id, assetId, versionId }) => ({ id, assetId, versionId })),
    });
    fixture.node.parameters[CUTIA_PROJECT_KEY] = stored(JSON.parse(JSON.stringify({
      snapshot: cut, automatic: false, export: { assetId: "video-1", filename: "Hand.mp4", snapshotKey: key },
    })));
    const { send, snapshot } = setup(fixture, true);
    await send("loaded");
    expect(screen.queryByText("Changes not exported")).toBeNull();
    expect(screen.getByRole("button", { name: "Add to Canvas" })).toHaveProperty("disabled", false);
    await send("snapshot", { snapshot: cut });
    expect(screen.queryByText("Changes not exported")).toBeNull();
    await send("snapshot", { snapshot });
    expect(screen.getByText("Changes not exported")).toBeTruthy();
  });

  it("keeps the same edit and iframe on a failed restore, and lets the user try again", async () => {
    const fixture = editingFixture();
    fixture.node.parameters[CUTIA_PROJECT_KEY] = { snapshot: fixture.snapshot };
    const { frame, send, patchNode } = setup(fixture, true);
    await send("loaded");
    patchNode.mockRejectedValueOnce(new Error("offline"));
    const restore = screen.getByRole("button", { name: "Use the automatic timeline" });
    fireEvent.click(restore);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Use the automatic timeline?" }))
      .getByRole("button", { name: "Use the automatic timeline" }));
    expect((await screen.findByRole("alert")).textContent).toContain("offline");
    expect(frame.isConnected).toBe(true);
    fireEvent.click(screen.getByText("Dismiss"));
    expect(restore).toHaveProperty("disabled", false);
  });

  it("never replaces an automatic cut with a hand cut on open and close", async () => {
    const fixture = editingFixture();
    fixture.node.parameters[CUTIA_PROJECT_KEY] = { snapshot: fixture.snapshot, automatic: true };
    const { send, patchNode, post } = setup(fixture, true);
    await send("ready");
    const snapshot = post.mock.calls[0][0].snapshot;
    await send("flush", { snapshot: JSON.parse(JSON.stringify(snapshot)), requestId: "close" });
    expect(patchNode).not.toHaveBeenCalled();
    expect(screen.queryByText("Use the automatic timeline")).toBeNull();
  });

  it("clears the saving indicator when undo cancels a pending save", async () => {
    const { send, patchNode, snapshot } = setup(editingFixture(), true);
    await send("loaded");
    const changed = structuredClone(snapshot);
    changed.project.settings.fps++;
    await send("snapshot", { snapshot: changed });
    expect(screen.getByRole("status").textContent).toBe("Saving changes");
    await send("snapshot", { snapshot });
    expect(screen.getByRole("status").textContent).toBe("Saved");
    expect(patchNode).not.toHaveBeenCalled();
  });

  it("keeps a no-flag render manual when just closing, but records an explicit change then undo", async () => {
    const fixture = editingFixture();
    const { snapshot, node } = fixture;
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot };
    const { send, patchNode } = setup(fixture, true);
    await send("flush", { snapshot });
    expect(patchNode).not.toHaveBeenCalled();
    expect(screen.getByText("Use the automatic timeline")).toBeTruthy();
    const changed = structuredClone(snapshot);
    changed.project.settings.fps++;
    await send("snapshot", { snapshot: changed });
    await send("flush", { snapshot });
    expect(patchNode.mock.calls[0][1].parameters[CUTIA_PROJECT_KEY].automatic).toBe(true);
  });

  it("leaves the editor usable when the recorded export can no longer be looked up", async () => {
    const fixture = editingFixture();
    const { node, snapshot } = fixture;
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot, export: { assetId: "missing", snapshotKey: snapshotKey(snapshot) } };
    const list = vi.spyOn(agentCanvasApi, "listAgentCanvasProjectAssets").mockRejectedValue({ status: 404 });
    const { send } = setup(fixture);
    await send("loaded");
    expect(list).toHaveBeenCalledOnce();
    expect(screen.getByText("Export")).toHaveProperty("disabled", false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Add to Canvas")).toBeNull();
  });

  it.each([false, true])("resolves the saved export by ID outside the workflow selection (stale=%s)", async stale => {
    const fixture = editingFixture();
    const { node, snapshot, workflow } = fixture;
    const asset = { ...workflow.assets[0], asset_id: "render", version_id: "rendered-v1" };
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot, export: { assetId: "render", snapshotKey: stale ? "older" : snapshotKey(snapshot) } };
    const list = vi.spyOn(agentCanvasApi, "listAgentCanvasProjectAssets")
      .mockResolvedValue({ workflow_id: workflow.workflow_id, assets: [...workflow.assets, asset] });
    const download = vi.spyOn(agentCanvasApi, "downloadAgentCanvasAsset").mockRejectedValue(new Error("offline"));
    const { onAddRenderedAssetToCanvas } = setup(fixture);
    await act(async () => {});
    expect(list).toHaveBeenCalledWith(workflow.workflow_id, { signal: expect.any(AbortSignal) });
    const add = screen.getByRole("button", { name: "Add to Canvas" });
    expect(add).toHaveProperty("disabled", stale);
    fireEvent.click(add);
    if (stale) expect(onAddRenderedAssetToCanvas).not.toHaveBeenCalled();
    else expect(onAddRenderedAssetToCanvas).toHaveBeenCalledWith(asset);
    expect(screen.queryByText("Hand-made cut, not checked")).toBeNull();
    expect(screen.queryByText("Use the automatic timeline")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Download exported video" })));
    expect(download).toHaveBeenCalledWith("render");
  });

  it("does not replace a newer render when the old export lookup finishes late", async () => {
    const fixture = editingFixture();
    const { node, snapshot, workflow } = fixture;
    const asset = { ...workflow.assets[0], asset_id: "new" };
    const lookup = Promise.withResolvers<Awaited<ReturnType<typeof agentCanvasApi.listAgentCanvasProjectAssets>>>();
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot, export: { assetId: "old", snapshotKey: snapshotKey(snapshot) } };
    const list = vi.spyOn(agentCanvasApi, "listAgentCanvasProjectAssets").mockReturnValue(lookup.promise);
    vi.spyOn(agentCanvasApi, "uploadAgentCanvasAsset").mockResolvedValue({ workflow_id: "workflow-1", asset, pending_handoff_id: null });
    const { send, onAddRenderedAssetToCanvas } = setup(fixture);
    expect(list).toHaveBeenCalledOnce();
    await send("loaded");
    await send("exported", { buffer: new ArrayBuffer(8), snapshotKey: snapshotKey(snapshot) });
    await act(async () => lookup.resolve({ workflow_id: workflow.workflow_id, assets: [{ ...asset, asset_id: "old" }] }));
    fireEvent.click(screen.getByRole("button", { name: "Add to Canvas" }));
    expect(onAddRenderedAssetToCanvas).toHaveBeenCalledWith(asset);
  });

  it.each([false, true])("shows newly placed clips and saves nothing until an edit (automatic=%s)", async automatic => {
    const fixture = editingFixture();
    const { node, workflow, snapshot } = fixture;
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot, automatic, export: { assetId: "render", snapshotKey: snapshotKey(snapshot) } };
    const manifest = node.structured_content.manifest as { video_entries: unknown[]; manifest_revision: number };
    manifest.manifest_revision++;
    manifest.video_entries.push({ asset_id: "second", timeline_start_seconds: 3, trim_end_seconds: 2 });
    workflow.assets.push({ ...workflow.assets[0], asset_id: "second", display_name: "Second shot", version_id: "s1" });
    const { send, patchNode, post } = setup(fixture);
    expect(screen.getByText("Added Second shot to the timeline.")).toBeTruthy();
    expect(screen.getByText("Changes not exported")).toBeTruthy();
    expect(patchNode).not.toHaveBeenCalled();
    await send("ready");
    const updated = post.mock.calls[0][0].snapshot;
    expect(updated.project.scenes[0].tracks[0].elements).toHaveLength(2);
    await send("flush", { snapshot: { ...updated, manifest: undefined }, requestId: "flush" });
    // Another window may be editing this cut. Opening and closing must not interrupt it.
    expect(patchNode).not.toHaveBeenCalled();
    const edited = structuredClone(updated);
    edited.project.settings.fps = 24;
    await send("flush", { snapshot: edited, requestId: "edited" });
    expect(patchNode).toHaveBeenCalledOnce();
    expect(patchNode.mock.calls[0][1].parameters[CUTIA_PROJECT_KEY].automatic).toBe(false);
    expect(patchNode.mock.calls[0][1].parameters[CUTIA_PROJECT_KEY].snapshot.manifest).toMatchObject({ revision: 3 });
  });

  it("recognizes the same shot in an older hand cut when its line was redrawn", async () => {
    const fixture = editingFixture();
    const { node, workflow, snapshot } = fixture;
    const clip = snapshot.manifest!.clips[0];
    clip.referenceId = "old-line";
    Object.assign(snapshot.project.scenes[0].tracks[0].elements[0],
      { id: "video:old-line", referenceId: "old-line", opacity: 0.7 });
    snapshot.manifest!.timing![0].id = "video:old-line";
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot };
    workflow.nodes.push({ ...node, node_id: "shot", node_type: "video", output_asset_id: clip.assetId });
    workflow.bindings.push({ binding_id: "new-line", target_node_id: node.node_id,
      source: { kind: "node_output", source_node_id: "shot" } } as typeof workflow.bindings[number]);
    const manifest = node.structured_content.manifest as { video_entries: unknown[]; manifest_revision: number };
    manifest.manifest_revision++;
    manifest.video_entries = [{ binding_id: "new-line", trim_start_seconds: 2, trim_end_seconds: 5 }];
    const { send, post } = setup(fixture);
    expect(screen.queryByText(/parts of your saved cut/i)).toBeNull();
    expect(screen.queryByText(/Added .* to the timeline/)).toBeNull();
    await send("ready");
    expect(post.mock.calls[0][0].snapshot.project.scenes[0].tracks[0].elements).toMatchObject([{ opacity: 0.7 }]);
  });

  it("protects a saved split when a shorter take cannot show the right half", async () => {
    const fixture = editingFixture();
    const { node, snapshot, workflow } = fixture;
    const main = snapshot.project.scenes[0].tracks[0];
    if (main.type !== "video") throw new Error("Expected video");
    const left = main.elements[0];
    main.elements.push({ ...left, id: "right", startTime: 1, trimStart: 3, duration: 2, opacity: 0.47 });
    Object.assign(left, { duration: 1, trimEnd: 3 });
    const original = structuredClone(snapshot);
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot, automatic: false };
    const manifest = node.structured_content.manifest as { video_entries: object[]; manifest_revision: number };
    manifest.manifest_revision++;
    Object.assign(manifest.video_entries[0], { trim_end_seconds: 2.5 });
    Object.assign(workflow.assets[0], { version_id: "short", duration_seconds: 2.5 });
    const patchNode = vi.fn();
    const onClose = vi.fn();
    render(<AgentCanvasEditingPanel {...fixture} patchNode={patchNode} onClose={onClose} />);
    expect(screen.queryByTitle("Editing studio")).toBeNull();
    expect(screen.getByText(/parts of your saved cut/i)).toBeTruthy();
    fireEvent.click(screen.getByText("Use the shorter cut"));
    const { post, send } = editorFrame();
    await send("ready");
    await send("loaded");
    const short = post.mock.calls[0][0].snapshot;
    expect(short.project.scenes[0].tracks[0].elements).toHaveLength(1);
    await send("flush", { snapshot: short, requestId: "close" });
    expect(patchNode).not.toHaveBeenCalled();
    cleanup();
    manifest.manifest_revision++;
    Object.assign(manifest.video_entries[0], { trim_end_seconds: 5 });
    Object.assign(workflow.assets[0], { version_id: "restored", duration_seconds: 6 });
    const reopened = setup(fixture);
    await reopened.send("ready");
    expect(reopened.post.mock.calls[0][0].snapshot.project.scenes[0].tracks[0].elements)
      .toEqual(original.project.scenes[0].tracks[0].elements);
  });

  it.each(["manifest", "timing"])("keeps pre-version editor snapshots without %s and exports current until edited", async missing => {
    const fixture = editingFixture();
    const { node, workflow, snapshot } = fixture;
    workflow.assets[0].version_id = "v1";
    if (missing === "manifest") delete snapshot.manifest;
    else delete snapshot.manifest!.timing;
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot, export: { assetId: "video-1", snapshotKey: snapshotKey(snapshot) } };
    const { post, send, patchNode } = setup(fixture);
    expect(screen.queryByText("Changes not exported")).toBeNull();
    await send("ready");
    const updated = post.mock.calls[0][0].snapshot;
    await send("flush", { snapshot: updated, requestId: "flush" });
    expect(screen.queryByText("Changes not exported")).toBeNull();
    expect(patchNode).not.toHaveBeenCalled();
    updated.project.settings.fps = 25;
    await send("snapshot", { snapshot: updated });
    expect(screen.getByText("Changes not exported")).toBeTruthy();
  });

  it("keeps a known source version change visible even without timing", () => {
    const fixture = editingFixture();
    const { node, workflow, snapshot } = fixture;
    delete snapshot.manifest!.timing;
    snapshot.media[0].versionId = "v1";
    workflow.assets[0].version_id = "v2";
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot, export: { assetId: "video-1", snapshotKey: snapshotKey(snapshot) } };
    setup(fixture);
    expect(screen.getByText("Changes not exported")).toBeTruthy();
  });

  it("waits while downloads make progress and clears the inactivity timer once loaded", async () => {
    vi.useFakeTimers();
    const { send } = setup();
    await act(async () => { await vi.advanceTimersByTimeAsync(110_000); });
    await send("loading-media", { loading: "Loading media 2/5 · BGM 75%" });
    await act(async () => { await vi.advanceTimersByTimeAsync(110_000); });
    expect(screen.queryByRole("alert")).toBeNull();
    await send("loaded");
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still reports a stalled editor after no loading activity", async () => {
    vi.useFakeTimers();
    setup();
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(screen.getByRole("alert").textContent).toContain("The editor could not load");
  });

  it("initializes the native editor without writing and rejects other origins, windows and sessions", async () => {
    const { send, post, patchNode, snapshot } = setup();
    await send("ready", {}, { origin: "https://wrong.example" });
    await send("ready", {}, { source: window });
    await send("ready", { session: "old" });
    expect(post).not.toHaveBeenCalled();
    await send("ready");
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "init", snapshot }), window.location.origin);
    await send("loading-media", { loading: "Loading media 1/5 · BGM 35%" });
    expect(screen.getByRole("status").textContent).toBe("Loading media 1/5 · BGM 35%");
    await send("loaded");
    expect(screen.queryByRole("link", { name: "Cutia", exact: true })).toBeNull();
    expect(screen.getByRole("button", { name: "Export", exact: true }).hasAttribute("disabled")).toBe(false);
    expect(patchNode).not.toHaveBeenCalled();
  });

  it.each([[true, "第1镜｜油光"], [false, "General Video"]])("names its media like the canvas does (Codex=%s)", async (isCodex, name) => {
    const fixture = editingFixture();
    fixture.workflow.nodes.push({ ...fixture.node, node_id: "shot-1", node_type: "video", creative_role: "general_video",
      title: "第1镜｜油光", output_asset_id: "video-1", structured_content: {} } as typeof fixture.node);
    const { send, post } = setup(fixture, isCodex);
    await send("ready");
    expect(post.mock.calls[0][0]).toMatchObject({ type: "init", snapshot: { media: [{ assetId: "video-1", name }, { assetId: "bgm-1" }] } });
  });

  it("reopens a failed initialization in a fresh session without saving or losing the project", async () => {
    const { send, frame, session, snapshot, patchNode } = setup();
    await send("error", { error: "BGM: Failed to fetch" });
    expect(screen.getByRole("alert").textContent).toContain("BGM: Failed to fetch");
    fireEvent.click(screen.getByRole("button", { name: "Retry loading" }));
    const nextFrame = screen.getByTitle("Editing studio") as HTMLIFrameElement;
    const nextSession = decodeURIComponent(new URL(nextFrame.src).hash.slice(1));
    expect(nextFrame).not.toBe(frame);
    expect(nextSession).not.toBe(session);
    expect(screen.queryByRole("alert")).toBeNull();
    const nextPost = vi.spyOn(nextFrame.contentWindow!, "postMessage");
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", { source: nextFrame.contentWindow, origin: window.location.origin,
        data: { channel: CUTIA_CHANNEL, session: nextSession, type: "ready" } }));
    });
    expect(nextPost).toHaveBeenCalledWith(expect.objectContaining({ type: "init", snapshot }), window.location.origin);
    expect(patchNode).not.toHaveBeenCalled();
  });

  it("flushes the newest native project into parameters while preserving unrelated values", async () => {
    const { snapshot, send, patchNode, post } = setup();
    snapshot.project.settings.fps = 24;
    await send("flush", { snapshot, requestId: "flush-1" });
    expect(patchNode).toHaveBeenCalledWith("editing-1", { parameters: { existing: "preserve", [CUTIA_PROJECT_KEY]: { snapshot, automatic: false } } }, expect.objectContaining({ expectedNodeRevision: 1, conflictHandling: "caller" }));
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "response", requestId: "flush-1", error: undefined }), window.location.origin);
  });

  it("does not close until the child confirms its save completed", async () => {
    const { send, onClose, post } = setup();
    await send("loaded");
    fireEvent.click(screen.getByRole("button", { name: "Close editor" }));
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "close" }), window.location.origin);
    expect(onClose).not.toHaveBeenCalled();
    await send("closed");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("retains unsaved edits on failure and retries the failed write", async () => {
    const { snapshot, send, patchNode, onClose } = setup();
    await send("loaded");
    patchNode.mockRejectedValueOnce(new Error("offline"));
    snapshot.project.settings.fps = 24;
    await send("flush", { snapshot, requestId: "failed" });
    expect(screen.getByRole("alert").textContent).toContain("offline");
    expect(screen.getByRole("status").textContent).not.toBe("Saved");
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry saving" }));
    await waitFor(() => expect(patchNode).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("uploads a rendered file, persists the export and invalidates it after another edit", async () => {
    const { snapshot, workflow, send, patchNode, onAddRenderedAssetToCanvas } = setup();
    const asset = { ...workflow.assets[0], asset_id: "rendered-film" };
    vi.spyOn(agentCanvasApi, "uploadAgentCanvasAsset").mockResolvedValue({ workflow_id: "workflow-1", asset, pending_handoff_id: null });
    await send("loaded");
    await send("exported", { buffer: new ArrayBuffer(16), filename: "Film.webm", mimeType: "video/webm", snapshotKey: snapshotKey(snapshot), requestId: "render" });
    await waitFor(() => expect(patchNode).toHaveBeenCalledWith("editing-1", expect.objectContaining({ parameters: expect.objectContaining({ [CUTIA_PROJECT_KEY]: expect.objectContaining({ export: expect.objectContaining({ assetId: "rendered-film" }) }) }) }), expect.objectContaining({ expectedNodeRevision: 1 })));
    fireEvent.click(screen.getByRole("button", { name: "Add to Canvas" }));
    await waitFor(() => expect(onAddRenderedAssetToCanvas).toHaveBeenCalledWith(asset));
    snapshot.project.settings.fps = 24;
    await send("snapshot", { snapshot });
    expect(screen.getByRole("button", { name: "Add to Canvas" }).hasAttribute("disabled")).toBe(true);
  });

  it("keeps a render downloadable and retries upload without rendering it again", async () => {
    const { snapshot, workflow, send } = setup();
    const upload = vi.spyOn(agentCanvasApi, "uploadAgentCanvasAsset").mockRejectedValueOnce(new Error("upload offline")).mockResolvedValue({ workflow_id: "workflow-1", asset: workflow.assets[0], pending_handoff_id: null });
    await send("loaded");
    await send("exported", { buffer: new ArrayBuffer(16), filename: "Film.webm", snapshotKey: snapshotKey(snapshot), requestId: "render" });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("upload offline"));
    expect(screen.getByRole("button", { name: "Download exported video" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry upload" }));
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    expect(upload.mock.calls[0][2]).toBe(upload.mock.calls[1][2]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Add to Canvas" }).hasAttribute("disabled")).toBe(false));
  });

  it("does not overwrite malformed saved projects", () => {
    const { node, workflow } = editingFixture();
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot: { schemaVersion: 99 } };
    const patchNode = vi.fn();
    render(<AgentCanvasEditingPanel node={node} workflow={workflow} patchNode={patchNode} onClose={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toContain("saved editing project");
    expect(screen.queryByTitle("Editing studio")).toBeNull();
    expect(patchNode).not.toHaveBeenCalled();
  });
});
