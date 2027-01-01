import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UploadProgressHost } from "../../../components/UploadProgress.tsx";
import { LocaleProvider } from "../../../i18n/locale.tsx";
import type { ProjectAssetSummaryV2 } from "../../../types-v2.ts";
import { AgentAssetBrowser } from "./AgentAssetBrowser.tsx";

const fixture = vi.hoisted(() => ({
  listAgentCanvasProjectAssets: vi.fn(),
  listAgentCanvasMyAssets: vi.fn(),
  listAgentCanvasRecommendedAssets: vi.fn(),
  uploadAgentCanvasAsset: vi.fn(),
}));

vi.mock("../../../api/v2Client.ts", () => ({
  v2Api: fixture,
}));

function projectAsset(
  assetId: string,
  mediaType: "image" | "video" | "audio",
): ProjectAssetSummaryV2 {
  return {
    asset_id: assetId,
    media_type: mediaType,
    source_type: "upload",
    display_name: `${mediaType} ${assetId}`,
    mime_type: mediaType === "image" ? "image/png" : `${mediaType}/mp4`,
    status: "ready",
    preview_url: mediaType === "image" ? `/media/${assetId}.png` : null,
    media_url: `/media/${assetId}`,
    width: mediaType === "audio" ? null : 1280,
    height: mediaType === "audio" ? null : 720,
    duration_seconds: mediaType === "image" ? null : 9,
    checksum: `${assetId}-checksum`,
  };
}

function libraryAsset(scope: "my" | "recommended", entityId: string) {
  return {
    entity_id: entityId,
    scope,
    entity_type: "character",
    library_category: "characters",
    display_name: `${scope} ${entityId}`,
    tags: ["portrait"],
    is_favorite: false,
    member_count: 1,
    preview_url: `/library/${entityId}.png`,
    preview_member: {
      member_id: `${entityId}-member`,
      semantic_type: "reference",
      asset_id: `${entityId}-asset`,
      version_id: `${entityId}-version`,
      media_type: "image",
      thumbnail_url: `/library/${entityId}.png`,
    },
  };
}

