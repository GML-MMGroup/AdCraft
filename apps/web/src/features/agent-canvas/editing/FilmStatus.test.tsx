import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { agentCanvasApi } from "../../../api/agentCanvasApi.ts";
import { LocaleProvider } from "../../../i18n/locale.tsx";
import type { AgentCanvasWorkflowV2, CanvasBindingV2, CanvasNodeV2, ProjectAssetSummaryV2 } from "../../../types-v2.ts";
import { CodexCanvasContext, emptyCodexCanvas } from "../codex/context.ts";
import { normalizeFilmCheckV1 } from "../codex/wire.ts";
import final from "../codex/fixtures/film.final.json";
import incomplete from "../codex/fixtures/film.incomplete.json";
import { EditingNodeSurface } from "../canvas/EditingNodeSurface.tsx";
import { AgentCanvasNodeCard } from "../canvas/AgentCanvasNode.tsx";
import { FilmExportLabel } from "./FilmStatus.tsx";
import { FilmChecksContext, useFilmChecks } from "./useFilmChecks.ts";
import { filmProblems, isFinalFilm } from "./filmMessages.ts";

const node = { workflow_id: final.workflow_id, node_id: final.editing_node_id, node_type: "editing" } as CanvasNodeV2;
const workflow = { workflow_id: node.workflow_id, nodes: [node], revision: 2 } as AgentCanvasWorkflowV2;
const completed = normalizeFilmCheckV1(final);
const reloadWorkflow = vi.fn();
const openEditor = vi.fn();

