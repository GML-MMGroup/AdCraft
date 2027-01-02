import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocaleProvider, type AppLocale } from "../../../i18n/locale.tsx";
import type { AgentCanvasWorkflowV2, CanvasBindingV2, CanvasNodeV2, ProjectAssetSummaryV2 } from "../../../types-v2.ts";
import { AgentCanvasNodeCard } from "../canvas/AgentCanvasNode.tsx";
import { CodexNodeBadge } from "./CodexNodeBadge.tsx";
import { CodexNodeDetails } from "./CodexNodeDetails.tsx";
import { cancelCodexTask, getCodexTask, getNodeVersions, restoreNodeVersion, setNodeExecutor } from "./api.ts";
import { CodexCanvasContext, emptyCodexCanvas, type CodexCanvas } from "./context.ts";
import claim from "./fixtures/claim.json";
import project from "./fixtures/project-state.json";
import versions from "./fixtures/versions.json";
import { connectedInputs, versionInputs } from "./nodeInputs.ts";
import {
  normalizeCodexProjectStateV1, normalizeCodexTaskV1, normalizeNodeVersionListV1,
  type CodexNodeStateV1, type CodexTaskStatusV1,
} from "./wire.ts";

vi.mock("./api.ts", () => ({
  getCodexTask: vi.fn(), getNodeVersions: vi.fn(), restoreNodeVersion: vi.fn(),
  setNodeExecutor: vi.fn(), cancelCodexTask: vi.fn(),
  getFilm: vi.fn(), assembleFilm: vi.fn(),
}));

const state = normalizeCodexProjectStateV1(project);
const [, completed, claimed, waiting, queued, blocked, failed] = state.nodes;
const history = normalizeNodeVersionListV1(versions);
const full = normalizeCodexTaskV1(claim.task);

function nodeFor(entry: CodexNodeStateV1, output?: string): CanvasNodeV2 {
  return {
    workflow_id: state.workflow_id, node_id: entry.node_id,
    node_type: entry.task?.node_type ?? "video", title: entry.task?.title ?? "Clip",
    output_asset_version_id: output ?? null, structured_content: {}, execution_mode: "generative",
  } as CanvasNodeV2;
}

function contextFor(entry: CodexNodeStateV1): CodexCanvas {
  return {
    ...emptyCodexCanvas,
    state: { ...state, nodes: [entry] }, workflowId: state.workflow_id,
    nodeTitles: new Map([[claimed.node_id, "First keyframe"]]), isCodex: true,
    refresh: vi.fn(), reloadWorkflow: vi.fn(), onExecutorChanged: vi.fn(),
  };
}