describe("AgentAssetBrowser", () => {
  it("uses a solid monochrome surface and stable focus/scroll styling", () => {
    const css = readFileSync(resolve(process.cwd(), "src/features/agent-canvas/assets/AgentAssetBrowser.css"), "utf8");
    expect(css).not.toMatch(/var\(--accent|color-mix|backdrop-filter|translateY/);
    expect(css).toContain("background: #202020;");
    expect(css).toContain("flex-direction: column;");
    expect(css).toContain("outline: 2px solid #f5f5f5;");
    expect(css).toContain("input:disabled + span");
    expect(css).toContain("grid-template-columns: repeat(auto-fill, minmax(min(150px, 100%), 1fr));");
  });

  beforeEach(() => {
    fixture.listAgentCanvasProjectAssets.mockReset();
    fixture.listAgentCanvasMyAssets.mockReset();
    fixture.listAgentCanvasRecommendedAssets.mockReset();
    fixture.uploadAgentCanvasAsset.mockReset();
    fixture.listAgentCanvasProjectAssets.mockResolvedValue({
      workflow_id: "workflow-1",
      assets: [
        projectAsset("image-a", "image"),
        projectAsset("image-b", "image"),
        projectAsset("video-a", "video"),
        projectAsset("audio-a", "audio"),
      ],
    });
    fixture.listAgentCanvasMyAssets.mockResolvedValue({
      items: [libraryAsset("my", "portrait")],
    });
    fixture.listAgentCanvasRecommendedAssets.mockResolvedValue({
      items: [libraryAsset("recommended", "scene")],
    });
  });

  afterEach(() => cleanup());

  it.each([
    ["image", "晨光", "图片"],
    ["video", "第二镜", "视频"],
    ["audio", "解说", "音频"],
  ] as const)("localizes the %s card, tooltip and source action without changing the media selection", async (media, name, label) => {
    fixture.listAgentCanvasProjectAssets.mockResolvedValue({
      assets: [{ ...projectAsset("one", media), display_name: name }],
    });
    const add = vi.fn();
    render(<LocaleProvider initialLocale="zh-CN">
      <AgentAssetBrowser workflowId="workflow-1" onAddReferences={vi.fn()} onCreateReadySourceNode={add} />
    </LocaleProvider>);
    const card = within(await screen.findByRole("article"));
    expect(card.getByText(label)).toBeTruthy();
    expect(card.getByTitle(label)).toBeTruthy();
    const action = card.getByRole("button", { name: `从${name}创建就绪的${label}节点` });
    expect(action.textContent).toBe(`添加${label}节点`);
    await act(async () => fireEvent.click(action));
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ displayName: name, mediaType: media }));
  });

  it.each([
    ["zh-CN", "黄昏 预览"],
    ["en-US", "黄昏 preview"],
  ] as const)("uses the asset name and a localized preview label in %s", async (locale, preview) => {
    fixture.listAgentCanvasProjectAssets.mockResolvedValue({
      assets: [{ ...projectAsset("one", "video"), display_name: "黄昏" }],
    });
    render(<LocaleProvider initialLocale={locale}>
      <AgentAssetBrowser workflowId="workflow-1" onAddReferences={vi.fn()} onCreateReadySourceNode={vi.fn()} />
    </LocaleProvider>);
    const card = within(await screen.findByRole("article"));
    expect(card.getByLabelText(preview).tagName).toBe("VIDEO");
  });

  it("keeps a legacy source node ID out of the project card and its accessible names", async () => {
    const id = `node_${"a".repeat(32)}`;
    fixture.listAgentCanvasProjectAssets.mockResolvedValue({
      assets: [{ ...projectAsset("one", "video"), display_name: id, source_node_id: id }],
    });
    render(<LocaleProvider initialLocale="zh-CN">
      <AgentAssetBrowser workflowId="workflow-1" onAddReferences={vi.fn()} onCreateReadySourceNode={vi.fn()} />
    </LocaleProvider>);
    const card = await screen.findByRole("article");
    expect(card.textContent).not.toContain(id);
    expect(within(card).getByLabelText("视频 预览")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "从视频创建就绪的视频节点" })).toBeTruthy();
  });

  it("copies selected files before resetting the native upload input", async () => {
    fixture.uploadAgentCanvasAsset.mockResolvedValue({ workflow_id: "workflow-1", asset: projectAsset("uploaded", "image") });
    render(<AgentAssetBrowser workflowId="workflow-1" onAddReferences={vi.fn()} onCreateReadySourceNode={vi.fn()} />);
    await screen.findByText("image image-a");
    const input = screen.getByLabelText("Upload project media") as HTMLInputElement;
    const file = new File(["image"], "reference.png", { type: "image/png" });
    const liveFiles = [file];
    Object.defineProperty(input, "files", { configurable: true, value: liveFiles });
    Object.defineProperty(input, "value", { configurable: true, set: () => { liveFiles.length = 0; } });
    fireEvent.change(input);
    await waitFor(() => expect(fixture.uploadAgentCanvasAsset).toHaveBeenCalledTimes(1));
    expect(fixture.uploadAgentCanvasAsset.mock.calls[0][1].get("file")).toBe(file);
  });

  it("tracks the current file in a batch, ignores old progress and clears a failed upload before retry", async () => {
    const photo = new File(["photo"], "cover.png", { type: "image/png" });
    const audio = new File(["music"], "music.wav", { type: "audio/wav" });
    let finishPhoto!: () => void;
    let failAudio!: () => void;
    let finishRetry!: () => void;
    fixture.uploadAgentCanvasAsset
      .mockImplementationOnce(() => new Promise(resolve => {
        finishPhoto = () => resolve({ asset: projectAsset("cover", "image") });
      }))
      .mockImplementationOnce(() => new Promise((_, reject) => {
        failAudio = () => reject(new Error("Upload interrupted"));
      }))
      .mockImplementationOnce(() => new Promise(resolve => {
        finishRetry = () => resolve({ asset: projectAsset("music", "audio") });
      }));
    render(<>
      <UploadProgressHost />
      <AgentAssetBrowser workflowId="workflow-1" onAddReferences={vi.fn()} onCreateReadySourceNode={vi.fn()} />
    </>);
    await screen.findByText("image image-a");
    const input = screen.getByLabelText("Upload project media");
    fireEvent.change(input, { target: { files: [photo, audio] } });
    const photoProgress = fixture.uploadAgentCanvasAsset.mock.calls[0][3];
    act(() => photoProgress(45));
    expect(screen.getByText("Uploading 1 of 2")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: photo.name }).getAttribute("aria-valuenow")).toBe("45");
    await act(async () => finishPhoto());
    act(() => photoProgress(100));
    expect(screen.getByText("Uploading 2 of 2")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: audio.name }).getAttribute("aria-valuenow")).toBe("0");
    await act(async () => failAudio());
    expect(screen.getByText("Upload interrupted")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    fireEvent.change(input, { target: { files: [audio] } });
    expect(screen.getByRole("progressbar", { name: audio.name }).getAttribute("aria-valuenow")).toBe("0");
    await act(async () => finishRetry());
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText("Upload interrupted")).toBeNull();
  });

  it("offers three scopes, project media filters, search, and project-only upload", async () => {
    render(
      <AgentAssetBrowser
        workflowId="workflow-1"
        onAddReferences={vi.fn()}
        onCreateReadySourceNode={vi.fn()}
      />,
    );
    await screen.findByText("image image-a");

    expect(screen.getByRole("tab", { name: "Project Assets" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "My Assets" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Recommended" })).toBeTruthy();
    expect(screen.getByLabelText("Upload project media").getAttribute("accept"))
      .toBe("image/*,video/*,audio/*");

    fireEvent.click(screen.getByRole("button", { name: "Videos" }));
    expect(screen.getByText("video video-a")).toBeTruthy();
    expect(screen.queryByText("image image-a")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "All media" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search assets" }), {
      target: { value: "audio-a" },
    });
    expect(screen.getByText("audio audio-a")).toBeTruthy();
    expect(screen.queryByText("video video-a")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "My Assets" }));
    await screen.findByText("my portrait");
    expect(screen.queryByLabelText("Upload project media")).toBeNull();
    expect(screen.getByText("Images only")).toBeTruthy();
  });

  it("adds multiple image references with stable identities and does not generate", async () => {
    const onAddReferences = vi.fn().mockResolvedValue(undefined);
    render(
      <AgentAssetBrowser
        workflowId="workflow-1"
        onAddReferences={onAddReferences}
        onCreateReadySourceNode={vi.fn()}
      />,
    );
    await screen.findByText("image image-a");

    fireEvent.click(within(screen.getByTestId("agent-asset-project:image-a")).getByRole("checkbox"));
    fireEvent.click(within(screen.getByTestId("agent-asset-project:image-b")).getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Add 2 references" }));

    await waitFor(() => expect(onAddReferences).toHaveBeenCalledOnce());
    expect(onAddReferences).toHaveBeenCalledWith([
      {
        source: "project",
        assetId: "image-a",
        entityId: null,
        versionId: null,
        mediaType: "image",
        displayName: "image image-a",
      },
      {
        source: "project",
        assetId: "image-b",
        entityId: null,
        versionId: null,
        mediaType: "image",
        displayName: "image image-b",
      },
    ]);
    expect(fixture).not.toHaveProperty("generate");
  });

  it("passes My and Recommended stable asset identities without blobs or base64", async () => {
    const onAddReferences = vi.fn().mockResolvedValue(undefined);
    render(
      <AgentAssetBrowser
        workflowId="workflow-1"
        onAddReferences={onAddReferences}
        onCreateReadySourceNode={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Recommended" }));
    await screen.findByText("recommended scene");
    fireEvent.click(screen.getByRole("checkbox", { name: "Select recommended scene" }));
    fireEvent.click(screen.getByRole("button", { name: "Add 1 reference" }));

    await waitFor(() => expect(onAddReferences).toHaveBeenCalledOnce());
    const selection = onAddReferences.mock.calls[0]?.[0]?.[0];
    expect(selection).toEqual({
      source: "recommended",
      assetId: "scene-asset",
      entityId: "scene",
      versionId: "scene-version",
      mediaType: "image",
      displayName: "recommended scene",
    });
    expect(JSON.stringify(selection)).not.toMatch(/base64|data:/i);
  });

  it("creates Ready source-backed nodes from project media and library images", async () => {
    const onCreateReadySourceNode = vi.fn().mockResolvedValue(undefined);
    render(
      <AgentAssetBrowser
        workflowId="workflow-1"
        onAddReferences={vi.fn()}
        onCreateReadySourceNode={onCreateReadySourceNode}
      />,
    );
    await screen.findByText("video video-a");

    fireEvent.click(screen.getByRole("button", { name: "Create Ready image node from image image-a" }));
    fireEvent.click(screen.getByRole("button", { name: "Create Ready video node from video video-a" }));
    fireEvent.click(screen.getByRole("button", { name: "Create Ready audio node from audio audio-a" }));
    fireEvent.click(screen.getByRole("tab", { name: "Recommended" }));
    await screen.findByText("recommended scene");
    fireEvent.click(screen.getByRole("button", { name: "Create Ready image node from recommended scene" }));

    await waitFor(() => expect(onCreateReadySourceNode).toHaveBeenCalledTimes(4));
    expect(onCreateReadySourceNode.mock.calls.map((call) => call[0])).toEqual([
      expect.objectContaining({
        source: "project",
        assetId: "image-a",
        mediaType: "image",
      }),
      expect.objectContaining({
        source: "project",
        assetId: "video-a",
        mediaType: "video",
      }),
      expect.objectContaining({
        source: "project",
        assetId: "audio-a",
        mediaType: "audio",
      }),
      expect.objectContaining({
        source: "recommended",
        assetId: "scene-asset",
        entityId: "scene",
        versionId: "scene-version",
        mediaType: "image",
      }),
    ]);
  });

  it("shows empty, error, and retry states without leaking the old asset library UI", async () => {
    fixture.listAgentCanvasProjectAssets
      .mockRejectedValueOnce(new Error("Could not load project assets"))
      .mockResolvedValueOnce({ workflow_id: "workflow-1", assets: [] });
    render(
      <AgentAssetBrowser
        workflowId="workflow-1"
        onAddReferences={vi.fn()}
        onCreateReadySourceNode={vi.fn()}
      />,
    );

    expect((await screen.findByRole("alert")).textContent).toContain("Could not load project assets");
    fireEvent.click(screen.getByRole("button", { name: "Retry loading assets" }));

    expect(await screen.findByText("No project assets yet")).toBeTruthy();
    expect(screen.queryByText(/Slot|Asset Library/i)).toBeNull();
  });
});
