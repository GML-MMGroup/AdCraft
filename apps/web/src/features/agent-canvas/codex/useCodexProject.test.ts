import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentCanvasApi } from "../../../api/agentCanvasApi.ts";
import type { AgentCanvasWorkflowV2, AgentExecutionSettingsV2, CanvasNodeV2, CanvasRuntimeEventV2 } from "../../../types-v2.ts";
import { useCodexProject } from "./useCodexProject.ts";
import { normalizeCodexProjectStateV1 } from "./wire.ts";
import project from "./fixtures/project-state.json";
import waiting from "./fixtures/project-state.waiting.json";
import settings from "./fixtures/execution-settings.json";

const state = normalizeCodexProjectStateV1(project);
const workflow = {
  workflow_id: state.workflow_id,
  nodes: state.nodes.map(({ node_id }) => ({ node_id, title: "Title " + node_id })),
} as AgentCanvasWorkflowV2;
const chosen = { ...settings, provider_node_ids: [], codex_node_ids: [] } as AgentExecutionSettingsV2;
const usesCodex: AgentExecutionSettingsV2 = { ...chosen, generation_executor: "codex" };
const usesProviders: AgentExecutionSettingsV2 = { ...chosen, generation_executor: "provider" };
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
  it("fails closed through cold start, an unsuccessful read and missing executors, then retries", async () => {
    const pending = Promise.withResolvers<typeof state>();
    const provider = { ...state.nodes[0], executor: "provider" as const, executor_source: "node" as const };
    const read = vi.spyOn(agentCanvasApi, "getCodexProject")
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ...state, nodes: state.nodes.slice(1) })
      .mockResolvedValueOnce({ ...state, nodes: [provider, ...state.nodes.slice(1)] })
      .mockRejectedValue({ status: 503 });
    const { result } = renderHook(() => useCodexProject(workflow, usesCodex, null));
    expect(result.current.usesCodex(provider.node_id)).toBe(false);
    expect(result.current.executorStatus).toBe("checking");
    await act(async () => pending.reject({ status: 503 }));
    expect(result.current.executorStatus).toBe("unavailable");
    await act(async () => result.current.refresh());
    expect(result.current.executorStatus).toBe("unavailable");
    expect(result.current.usesCodex(provider.node_id)).toBe(false);
    await act(async () => result.current.refresh());
    expect(result.current.executorStatus).toBe("ready");
    expect(result.current.usesCodex(provider.node_id)).toBe(false);
    expect(result.current.usesCodex(state.nodes[1].node_id)).toBe(true);
    await act(async () => result.current.refresh());
    expect(result.current.executorStatus).toBe("unavailable");
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("withdraws approval until a changed executor or an admission conflict has been checked", async () => {
    const changed = event("codex_state_updated", "provider");
    const pending = Promise.withResolvers<typeof state>();
    vi.spyOn(agentCanvasApi, "getCodexProject").mockResolvedValueOnce(state)
      .mockReturnValueOnce(pending.promise).mockRejectedValue({ status: 503 });
    const view = renderHook(({ update, revision }) => useCodexProject(workflow, usesCodex, update, revision),
      { initialProps: { update: null as CanvasRuntimeEventV2 | null, revision: 0 } });
    await waitFor(() => expect(view.result.current.executorStatus).toBe("ready"));
    view.rerender({ update: changed, revision: 0 });
    expect(view.result.current.executorStatus).toBe("checking");
    await act(async () => pending.resolve(state));
    expect(view.result.current.executorStatus).toBe("ready");
    view.rerender({ update: changed, revision: 1 });
    expect(view.result.current.executorStatus).toBe("checking");
    await waitFor(() => expect(view.result.current.executorStatus).toBe("unavailable"));
  });

  it("keeps one live read per update, retries silently and pauses in background tabs", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const read = vi.spyOn(agentCanvasApi, "getCodexProject")
      .mockRejectedValueOnce({ status: 404 }).mockResolvedValueOnce(state)
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValue(normalizeCodexProjectStateV1(waiting));
    const view = renderHook((e: CanvasRuntimeEventV2 | null) => useCodexProject(workflow, usesCodex, e), { initialProps: null });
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
    const view = renderHook((e: CanvasRuntimeEventV2 | null) => useCodexProject(workflow, usesProviders, e), { initialProps: null });
    await act(async () => view.result.current.refresh());
    expect(read).not.toHaveBeenCalled();
    view.rerender(event("codex_state_updated", "codex"));
    await waitFor(() => expect(view.result.current.usesCodex("node_clip_3")).toBe(true));
    expect(view.result.current.usesCodex("node_upload")).toBe(false);
    expect(view.result.current.isCodex).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("knows the Codex nodes of a provider project from its settings and follows them until they return", async () => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<typeof state>();
    const read = vi.spyOn(agentCanvasApi, "getCodexProject")
      .mockReturnValueOnce(pending.promise).mockRejectedValueOnce({ status: 503 })
      .mockResolvedValue({ ...state, generation_executor: "provider", nodes: state.nodes.map(node =>
        ({ ...node, executor: "provider" as const, executor_source: "project" as const, task: null, queued: null })) });
    const mixed = { ...usesProviders, codex_node_ids: ["node_clip_3"] };
    const { result } = renderHook(() => useCodexProject(workflow, mixed, null));
    expect(result.current.usesCodex("node_clip_3")).toBe(true);
    expect(result.current.usesCodex("node_upload")).toBe(false);
    await act(async () => pending.reject({ status: 503 }));
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(result.current.usesCodex("node_clip_3")).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(result.current.usesCodex("node_clip_3")).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each(["reload", "event"])("keeps version history available for explicit provider choices on %s", async source => {
    vi.useFakeTimers();
    const pinned = normalizeCodexProjectStateV1({ ...project, generation_executor: "provider",
      nodes: [{ node_id: "node_clip_3", executor: "provider", executor_source: "node" }] });
    const read = vi.spyOn(agentCanvasApi, "getCodexProject").mockResolvedValue(pinned);
    const update = source === "event" ? event("codex_state_updated", "provider") : null;
    const reloaded = { ...usesProviders, provider_node_ids: ["node_clip_3"] };
    const view = renderHook(() => useCodexProject(workflow, source === "reload" ? reloaded : usesProviders, update));
    await act(async () => {});
    expect(view.result.current.state?.nodes[0].executor_source).toBe("node");
    expect(view.result.current.usesCodex("node_clip_3")).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(read).toHaveBeenCalledOnce();
  });

  it("asks nothing about Codex when an ordinary provider project opens, changes and starts its first run", async () => {
    const read = vi.spyOn(agentCanvasApi, "getCodexProject").mockResolvedValue(state);
    const { rerender } = renderHook(({ current, update }) => useCodexProject(current, usesProviders, update),
      { initialProps: { current: workflow, update: null as CanvasRuntimeEventV2 | null } });
    await act(async () => {});
    rerender({ current: workflow, update: event("node_updated") });
    await act(async () => {});
    const nodes = workflow.nodes.map(node => ({ ...node, latest_attempt: { status: "running" } }) as CanvasNodeV2);
    rerender({ current: { ...workflow, nodes }, update: event("node_updated") });
    await act(async () => {});
    expect(read).not.toHaveBeenCalled();
  });

  it.each([true, false])("reads once on provider reopen and only follows actual Codex work (active %s)", async active => {
    vi.useFakeTimers();
    const node = { ...workflow.nodes[2], status: "working", output_asset_id: "previous",
      latest_attempt: { status: "running" } } as CanvasNodeV2;
    const entry = { ...state.nodes[2], executor: "provider" as const, task: active ? state.nodes[2].task : null };
    const reopened = { ...state, generation_executor: "provider" as const, nodes: [entry] };
    const read = vi.spyOn(agentCanvasApi, "getCodexProject").mockResolvedValue(reopened);
    const view = renderHook(() => useCodexProject({ ...workflow, nodes: [node] }, usesProviders, null));
    await act(async () => {});
    expect(read).toHaveBeenCalledOnce();
    expect(view.result.current.state?.nodes[0]?.task?.status).toBe(active ? "claimed" : undefined);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(read).toHaveBeenCalledTimes(active ? 4 : 1);
  });

  it("uses the confirmed executor immediately and ignores stale responses after navigation", async () => {
    const pending = Promise.withResolvers<typeof state>();
    vi.spyOn(agentCanvasApi, "getCodexProject").mockResolvedValueOnce(state).mockReturnValue(pending.promise);
    const view = renderHook(wf => useCodexProject(wf, usesCodex, null), { initialProps: workflow });
    await waitFor(() => expect(view.result.current.state).toBe(state));
    act(() => view.result.current.onExecutorChanged({
      workflow_id: workflow.workflow_id, node_id: "node_clip_3", choice: "provider", executor: "provider",
    }));
    expect(view.result.current.usesCodex("node_clip_3")).toBe(false);
    view.rerender({ ...workflow, workflow_id: "different" });
    await act(async () => pending.resolve(state));
    expect(view.result.current.state).toBeNull();
    expect(view.result.current.usesCodex("node_clip_3")).toBe(false);
  });
});