function badge(entry: CodexNodeStateV1, output?: string, locale: AppLocale = "en-US") {
  render(
    <LocaleProvider initialLocale={locale}>
      <CodexCanvasContext.Provider value={contextFor(entry)}>
        <CodexNodeBadge node={nodeFor(entry, output)} />
      </CodexCanvasContext.Provider>
    </LocaleProvider>,
  );
  return screen.getByRole("status");
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("Codex task badges", () => {
  const agentName = claimed.task!.claim!.agent.label;

  it.each([
    ["blocked", "Blocked", "受阻"], ["failed", "Failed", "失败"],
    ["cancelled", "Cancelled", "已取消"], ["superseded", "Superseded", "已被新任务替代"],
    ["claimed", agentName, agentName], ["publishing", agentName, agentName],
  ] as const)("heads the %s card with the state when stopped and the agent while active", (status, en, zh) => {
    const entry = { ...claimed, task: { ...claimed.task!, status } };
    const node = { ...nodeFor(entry), metadata: {}, status: "working" as const, creative_role: "general_image" as const };
    for (const [locale, title] of [["en-US", en], ["zh-CN", zh]] as const) {
      const view = render(
        <LocaleProvider initialLocale={locale}>
          <CodexCanvasContext.Provider value={contextFor(entry)}>
            <AgentCanvasNodeCard node={node} />
          </CodexCanvasContext.Provider>
        </LocaleProvider>,
      );
      expect(view.container.querySelector(".codex-task-summary strong")?.textContent).toBe(title);
      expect(screen.getByRole("status").textContent).toContain(agentName);
      if (title !== agentName) {
        const line = view.container.querySelector(".codex-node-badge__line")?.textContent;
        expect(line?.split(" · ")[1]).toBe(agentName);
      }
      view.unmount();
    }
  });

  it.each<[CodexTaskStatusV1, string]>([
    ["waiting", "Waiting"], ["claimed", "In progress"], ["publishing", "Saving"],
    ["succeeded", "Completed"], ["blocked", "Blocked"], ["failed", "Failed"],
    ["cancelled", "Cancelled"], ["superseded", "Superseded"],
  ])("uses the task state %s independently of ordinary progress", (status, label) => {
    const element = badge({ ...waiting, task: { ...waiting.task!, status } });
    expect(element.getAttribute("data-task-status")).toBe(status);
    expect(within(element).getByText(label)).toBeTruthy();
    expect(element.textContent).not.toMatch(/%|ETA/);
  });

  it("identifies the actual agent, role, model, shot, stage and note", () => {
    const value = badge(claimed).textContent;
    for (const detail of ["Shot 1", "Image", "图片子代理 1", "gpt-6.3-astra", "Generating", "正在生成第 1 镜关键帧"]) {
      expect(value).toContain(detail);
    }
  });

  it("prefers the result's tool to the agent model and names the current version", () => {
    const value = badge(completed, "version_product_1").textContent;
    expect(value).toContain("image_gen.imagegen");
    expect(value).toContain("v1");
    expect(value).not.toContain("gpt-6.3-astra");
  });

  it("credits the user for their own file and names a local composition", () => {
    const made = (method: "user_file" | "local_composition") => badge({
      ...completed,
      task: {
        ...completed.task!,
        result: {
          ...completed.task!.result!,
          execution: { ...completed.task!.result!.execution, method, tool: method === "user_file" ? null : "ffmpeg" },
        },
      },
    }, "version_product_1", "zh-CN").textContent;
    const own = made("user_file");
    expect(own).toContain("用户上传");
    expect(own).not.toContain("gpt-6.3-astra");
    cleanup();
    expect(made("local_composition")).toContain("本地合成 · ffmpeg");
  });

  it("names the queued node's dependency, even if an older task ended", () => {
    const value = badge({ ...queued, task: failed.task }).textContent;
    expect(value).toContain("Waiting for First keyframe");
    expect(value).not.toContain("Failed");
  });

  it.each(["cancelled", "failed"] as const)("replaces an old %s and its reason on the whole skipped card", status => {
    const entry = { ...failed, task: { ...failed.task!, status } };
    const node = nodeFor(entry);
    node.metadata = {};
    node.status = "draft";
    node.latest_attempt = {
      execution_id: "next", member_id: "next", run_intent_snapshot_id: null,
      status: "skipped_dependency", created_at: "2027-01-01T00:00:00Z", updated_at: "2027-01-01T00:00:01Z",
      error: { code: "skipped_dependency", message: "Input missing", retryable: false },
    };
    const { container } = render(<CodexCanvasContext.Provider value={contextFor(entry)}>
      <AgentCanvasNodeCard node={node} />
    </CodexCanvasContext.Provider>);
    expect(container.querySelector(".codex-task-summary")?.textContent).toBe("Blocked");
    expect(screen.getByRole("status").textContent).toContain("An input was missing");
    expect(container.textContent).not.toMatch(/Cancelled|Failed|Input missing|skipped_dependency/);
  });

  it("distinguishes a blocked redo from failure and explains which version is shown", () => {
    const element = badge(blocked, "clip-older", "zh-CN");
    for (const detail of ["重做受阻", "第 3 镜", "当前会话没有视频生成工具。", "仍显示上一个版本。"]) {
      expect(element.textContent).toContain(detail);
    }
    expect(element.title).not.toContain("clip-older");
    expect(element.textContent).not.toContain("clip-older");
  });

  it("retains the prior canvas picture when the redo is blocked even if runtime still says working", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline")));
    const entry = {
      ...claimed,
      task: { ...claimed.task!, status: "blocked" as const, error: blocked.task!.error },
    };
    const version = history.versions[0];
    const node = {
      ...nodeFor(entry, version.version_id), status: "working" as const, creative_role: "general_image" as const,
      output_asset_id: version.asset_id, metadata: {},
    };
    const asset = {
      status: "ready", display_name: "Existing image", preview_url: version.preview_url,
      version_id: version.version_id, asset_id: version.asset_id, media_type: "image",
    } as ProjectAssetSummaryV2;
    render(
      <CodexCanvasContext.Provider value={contextFor(entry)}>
        <AgentCanvasNodeCard node={node} asset={asset} />
      </CodexCanvasContext.Provider>,
    );
    expect(screen.getByText("Redo blocked")).toBeTruthy();
    expect(screen.queryByText("Waiting to generate")).toBeNull();
    await waitFor(() => expect(screen.getByAltText("Existing image").getAttribute("src")).toBe(version.preview_url));
  });

  it("shows the same title as the paid node list even without a Codex task", () => {
    const entry = { ...waiting, executor: "provider" as const, executor_source: "node" as const, task: null };
    const node = { ...nodeFor(entry), metadata: {}, creative_role: "general_video" as const,
      status: "draft" as const, title: "Shot 2 · Sunset" };
    render(<CodexCanvasContext.Provider value={contextFor(entry)}>
      <AgentCanvasNodeCard node={node} />
    </CodexCanvasContext.Provider>);
    expect(screen.getByText(node.title)).toBeTruthy();
  });

  it("keeps provider nodes without Codex tasks unchanged", () => {
    render(<CodexNodeBadge node={nodeFor(completed, "old")} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("does not credit the latest task's agent for an older restored result", () => {
    const element = badge(completed, "restored-version");
    expect(element.title).not.toContain("restored-version");
    expect(element.textContent).not.toContain("image_gen.imagegen");
  });

  it("takes the displayed text maker from its version and drops stale credit immediately on manual edits", async () => {
    const execution = { ...completed.task!.result!.execution, method: "model_text" as const, tool: null };
    const task = { ...completed.task!, node_type: "script" as const, kind: "text" as const,
      result: { ...completed.task!.result!, execution, version_id: null, text_version_id: "old" } };
    const entry = { ...completed, task };
    const script = { ...nodeFor(entry), status: "ready" as const, updated_at: task.updated_at };
    const current = {
      ...history.versions[0], kind: "text" as const, version_id: "current", text: "Restored script",
      execution: { ...execution, agent: { ...execution.agent, label: "Current writer" } },
    };
    vi.mocked(getNodeVersions).mockResolvedValueOnce({ ...history, versions: [current] })
      .mockResolvedValueOnce({ ...history, versions: [{
        ...current, version_id: "new", version_no: 3, text: "My edit", origin: "unknown", execution: null, model_id: null,
      }] });
    const view = (revision: number, content: string) => (
      <CodexCanvasContext.Provider value={contextFor(entry)}>
        <CodexNodeBadge node={{ ...script, revision, structured_content: { content } }} />
      </CodexCanvasContext.Provider>
    );
    const page = render(view(2, "Restored script"));
    const status = screen.getByRole("status");
    expect(status.textContent).not.toMatch(/v1|图片子代理/);
    await waitFor(() => expect(status.textContent).toContain("Current writer"));
    expect(status.textContent).toContain("v2");
    page.rerender(view(3, "My edit"));
    expect(status.textContent).not.toMatch(/v[12]|图片子代理|Current writer/);
    await waitFor(() => expect(status.textContent).toContain("v3"));
    expect(status.textContent).not.toMatch(/Current writer|gpt-|图片子代理/);
    // A clear in another window can reach the version list before the canvas refresh.
    vi.mocked(getNodeVersions).mockResolvedValueOnce({ ...history, versions: [{
      ...current, version_id: "cleared", version_no: 4, text: "", origin: "unknown", execution: null,
    }] });
    page.rerender(view(4, "My edit"));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    page.rerender(view(5, ""));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("hides cleared legacy text and its completion badge on a ready card", () => {
    const entry = { ...completed, task: null };
    const node = {
      ...nodeFor(entry), node_type: "text" as const, creative_role: "general_text" as const,
      status: "ready" as const, metadata: {}, structured_content: { content: "  ", text: "Old note" },
    };
    render(<CodexCanvasContext.Provider value={contextFor(entry)}>
      <AgentCanvasNodeCard node={node} />
    </CodexCanvasContext.Provider>);
    expect(screen.queryByText("Old note")).toBeNull();
    expect(screen.queryByText("Completed")).toBeNull();
    const card = screen.getByTestId(`agent-canvas-node-${node.node_id}`);
    expect(card.dataset.nodeStatus).toBe("ready");
    expect(card.querySelector(".agent-canvas-node__header--ready")).toBeNull();
    expect(getNodeVersions).not.toHaveBeenCalled();
  });

  it("credits planned text without a task using the saved execution", async () => {
    const entry = { ...completed, task: null };
    const node = { ...nodeFor(entry), node_type: "text" as const, structured_content: { content: "Plan" } };
    const execution = { ...completed.task!.result!.execution, method: "model_text" as const, tool: null };
    const version = { ...history.versions[0], kind: "text" as const, text: "Plan", execution };
    vi.mocked(getNodeVersions).mockResolvedValueOnce({ ...history, versions: [version] });
    render(<CodexCanvasContext.Provider value={contextFor(entry)}><CodexNodeBadge node={node} /></CodexCanvasContext.Provider>);
    expect(getNodeVersions).toHaveBeenCalledWith(node.workflow_id, node.node_id, expect.any(AbortSignal));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain(execution.agent.label));
  });

  it("shows a restored media version's actual maker instead of the latest task's maker", async () => {
    const version = history.versions[0];
    const execution = { ...version.execution!, tool: "restored.tool" };
    vi.mocked(getNodeVersions).mockResolvedValueOnce({ ...history, versions: [{ ...version, execution }] });
    const status = badge(completed, version.version_id);
    expect(getNodeVersions).toHaveBeenCalledOnce();
    await waitFor(() => expect(status.textContent).toContain("restored.tool"));
    expect(status.textContent).not.toContain("image_gen.imagegen");
  });

  it.each([["zh-CN", "本地混音"], ["en-US", "Local mix"]] as const)("labels mixed audio on the %s badge", (locale, mix) => {
    const result = completed.task!.result!;
    const task = { ...completed.task!, node_type: "audio" as const, kind: "audio" as const, result: {
      ...result, execution: { ...result.execution, method: "local_composition" as const, tool: "ffmpeg" },
    } };
    const status = badge({ ...completed, task }, result.version_id!, locale);
    expect(status.textContent).toContain(mix + " · ffmpeg");
    expect(status.textContent).not.toMatch(/preview|预览/i);
  });

  it.each([
    ["after its title or prompt changed", "My script", false, "Redo failed"],
    ["after the text was rewritten", "My script", true, "Completed"],
    ["after the text was cleared", "  ", true, undefined],
  ])("shows a failed redo of a script %s", (_name, content, rewritten, expected) => {
    const task = { ...failed.task!, node_type: "script" as const, kind: "text" as const };
    const entry = { ...failed, task: rewritten ? null : task, rewritten };
    const node = {
      ...nodeFor(entry), node_type: "script" as const, status: "ready" as const, structured_content: { content },
      // Every edit of the node is newer than the attempt. Only some of them change the text.
      updated_at: "2100-01-01T00:00:00Z",
      latest_attempt: {
        status: "failed", error: { code: "tool_failed", message: "The tool stopped.", retryable: false },
        created_at: task.created_at, updated_at: task.updated_at, execution_id: task.execution_id, member_id: "member",
        run_intent_snapshot_id: null,
      },
    } as CanvasNodeV2;
    render(
      <LocaleProvider initialLocale="en-US">
        <CodexCanvasContext.Provider value={contextFor(entry)}><CodexNodeBadge node={node} /></CodexCanvasContext.Provider>
      </LocaleProvider>,
    );
    const label = screen.queryByRole("status")?.querySelector("strong")?.textContent;
    expect(label).toBe(expected);
  });

  it.each([
    ["en-US", null, "BlockedAn input was missing, so this node did not start. Run it again once its inputs are ready."],
    ["en-US", "A required input ended without a usable result.", "BlockedAn input was missing, so this node did not start. Run it again once its inputs are ready."],
    ["zh-CN", "A required input ended without a usable result.", "受阻上次运行时缺少上游结果，未开始。请在输入就绪后重新运行。"],
  ] as const)("explains a dependency skip with no task once and in plain words (%s, %s)", (locale, message, expected) => {
    const node = nodeFor(queued);
    const context = contextFor({ ...queued, queued: null });
    node.latest_attempt = {
      status: "skipped_dependency",
      error: message && { code: "skipped_dependency", message, retryable: false },
      updated_at: state.updated_at,
      created_at: state.updated_at, execution_id: "execution", member_id: "member",
      run_intent_snapshot_id: null,
    };
    render(
      <LocaleProvider initialLocale={locale}>
        <CodexCanvasContext.Provider value={context}>
          <CodexNodeBadge node={node} />
        </CodexCanvasContext.Provider>
      </LocaleProvider>,
    );
    expect(screen.getByRole("status").textContent).toBe(expected);
  });
});

function openDetails(entry: CodexNodeStateV1, context: Partial<CodexCanvas> = {}, locale: AppLocale = "en-US") {
  const node = nodeFor(entry);
  const workflow = {
    workflow_id: state.workflow_id, nodes: [node], assets: [], bindings: [],
  } as AgentCanvasWorkflowV2;
  const canvas = { ...contextFor(entry), ...context };
  const onUpload = vi.fn();
  const onRun = vi.fn();
  render(
    <LocaleProvider initialLocale={locale}>
      <CodexCanvasContext.Provider value={canvas}>
        <CodexNodeDetails node={node} workflow={workflow} onUpload={onUpload} onRun={onRun} />
      </CodexCanvasContext.Provider>
    </LocaleProvider>,
  );
  expect(getNodeVersions).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: locale === "zh-CN" ? "执行与版本" : "Execution and versions" }));
  return { canvas, onUpload, onRun };
}

describe("Codex node details", () => {
  beforeEach(() => {
    vi.mocked(getCodexTask).mockResolvedValue(full);
    vi.mocked(getNodeVersions).mockResolvedValue(history);
  });

  it("translates a default title in the Chinese version dialog", async () => {
    const node: CanvasNodeV2 = { ...nodeFor(completed), node_type: "image", title: "Image" };
    const workflow = { nodes: [node], assets: [], bindings: [] } as unknown as AgentCanvasWorkflowV2;
    render(<LocaleProvider initialLocale="zh-CN">
      <CodexCanvasContext.Provider value={contextFor(completed)}>
        <CodexNodeDetails node={node} workflow={workflow} />
      </CodexCanvasContext.Provider>
    </LocaleProvider>);
    fireEvent.click(screen.getByRole("button", { name: "执行与版本" }));
    await screen.findByText("当前版本");
    expect(screen.getByRole("dialog").textContent).toContain("执行与版本 · 图片");
  });

  it("credits a redo to the current worker and keeps the previous tool in version history", async () => {
    const previous = history.versions[0];
    const task = { ...claimed.task!, claim: { ...claimed.task!.claim!,
      agent: { ...claimed.task!.claim!.agent, label: "Current worker", model: "Current model" } } };
    const entry = { ...claimed, task };
    const node = nodeFor(entry, previous.version_id);
    const workflow = { nodes: [node], assets: [], bindings: [] } as unknown as AgentCanvasWorkflowV2;
    render(<CodexCanvasContext.Provider value={contextFor(entry)}>
      <CodexNodeDetails node={node} workflow={workflow} />
    </CodexCanvasContext.Provider>);
    fireEvent.click(screen.getByRole("button", { name: "Execution and versions" }));
    await screen.findByText("Current version");
    const badge = within(screen.getByRole("dialog")).getByRole("status");
    expect(badge.textContent).toContain("Current worker");
    expect(badge.textContent).toContain("Current model");
    expect(badge.textContent).not.toContain(previous.execution!.tool);
    expect(screen.getByRole("dialog").querySelector(".codex-node-history")?.textContent).toContain(previous.execution!.tool);
    expect(screen.getByRole("dialog").querySelector("[title*='version_']")).toBeNull();
  });

  it("never shows an unknown executor as inherited in the details", async () => {
    const { canvas } = openDetails(completed, { state: null, executorStatus: "unavailable" });
    await screen.findByText("Current version");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: /Hand to Codex/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(canvas.refresh).toHaveBeenCalledOnce();
  });

  it("distinguishes a local mix in the saved history from a composed clip", async () => {
    const [current, earlier] = history.versions;
    const execution = { ...current.execution!, method: "local_composition" as const, tool: "ffmpeg" };
    vi.mocked(getNodeVersions).mockResolvedValue({
      ...history, versions: [{ ...current, kind: "audio", execution }, { ...earlier, kind: "video", execution }],
    });
    openDetails(completed);
    await screen.findByText("Current version");
    expect(screen.getByText(/Local mix/)).toBeTruthy();
    expect(screen.getAllByText(/Composed locally/)).toHaveLength(1);
  });

  it("labels a saved input's provider only when the asset version still matches", () => {
    const version = history.versions[0];
    const input = version.inputs[0];
    const asset = {
      asset_id: input.asset_id, version_id: input.version_id, source_type: "generated", provider: "vendor",
    } as ProjectAssetSummaryV2;
    const workflow = { assets: [asset] } as AgentCanvasWorkflowV2;
    expect(versionInputs(version, workflow)[0]).toMatchObject({
      title: input.title, version_id: input.version_id, origin: "provider",
    });
    asset.version_id = "replacement";
    expect(versionInputs(version, workflow)[0].origin).toBe("unknown");
  });

  it("keeps editor uploads labelled as editing exports in history and downstream inputs", async () => {
    const version = { ...history.versions[0], kind: "video" as const, origin: "user_upload" as const, execution: null };
    const entry = { ...completed, task: null };
    const node = { ...nodeFor(entry, version.version_id), output_asset_id: version.asset_id, execution_mode: "source_only" as const };
    const asset = { asset_id: version.asset_id, version_id: version.version_id, source_type: "upload" } as ProjectAssetSummaryV2;
    const binding = {
      enabled: true, source: { kind: "node_output", source_node_id: "editor" }, target_node_id: node.node_id,
      metadata: { origin: "editing_export", asset_id: version.asset_id, version_id: version.version_id },
    } as CanvasBindingV2;
    const workflow = {
      workflow_id: state.workflow_id, nodes: [node], assets: [asset], bindings: [binding,
        { ...binding, source: { kind: "node_output", source_node_id: node.node_id }, target_node_id: "next", metadata: {} }],
    } as AgentCanvasWorkflowV2;
    vi.mocked(getNodeVersions).mockResolvedValue({ ...history, versions: [version] });
    render(<CodexCanvasContext.Provider value={contextFor(entry)}>
      <CodexNodeDetails node={node} workflow={workflow} />
    </CodexCanvasContext.Provider>);
    fireEvent.click(screen.getByRole("button", { name: "Execution and versions" }));
    await screen.findByText("Current version");
    expect(screen.getByRole("dialog").textContent).not.toContain("User upload");
    expect(screen.getByRole("dialog").textContent).toContain("Editing export");
    expect(connectedInputs(workflow, "next")[0].origin).toBe("editing_export");
    const input = { title: "Cut", version_id: version.version_id, asset_id: version.asset_id };
    expect(versionInputs({ ...version, inputs: [input] }, workflow)[0].origin).toBe("editing_export");
    const pinned = { ...full.brief!.inputs[0], ...input, origin: "user_upload" as const };
    expect(versionInputs({ ...version, inputs: [input] }, workflow, [pinned])[0].origin).toBe("editing_export");
  });

  it("reads the pinned task inputs on demand and cancels just this task", async () => {
    vi.mocked(cancelCodexTask).mockResolvedValue({ ...full, status: "cancelled" });
    const { canvas } = openDetails(claimed);
    await screen.findByText("Uploaded Product Main");
    expect(screen.getByText("v1 · User upload")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Run again/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel this task" }));
    await waitFor(() => expect(canvas.refresh).toHaveBeenCalled());
    expect(cancelCodexTask).toHaveBeenCalledWith(state.workflow_id, full.task_id);
    expect(canvas.reloadWorkflow).toHaveBeenCalled();
  });

  it("shows the earlier file, actual maker, review and restores against the version seen", async () => {
    const [current, earlier] = history.versions;
    const restored = { ...earlier, version_id: "new", version_no: 3, is_current: true, restored_from_version_id: earlier.version_id };
    vi.mocked(restoreNodeVersion).mockResolvedValue({
      changed: true, versions: { ...history, versions: [restored, { ...current, is_current: false }, earlier] },
    });
    const { canvas } = openDetails({ ...completed, node_id: history.node_id, task: null }, {}, "zh-CN");
    const preview = await screen.findByRole("img", { name: "预览 · v1" });
    expect(preview.getAttribute("src")).toBe(earlier.preview_url);
    expect(screen.getByText(/面条更细，构图不变/)).toBeTruthy();
    expect(screen.getAllByText(/图片子代理 1.*image_gen.imagegen/)).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "恢复这个版本" }));
    await screen.findByText("已恢复为新版本。");
    expect(restoreNodeVersion).toHaveBeenCalledWith(state.workflow_id, history.node_id, earlier.version_id, current.version_id);
    expect(screen.getByText("v3")).toBeTruthy();
    expect(canvas.reloadWorkflow).toHaveBeenCalledOnce();
  });

  it("explains version conflicts, refreshes the workflow and reloads history without replaying", async () => {
    vi.mocked(getNodeVersions).mockResolvedValueOnce(history).mockResolvedValue({
      ...history, versions: [{ ...history.versions[0], version_no: 4 }],
    });
    vi.mocked(restoreNodeVersion).mockRejectedValue({ status: 409, code: "node_version_changed" });
    const { canvas } = openDetails(completed);
    fireEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
    await screen.findByText("v4");
    expect(screen.getByRole("alert").textContent).toContain("current version changed");
    expect(getNodeVersions).toHaveBeenCalledTimes(2);
    expect(restoreNodeVersion).toHaveBeenCalledOnce();
    expect(canvas.reloadWorkflow).toHaveBeenCalledOnce();
  });

  it("previews text and playable media at their own immutable versions", async () => {
    const [current, earlier] = history.versions;
    vi.mocked(getNodeVersions).mockResolvedValue({
      ...history,
      versions: [
        { ...current, kind: "video" },
        { ...earlier, kind: "audio" },
        { ...earlier, version_no: 3, version_id: "text-version", kind: "text", text: "Earlier text" },
      ],
    });
    openDetails(completed);
    await screen.findByText("Earlier text");
    for (const [tag, version] of [["video", current], ["audio", earlier]] as const) {
      const media = screen.getByLabelText(`Preview · v${version.version_no}`);
      expect(media.localName).toBe(tag);
      expect(media.hasAttribute("controls")).toBe(true);
      expect(media.getAttribute("src")).toBe(version.content_url);
    }
  });

  it("requires a separate billing confirmation for a blocked video before enabling a provider", async () => {
    const result = { workflow_id: state.workflow_id, node_id: blocked.node_id, choice: "provider", executor: "provider" } as const;
    vi.mocked(setNodeExecutor).mockResolvedValue(result);
    const { canvas } = openDetails(blocked);
    await screen.findByText("Current version");
    expect(screen.getByText(/with a video tool/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy instruction" })).toBeTruthy();
    const button = screen.getByRole("button", { name: "Use a paid provider for this node" });
    fireEvent.click(button);
    expect(setNodeExecutor).not.toHaveBeenCalled();
    expect(screen.getByText(/provider may charge/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(setNodeExecutor).not.toHaveBeenCalled();
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: "Allow provider charges" }));
    await waitFor(() => expect(canvas.onExecutorChanged).toHaveBeenCalledWith(result));
    expect(setNodeExecutor).toHaveBeenCalledWith(state.workflow_id, blocked.node_id, "provider", true);
  });

  it("also confirms a return to inherited paid billing", async () => {
    const own = { ...blocked, executor_source: "node" as const };
    openDetails(own, { isCodex: false });
    await screen.findByText("Current version");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "inherit" } });
    expect(screen.getByText(/provider may charge/)).toBeTruthy();
    expect(setNodeExecutor).not.toHaveBeenCalled();
  });

  it("can pin a node to Codex without enabling any provider billing", async () => {
    const result = { workflow_id: state.workflow_id, node_id: blocked.node_id, choice: "codex", executor: "codex" } as const;
    vi.mocked(setNodeExecutor).mockResolvedValue(result);
    const { canvas } = openDetails({ ...blocked, executor: "provider", executor_source: "node" });
    await screen.findByText("Current version");
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    expect(select.value).toBe("provider");
    fireEvent.change(select, { target: { value: "codex" } });
    await waitFor(() => expect(canvas.onExecutorChanged).toHaveBeenCalledWith(result));
    expect(setNodeExecutor).toHaveBeenCalledWith(state.workflow_id, blocked.node_id, "codex", false);
  });

  it("allows uploading a clip without changing the executor or running a task", async () => {
    const { onUpload, onRun } = openDetails(blocked);
    await screen.findByText("Current version");
    expect(screen.getByText(/Use my uploaded clip for shot 3/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Upload your own clip" }));
    expect(onUpload).toHaveBeenCalledOnce();
    expect(onRun).not.toHaveBeenCalled();
    expect(setNodeExecutor).not.toHaveBeenCalled();
  });

  it("hands a new attempt to Codex without billing", async () => {
    const { onRun } = openDetails(failed);
    await screen.findByText("Current version");
    fireEvent.click(screen.getByRole("button", { name: /Hand to Codex.*Run again/ }));
    expect(onRun).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(setNodeExecutor).not.toHaveBeenCalled();
  });
});
