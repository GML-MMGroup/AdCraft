import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "../../../i18n/locale.tsx";
import { CodexCanvasContext, emptyCodexCanvas } from "./context.ts";
import { CodexStatusStrip } from "./CodexStatusStrip.tsx";
import { normalizeCodexProjectStateV1, type CodexProjectStateV1 } from "./wire.ts";
import project from "./fixtures/project-state.json";
import waiting from "./fixtures/project-state.waiting.json";

const active = normalizeCodexProjectStateV1(project);
const idle = normalizeCodexProjectStateV1(waiting);

function strip(state: CodexProjectStateV1 | null, isCodex = true) {
  return <CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex, state }}>
    <CodexStatusStrip />
  </CodexCanvasContext.Provider>;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Codex status", () => {
  it("leaves the canvas alone for provider workflows and unavailable state", () => {
    const page = render(strip(null));
    expect(page.container.childElementCount).toBe(0);
    page.rerender(strip(active, false));
    expect(page.container.childElementCount).toBe(0);
  });

  it("includes queued nodes and publishing tasks, and shows waiting even when connected with unclaimed tasks", () => {
    const page = render(strip({ ...active, counts: { ...active.counts, publishing: 1 } }));
    for (const text of ["Waiting for Codex to take over", "Waiting 2", "Running 2", "Blocked 1", "Done 1", "Failed 1"]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    page.rerender(strip({ ...active, counts: { claimed: 1, waiting: 0 } }));
    expect(screen.getByText("Codex connected")).toBeTruthy();
  });

  it("shows each reported ability, the actual model and reasons for a change", () => {
    const session = active.connection.session!;
    const changed = { ...session.agent_model, used: "gpt-6.2-sol", reason: "Requested model is busy." };
    render(strip({ ...active, connection: { connected: true, session: { ...session, agent_model: changed } } }));
    fireEvent.click(screen.getByRole("button", { name: "Capabilities" }));
    const dialog = within(screen.getByRole("dialog", { name: "Codex session details" }));
    for (const label of ["Text", "Reference input", "Image", "Video", "Audio", "File return", "Requested",
      "Used", "gpt-6.3-astra", "gpt-6.2-sol", "Requested model is busy.", "当前会话没有视频生成工具。"]) {
      expect(dialog.getByText(label)).toBeTruthy();
    }
    fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("copies the Chinese instruction with the project id and explains the handoff", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render(<LocaleProvider initialLocale="zh-CN">{strip(idle)}</LocaleProvider>);
    expect(screen.getByText("等待 Codex 接手")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "复制指令" }));
    expect(writeText).toHaveBeenCalledWith("$adcraft 继续完成 AdCraft 项目《宜宾燃面》（proj_example）");
    expect(await screen.findByRole("button", { name: "已复制" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "能力详情" }));
    expect(screen.getByText(/AdCraft 无法主动唤起 Codex/)).toBeTruthy();
    expect(screen.getByText(/还没有 Codex 会话报告/)).toBeTruthy();
  });

  it("offers a selectable fallback when the clipboard is unavailable", async () => {
    vi.stubGlobal("navigator", {});
    render(strip(idle));
    fireEvent.click(screen.getByRole("button", { name: "Copy instruction" }));
    const fallback = await screen.findByRole("textbox") as HTMLTextAreaElement;
    fallback.focus();
    expect(fallback.value).toContain("proj_example");
    expect(fallback.selectionEnd).toBe(fallback.value.length);
  });
});
