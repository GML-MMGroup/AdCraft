import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentCanvasApi } from "../../../api/agentCanvasApi.ts";
import type { AgentCanvasWorkflowV2, CanvasRuntimeEventV2 } from "../../../types-v2.ts";
import { useCodexProject } from "./useCodexProject.ts";
import { normalizeCodexProjectBriefV1, normalizeCodexProjectStateV1 } from "./wire.ts";
import project from "./fixtures/project-state.json";
import waiting from "./fixtures/project-state.waiting.json";
import brief from "./fixtures/brief.json";

const state = normalizeCodexProjectStateV1(project);
const workflow = {
  workflow_id: state.workflow_id,
  nodes: state.nodes.map(({ node_id }) => ({ node_id, title: "Title " + node_id })),
} as AgentCanvasWorkflowV2;
const event = (event_type: string, executor?: string) => ({
  workflow_id: workflow.workflow_id, event_type, node_id: "node_clip_3",
  payload: executor ? { executor, node_executor: executor } : {},
}) as CanvasRuntimeEventV2;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Codex project read model", () => {
  it("keeps one live read per update, retries silently and pauses in background tabs", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const read = vi.spyOn(agentCanvasApi, "getCodexProject")
      .mockRejectedValueOnce({ status: 404 }).mockResolvedValueOnce(state)
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValue(normalizeCodexProjectStateV1(waiting));
    const view = renderHook((e: CanvasRuntimeEventV2 | null) => useCodexProject(workflow, "codex", e), { initialProps: null });
    await act(() => vi.advanceTimersByTimeAsync(19_999));
    expect(read).toHaveBeenCalledTimes(1);
    expect(view.result.current.state).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(view.result.current.state?.connection.connected).toBe(true);
    await act(async () => view.rerender(event("codex_task_updated")));
    expect(read).toHaveBeenCalledTimes(3);
    expect(view.result.current.state).toBe(state);
    await act(async () => view.rerender(event("codex_state_updated")));
    expect(read).toHaveBeenCalledTimes(4);
    expect(view.result.current.state?.connection.connected).toBe(false);
    hidden.mockReturnValue(true);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(read).toHaveBeenCalledTimes(4);
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(read).toHaveBeenCalledTimes(5);
    view.unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("does not poll a provider project, then finds its first node override through SSE", async () => {
    const mixed = normalizeCodexProjectStateV1({ ...project, generation_executor: "provider",
      nodes: [{ node_id: "node_clip_3", executor: "codex", executor_source: "node" }] });
    const read = vi.spyOn(agentCanvasApi, "getCodexProject").mockResolvedValue(mixed);
    vi.spyOn(agentCanvasApi, "getCodexBrief").mockRejectedValue({ status: 404 });
    const view = renderHook((e: CanvasRuntimeEventV2 | null) => useCodexProject(workflow, "provider", e), { initialProps: null });
    await act(async () => view.result.current.refresh());
    expect(read).not.toHaveBeenCalled();
    view.rerender(event("codex_state_updated", "codex"));
    await waitFor(() => expect(view.result.current.usesCodex("node_clip_3")).toBe(true));
    expect(view.result.current.usesCodex("node_upload")).toBe(false);
    expect(view.result.current.isCodex).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads current choices once on cold start and only polls projects with a Codex node", async () => {
    const read = vi.spyOn(agentCanvasApi, "getCodexProject").mockResolvedValue(state);
    const provider = normalizeCodexProjectBriefV1({ ...brief, generation_executor: "provider",
      nodes: brief.nodes.map(node => ({ ...node, executor: "provider" })) });
    const choices = vi.spyOn(agentCanvasApi, "getCodexBrief")
      .mockResolvedValueOnce(provider)
      .mockResolvedValueOnce({ ...provider, nodes: [{ ...provider.nodes[1], executor: "codex" }] });
    const first = renderHook(() => useCodexProject(workflow, "provider", null));
    await act(async () => {});
    first.rerender();
    expect(choices).toHaveBeenCalledOnce();
    first.unmount();
    expect(read).not.toHaveBeenCalled();
    renderHook(() => useCodexProject(workflow, "provider", null));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(choices).toHaveBeenCalledTimes(2);
  });

  it("uses the confirmed executor immediately and ignores stale responses after navigation", async () => {
    const pending = Promise.withResolvers<typeof state>();
    vi.spyOn(agentCanvasApi, "getCodexProject").mockResolvedValueOnce(state).mockReturnValue(pending.promise);
    const view = renderHook(wf => useCodexProject(wf, "codex", null), { initialProps: workflow });
    await waitFor(() => expect(view.result.current.state).toBe(state));
    act(() => view.result.current.onExecutorChanged({
      workflow_id: workflow.workflow_id, node_id: "node_clip_3", choice: "provider", executor: "provider",
    }));
    expect(view.result.current.usesCodex("node_clip_3")).toBe(false);
    view.rerender({ ...workflow, workflow_id: "different" });
    await act(async () => pending.resolve(state));
    expect(view.result.current.state).toBeNull();
    expect(view.result.current.usesCodex("node_clip_3")).toBe(true);
  });
});