function Canvas({ codex = true, zh = false }: { codex?: boolean; zh?: boolean }) {
  const films = useFilmChecks(workflow, codex);
  return <LocaleProvider initialLocale={zh ? "zh-CN" : "en-US"}>
    <CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex: codex, reloadWorkflow }}>
      <FilmChecksContext.Provider value={films}>
        <EditingNodeSurface node={node} onOpenEditing={openEditor} />
        <FilmExportLabel node={node} exportAssetId={final.export.asset_id} />
      </FilmChecksContext.Provider>
    </CodexCanvasContext.Provider>
  </LocaleProvider>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("Editing in a Codex project", () => {
  it.each([true, false])("names a hand-made render, explains the mismatch and opens its editor (zh=%s)", async zh => {
    const hand = { ...completed, state: "preview" as const,
      hand_cut: { export_asset_id: final.export.asset_id, export_is_current: true },
      problems: ["timeline_edited_by_hand", "export_missing"].map(code => (
        { code, severity: "blocking" as const, shot_number: null, message: "Hand." })),
    };
    vi.spyOn(agentCanvasApi, "getFilm").mockResolvedValue(hand);
    render(<Canvas zh={zh} />);
    expect(await screen.findByText(zh ? /你在编辑器里手动改过时间线，并已导出/ : /changed by hand in the editor and exported there/)).toBeTruthy();
    expect(screen.queryByText(/还没有导出|请在编辑器里导出|not been exported|Export in the editor/)).toBeNull();
    expect(filmProblems({ ...hand, hand_cut: { export_asset_id: null, export_is_current: false } }, zh))
      .toEqual([expect.stringMatching(zh ? /请在编辑器里导出/ : /Export in the editor/)]);
    expect(screen.getAllByText(zh ? "手动剪辑，未核对" : "Hand-made cut, not checked")).toHaveLength(2);
    expect(screen.queryByText(/Finished film|^成片$/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: zh ? "打开剪辑编辑器" : "Open editing editor" }));
    expect(openEditor).toHaveBeenCalledOnce();
    expect(isFinalFilm({ ...completed, hand_cut: hand.hand_cut })).toBe(false);
  });

  it("never labels an unrelated automatic render as the editor's hand-made file", async () => {
    vi.spyOn(agentCanvasApi, "getFilm").mockResolvedValue({
      ...completed, state: "preview", hand_cut: { export_asset_id: "other-file", export_is_current: false },
    });
    render(<Canvas />);
    await act(async () => {});
    expect(screen.getByText("Hand-made cut, not checked")).toBeTruthy();
    expect(screen.getByText("Preview, unfinished")).toBeTruthy();
  });

  it.each([["zh-CN", "正在导出"], ["en-US", "Exporting"]] as const)(
    "shows an active export in %s without flagging the missing or superseded export", async (locale, label) => {
      const running = {
        ...completed, exporting: true, state: "ready_to_export" as const,
        export: { ...final.export, is_current: false },
        problems: ["export_missing", "export_outdated", "clip_outdated"].map(code => ({
          code, severity: "notice" as const, shot_number: code === "clip_outdated" ? 3 : null, message: "Check.",
        })),
      };
      vi.spyOn(agentCanvasApi, "getFilm").mockResolvedValue(running);
      render(<Canvas zh={locale === "zh-CN"} />);
      const check = await screen.findByText(/Shot 3|第 3 镜/);
      const section = check.closest("section")!;
      expect(section.textContent).toContain(label);
      expect(section.textContent).not.toMatch(/还没有导出|重新导出|可以导出|not been exported|Export again|Ready to export|Finished film|成片$/);
    });

  it.each([["zh-CN", "剪辑导出", "预览，未完成", "成片"], ["en-US", "Editing export", "Preview, unfinished", "Finished film"]] as const)(
    "uses the editing binding and only its exact checked version in %s", async (locale, origin, preview, finished) => {
      const exported = { ...node, node_type: "video" as const, node_id: "cut", execution_mode: "source_only" as const,
        creative_role: "general_video" as const, title: "Video", status: "ready" as const, structured_content: {},
        output_asset_id: final.export.asset_id, output_asset_version_id: null, metadata: { source_version_id: final.export.version_id } };
      const binding = { source: { kind: "node_output", source_node_id: node.node_id }, target_node_id: "cut",
        enabled: true, metadata: { origin: "editing_export", asset_id: final.export.asset_id, version_id: final.export.version_id } } as CanvasBindingV2;
      const asset = { source_type: "upload", asset_id: final.export.asset_id, version_id: final.export.version_id,
        media_type: "video", status: "ready", display_name: "Cut" } as ProjectAssetSummaryV2;
      const data = { ...workflow, nodes: [{ ...node, node_id: "other" }, node, exported], bindings: [binding] };
      const get = vi.spyOn(agentCanvasApi, "getFilm").mockImplementation(async (_wf, id) =>
        id === "other" ? { ...completed, editing_node_id: "other" } : { ...completed, state: "preview" });
      function Card({ revision }: { revision: number }) {
        const films = useFilmChecks({ ...data, revision }, true);
        return <LocaleProvider initialLocale={locale}>
          <CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex: true }}>
            <FilmChecksContext.Provider value={films}>
              <AgentCanvasNodeCard node={exported} asset={asset} />
            </FilmChecksContext.Provider>
          </CodexCanvasContext.Provider>
        </LocaleProvider>;
      }
      const page = render(<Card revision={1} />);
      await act(async () => {});
      expect(screen.getByText(origin)).toBeTruthy();
      expect(screen.queryByText(/用户上传|User upload/)).toBeNull();
      expect(await screen.findByText(preview)).toBeTruthy();
      get.mockResolvedValue({ ...completed, export: { ...final.export, version_id: "newer" } });
      await act(async () => page.rerender(<Card revision={2} />));
      expect(screen.getByText(preview)).toBeTruthy();
      get.mockResolvedValue(completed);
      page.rerender(<Card revision={3} />);
      expect(await screen.findByText(finished)).toBeTruthy();
    });

  it("names missing shots and sound, places available clips and refreshes the editing node", async () => {
    const get = vi.spyOn(agentCanvasApi, "getFilm").mockResolvedValue(normalizeFilmCheckV1(incomplete));
    const assemble = vi.spyOn(agentCanvasApi, "assembleFilm").mockResolvedValue({
      changed: true, film: { ...completed, state: "ready_to_export", export: null },
    });
    render(<Canvas zh />);
    expect(await screen.findByText(/第 3 镜/)).toBeTruthy();
    expect(get).toHaveBeenCalledWith(node.workflow_id, node.node_id, expect.any(AbortSignal));
    expect(screen.getByText(/第 5 镜/)).toBeTruthy();
    expect(screen.getByText(/音乐还没完成/)).toBeTruthy();
    expect(screen.getByText("预览，未完成")).toBeTruthy();
    fireEvent.click(screen.getByText("放入已完成的片段"));
    expect(await screen.findByText("可以导出")).toBeTruthy();
    expect(assemble).toHaveBeenCalledWith(node.workflow_id, node.node_id);
    expect(reloadWorkflow).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "打开剪辑编辑器" }));
    expect(openEditor).toHaveBeenCalledOnce();
  });

  it("labels the matching export final only when current, complete and made with finished clips", async () => {
    vi.spyOn(agentCanvasApi, "getFilm").mockResolvedValue(completed);
    render(<Canvas />);
    await waitFor(() => expect(screen.getAllByText("Finished film")).toHaveLength(2));
    expect(isFinalFilm(completed, "older-asset")).toBe(false);
    expect(isFinalFilm(completed, final.export.asset_id, "older-version")).toBe(false);
    expect(isFinalFilm({ ...completed, state: "preview" })).toBe(false);
    expect(isFinalFilm({ ...completed, export: { ...final.export, is_current: false } })).toBe(false);
    expect(isFinalFilm({ ...completed, missing_shot_numbers: [3] })).toBe(false);
    expect(isFinalFilm({ ...completed, shots: [] })).toBe(false);
    expect(isFinalFilm({ ...completed, sound: { ...completed.sound, silent: true } })).toBe(false);
    expect(isFinalFilm({ ...completed, export: { ...final.export, seconds: 30 + 1 / 24 } })).toBe(true);
    expect(isFinalFilm({ ...completed, export: { ...final.export, seconds: 30.1 } })).toBe(false);
    expect(isFinalFilm({ ...completed, shots: [{ ...completed.shots[0], clip_method: "local_composition" }] })).toBe(false);
  });

  it("tells a missing voice from a voice that must be part of the mixed track", () => {
    const issue = { code: "voice_missing", shot_number: null, message: "Voice." };
    const said = (severity: "blocking" | "notice", zh: boolean) =>
      filmProblems({ ...completed, problems: [{ ...issue, severity }] }, zh).join();
    expect(said("blocking", true)).toContain("旁白还没有放进成片");
    expect(said("notice", true)).toContain("确认旁白已经混进去");
    expect(said("blocking", false)).toContain("not in the film yet");
    expect(said("notice", false)).toContain("mixed into it");
  });

  it("names an outdated clip and explains silence only once", () => {
    const silence = { code: "sound_missing", severity: "blocking", shot_number: null, message: "Silent." } as const;
    const said = (...problems: Parameters<typeof filmProblems>[0]["problems"]) =>
      filmProblems({ ...completed, problems }, true);
    expect(said({ code: "clip_outdated", severity: "blocking", shot_number: 3, message: "Old." }))
      .toEqual(["第 3 镜 · 这段视频是用旧的关键帧做的，请重做。"]);
    expect(said({ ...silence, code: "music_missing" }, silence)).toHaveLength(1);
    expect(said({ ...silence, code: "voice_missing" }, { ...silence, shot_number: 2 })).toHaveLength(2);
    expect(said(silence)).toEqual(["缺少声音，请补上音轨。"]);
  });

  it("rechecks a replaced clip even if only the node has advanced, ignoring layout changes", async () => {
    const get = vi.spyOn(agentCanvasApi, "getFilm").mockResolvedValueOnce(completed)
      .mockResolvedValue(normalizeFilmCheckV1(incomplete));
    const clip = { ...node, node_type: "video" as const, node_id: "clip", output_asset_version_id: "v1" };
    const keyframe = { ...clip, node_type: "image" as const, node_id: "keyframe" };
    const initialProps = { ...workflow, nodes: [node, clip, keyframe] };
    const view = renderHook(current => useFilmChecks(current, true), { initialProps });
    await waitFor(() => expect(view.result.current.checks.get(node.node_id)).toBe(completed));
    view.rerender({ ...initialProps, layout_revision: 10 });
    expect(get).toHaveBeenCalledOnce();
    const replaced = { ...clip, output_asset_version_id: "v2" };
    view.rerender({ ...initialProps, nodes: [node, replaced, keyframe] });
    expect(view.result.current.checks.size).toBe(0);
    await waitFor(() => expect(view.result.current.checks.get(node.node_id)?.state).toBe("incomplete"));
    expect(get).toHaveBeenCalledTimes(2);

    // A new keyframe makes the clip outdated without touching it. Its progress alone changes nothing.
    view.rerender({ ...initialProps, nodes: [node, replaced, { ...keyframe, status: "working" }] });
    expect(get).toHaveBeenCalledTimes(2);
    view.rerender({ ...initialProps, nodes: [node, replaced, { ...keyframe, output_asset_version_id: "v2" }] });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
  });

  it("keeps older imported exports marked as previews without a matching film check", () => {
    render(<LocaleProvider initialLocale="en-US">
      <CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex: true }}>
        <FilmExportLabel node={{ ...node, node_type: "video" }} editingExport />
      </CodexCanvasContext.Provider>
    </LocaleProvider>);
    expect(screen.getByText("Preview, unfinished")).toBeTruthy();
  });

  it("keeps the editor usable after a film check error and names shots on a conflict", async () => {
    vi.spyOn(agentCanvasApi, "getFilm").mockRejectedValueOnce({ status: 404 }).mockResolvedValue(completed);
    vi.spyOn(agentCanvasApi, "assembleFilm").mockRejectedValue({ code: "film_shots_missing", details: { missing_shot_numbers: [3, 5] } });
    render(<Canvas />);
    fireEvent.click(await screen.findByText("Retry"));
    fireEvent.click(await screen.findByText("Place finished clips"));
    expect((await screen.findByRole("alert")).textContent).toContain("3, 5");
    expect(screen.getByRole("button", { name: "Open editing editor" })).toHaveProperty("disabled", false);
  });

  it("keeps provider editing unchanged and never requests a film check", () => {
    const get = vi.spyOn(agentCanvasApi, "getFilm");
    render(<Canvas codex={false} />);
    expect(get).not.toHaveBeenCalled();
    expect(screen.queryByText("Film check")).toBeNull();
    expect(screen.queryByText("Preview, unfinished")).toBeNull();
    expect(screen.getByRole("button", { name: "Open editing editor" })).toBeTruthy();
  });
});
