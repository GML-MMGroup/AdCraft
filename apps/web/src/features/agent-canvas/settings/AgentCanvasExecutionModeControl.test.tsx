import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { agentCanvasApi, V2ApiError } from "../../../api/agentCanvasApi.ts";
import { LocaleProvider } from "../../../i18n/locale.tsx";
import { AgentCanvasExecutionModeControl } from "./AgentCanvasExecutionModeControl.tsx";
import { __resetExecutionSettingsReadsForTests, useAgentCanvasExecutionSettings } from "./useAgentCanvasExecutionSettings.ts";

const manualSettings = {
  workflow_id: "workflow-1",
  media_execution_mode: "manual" as const,
  generation_executor: "provider" as const,
  revision: 1,
  created_at: "2026-08-06T08:00:00Z",
  updated_at: "2026-08-06T08:00:00Z",
};

function Toolbar({ id = "workflow-1", revision = 0 }: { id?: string; revision?: number }) {
  const execution = useAgentCanvasExecutionSettings(id, revision);
  return <AgentCanvasExecutionModeControl execution={execution} />;
}

afterEach(() => {
  cleanup();
  __resetExecutionSettingsReadsForTests();
  vi.restoreAllMocks();
});

describe("AgentCanvasExecutionModeControl", () => {
  it("loads once the workflow exists and patches only the Codex executor without a billing flag", async () => {
    const read = vi.spyOn(agentCanvasApi, "agentCanvasExecutionSettings").mockResolvedValue({
      value: manualSettings, etag: '"1"',
    });
    const patch = vi.spyOn(agentCanvasApi, "patchAgentCanvasExecutionSettings").mockResolvedValue({
      value: { ...manualSettings, generation_executor: "codex", revision: 2 }, etag: '"2"',
    });
    const { rerender } = render(<Toolbar id="" />);
    expect(read).not.toHaveBeenCalled();
    rerender(<Toolbar />);
    fireEvent.click(screen.getByRole("button", { name: "Execution" }));
    await waitFor(() => expect((screen.getByRole("radio", { name: /Use configured model services/ }) as HTMLInputElement).checked).toBe(true));
    const radio = screen.getByRole("radio", { name: /Use Codex/ }) as HTMLInputElement;
    fireEvent.click(radio);
    await waitFor(() => expect(radio.checked).toBe(true));
    expect(patch).toHaveBeenCalledWith("workflow-1", { generation_executor: "codex" }, 1);
    expect(screen.queryByText("Allow provider charges")).toBeNull();
  });

  it("asks about costs before switching back and requires fresh consent after a 409", async () => {
    const codex = { ...manualSettings, generation_executor: "codex" as const };
    const read = vi.spyOn(agentCanvasApi, "agentCanvasExecutionSettings")
      .mockResolvedValueOnce({ value: codex, etag: '"1"' })
      .mockResolvedValueOnce({ value: { ...codex, revision: 2 }, etag: '"2"' });
    const patch = vi.spyOn(agentCanvasApi, "patchAgentCanvasExecutionSettings")
      .mockRejectedValueOnce(new V2ApiError({
        status: 409, code: "provider_billing_confirmation_required", message: "Confirm billing.",
        details: {}, violations: [], suggestedActions: [], payload: null,
      }))
      .mockResolvedValueOnce({ value: { ...manualSettings, revision: 3 }, etag: '"3"' });

    render(<LocaleProvider initialLocale="zh-CN"><Toolbar /></LocaleProvider>);
    fireEvent.click(screen.getByRole("button", { name: "执行方式" }));
    await waitFor(() => expect((screen.getByRole("radio", { name: /使用 Codex/ }) as HTMLInputElement).checked).toBe(true));
    const provider = screen.getByRole("radio", { name: /使用已配置的模型服务/ });
    fireEvent.click(provider);
    const dialog = within(screen.getByRole("dialog", { name: /付费模型服务/ }));
    expect(dialog.getByText(/图片、视频和音频生成收费/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "取消" }));
    expect(patch).not.toHaveBeenCalled();
    fireEvent.click(provider);
    fireEvent.click(screen.getByRole("button", { name: "确认使用付费服务" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(patch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "确认使用付费服务" }));
    await waitFor(() => expect((provider as HTMLInputElement).checked).toBe(true));
    expect(patch).toHaveBeenLastCalledWith("workflow-1", {
      generation_executor: "provider", confirm_provider_billing: true,
    }, 2);
  });

  it("keeps reading settings that failed to load and stops once they arrive", async () => {
    vi.useFakeTimers();
    try {
      const read = vi.spyOn(agentCanvasApi, "agentCanvasExecutionSettings")
        .mockRejectedValueOnce(new Error("offline"))
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValue({ value: manualSettings, etag: '"1"' });
      const { result } = renderHook(() => useAgentCanvasExecutionSettings("workflow-1", 0));
      const wait = (milliseconds: number) => act(() => vi.advanceTimersByTimeAsync(milliseconds));
      await wait(0);
      expect(result.current).toMatchObject({ settings: null, loading: false, error: expect.any(String) });
      await wait(10_000);
      expect(read).toHaveBeenCalledTimes(2);
      await wait(10_000);
      expect(result.current).toMatchObject({ settings: manualSettings, loading: false, error: null });
      await wait(60_000);
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders one Collaboration control without guidance or authority modes", async () => {
    vi.spyOn(agentCanvasApi, "agentCanvasExecutionSettings").mockResolvedValue({
      value: manualSettings,
      etag: '"1"',
    });

    render(
      <AgentCanvasExecutionModeControl
        workflowId="workflow-1"
        eventRevision={0}
      />,
    );

    expect(await screen.findByText("Collaboration")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Automatic media collaboration" })).toBeTruthy();
    expect(screen.queryByText("Guidance")).toBeNull();
    expect(screen.queryByText("Delegated")).toBeNull();
    expect(screen.queryByText("Collaborative")).toBeNull();
  });

  it("reuses the initial settings read when StrictMode mounts the control twice", async () => {
    const read = vi.spyOn(agentCanvasApi, "agentCanvasExecutionSettings")
      .mockResolvedValue({ value: manualSettings, etag: '"1"' });

    render(
      <StrictMode>
        <AgentCanvasExecutionModeControl workflowId="workflow-1" eventRevision={0} />
      </StrictMode>,
    );

    expect(await screen.findByText("Collaboration")).toBeTruthy();
    expect(read).toHaveBeenCalledOnce();
  });

  it("changes only future eligible media Draft auto-run behavior", async () => {
    vi.spyOn(agentCanvasApi, "agentCanvasExecutionSettings").mockResolvedValue({
      value: manualSettings,
      etag: '"1"',
    });
    const patch = vi.spyOn(agentCanvasApi, "patchAgentCanvasExecutionSettings")
      .mockResolvedValue({
        value: {
          ...manualSettings,
          media_execution_mode: "automatic",
          revision: 2,
          updated_at: "2026-08-06T08:01:00Z",
        },
        etag: '"2"',
      });

    render(
      <AgentCanvasExecutionModeControl
        workflowId="workflow-1"
        eventRevision={0}
      />,
    );

    const collaboration = await screen.findByRole("switch", { name: "Automatic media collaboration" });
    fireEvent.click(collaboration);

    await waitFor(() => expect(patch).toHaveBeenCalledWith(
      "workflow-1",
      { media_execution_mode: "automatic" },
      1,
    ));
    expect(collaboration.getAttribute("aria-checked")).toBe("true");
  });

  it("refreshes a stale setting and waits for an explicit retry after 412", async () => {
    const read = vi.spyOn(agentCanvasApi, "agentCanvasExecutionSettings")
      .mockResolvedValueOnce({ value: manualSettings, etag: '"1"' })
      .mockResolvedValueOnce({
        value: { ...manualSettings, revision: 2 },
        etag: '"2"',
      });
    const patch = vi.spyOn(agentCanvasApi, "patchAgentCanvasExecutionSettings")
      .mockRejectedValueOnce(new V2ApiError({
        status: 412,
        code: "agent_settings_revision_conflict",
        message: "Settings changed elsewhere.",
        details: { current_revision: 2 },
        violations: [],
        suggestedActions: [],
        payload: null,
      }))
      .mockResolvedValueOnce({
        value: {
          ...manualSettings,
          media_execution_mode: "automatic",
          revision: 3,
          updated_at: "2026-08-06T08:02:00Z",
        },
        etag: '"3"',
      });

    render(
      <AgentCanvasExecutionModeControl
        workflowId="workflow-1"
        eventRevision={0}
      />,
    );

    fireEvent.click(await screen.findByRole("switch", { name: "Automatic media collaboration" }));

    expect(await screen.findByText(/changed in another session/i)).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
    expect(patch).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Retry Automatic" }));

    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(patch).toHaveBeenLastCalledWith(
      "workflow-1",
      { media_execution_mode: "automatic" },
      2,
    );
  });
});
