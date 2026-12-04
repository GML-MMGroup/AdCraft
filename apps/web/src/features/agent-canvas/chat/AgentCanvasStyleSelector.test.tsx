import { LocaleProvider, useLocale } from "../../../i18n/locale.tsx";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { agentCanvasApi, V2ApiError } from "../../../api/agentCanvasApi.ts";
import type { ActiveStyleSkillSummaryV2, VideoSkillCatalogResponseV2 } from "../../../types-v2.ts";
import { __resetStableMediaCacheForTests } from "../../../workflow/stableMediaCache.ts";
import { AgentCanvasStyleSelector } from "./AgentCanvasStyleSelector.tsx";
import { SkillPreview } from "./SkillPreview.tsx";

const activeStyle: ActiveStyleSkillSummaryV2 = {
  skill_run_id: "style-run-1",
  skill_id: "platform-default",
  skill_version: "1.0.0",
  title: "Platform Default",
  summary: "Balanced commercial video direction.",
  category: "commercial-craft",
  creative_direction_snapshot_id: "direction-1",
};

const catalog: VideoSkillCatalogResponseV2 = {
  catalog_version: "1",
  categories: [
    { category_id: "cinematic-narrative", title: "Cinematic Narrative", display_order: 30 },
    { category_id: "commercial-craft", title: "Commercial Craft", display_order: 10 },
  ],
  items: [
    {
      skill_id: "cinematic-poetic-realism",
      version: "1.0.0",
      title: "Cinematic Poetic Realism",
      summary: "A restrained cinematic treatment.",
      category: "cinematic-narrative",
      tags: ["cinematic", "poetic"],
      supported_use_cases: ["brand film"],
      preview: { kind: "image", summary: "Internal preview description.", media_url: "/styles/cinematic.jpg" },
      display_order: 20,
    },
    {
      skill_id: "platform-default",
      version: "1.0.0",
      title: "Platform Default",
      summary: "Balanced commercial video direction.",
      category: "commercial-craft",
      tags: ["commercial"],
      supported_use_cases: ["general advertising"],
      preview: null,
      display_order: 10,
    },
  ],
  next_cursor: null,
};

afterEach(() => {
  cleanup();
  __resetStableMediaCacheForTests();
  vi.restoreAllMocks();
});

describe("AgentCanvasStyleSelector", () => {
  it("follows the interface locale and switches loaded catalog copy without changing identity", async () => {
    const load = vi.spyOn(agentCanvasApi, "listVideoSkills").mockResolvedValue(catalog);
    function LanguageControls() {
      const { setLocale } = useLocale();
      return <><button onClick={() => setLocale("zh-CN")}>中文界面</button><button onClick={() => setLocale("en-US")}>English UI</button></>;
    }
    window.localStorage.removeItem("adcraft.locale");
    render(<LocaleProvider initialLocale="en-US"><LanguageControls /><AgentCanvasStyleSelector
      workflowId="workflow-1" activeStyle={activeStyle} onWorkflowRefresh={vi.fn()} responseLocale="en-US"
    /></LocaleProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Skill" }));
    await screen.findByText("Platform Default");
    fireEvent.click(screen.getByRole("button", { name: "中文界面" }));
    expect(screen.getByRole("button", { name: "商业广告" })).toBeTruthy();
    expect(screen.getByText("平台默认风格")).toBeTruthy();
    expect(screen.getByTitle("采用均衡、清晰的商业影像表达，适配常规广告需求。")).toBeTruthy();
    expect(screen.queryByText("Platform Default")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "English UI" }));
    expect(screen.getByText("Platform Default")).toBeTruthy();
    expect(screen.getByTitle("Balanced commercial video direction.")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
    expect(catalog.items[1].title).toBe("Platform Default");
    window.localStorage.removeItem("adcraft.locale");
  });

  it("reuses the picker for a draft without activating a style Run", async () => {
    vi.spyOn(agentCanvasApi, "listVideoSkills").mockResolvedValue(catalog);
    const activate = vi.spyOn(agentCanvasApi, "createAgentCanvasVideoSkillRun");
    const onSelect = vi.fn();
    render(<AgentCanvasStyleSelector workflowId="workflow-1" activeStyle={null} onWorkflowRefresh={vi.fn()}
      draftSelection={{ selected: null, onSelect }} responseLocale="zh-CN" triggerLabel="选择视听风格" />);
    fireEvent.click(screen.getByRole("button", { name: "选择视听风格" }));
    fireEvent.click(await screen.findByRole("button", { name: /平台默认风格/ }));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ skill_id: "platform-default", version: "1.0.0" }));
    expect(activate).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders the backend-provided Skill preview URL without a frontend Skill map", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("image", { status: 200 }));
    render(
      <SkillPreview
        preview={{
          kind: "image",
          summary: "Public preview.",
          media_url: "/api/v2/video-skills/cinematic/preview?v=1.0.0",
        }}
      />,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/v2/video-skills/cinematic/preview?v=1.0.0",
      expect.objectContaining({ cache: "force-cache", credentials: "same-origin" }),
    ));
    expect(document.querySelector("img")?.getAttribute("loading")).toBe("lazy");
  });

  it("uses the Skill asset for the compact trigger and exposes a Skill tooltip", () => {
    render(
      <AgentCanvasStyleSelector
        workflowId="workflow-1"
        activeStyle={activeStyle}
        onWorkflowRefresh={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Skill" });
    expect(trigger.getAttribute("title")).toBe("Skill");
    expect(trigger.querySelector("img")?.getAttribute("src")).toBe("/imgs/ui-icons/skill.svg");
    expect(trigger.textContent).toBe("");
  });

  it("loads and orders the backend-driven public catalog when opened", async () => {
    vi.spyOn(agentCanvasApi, "listVideoSkills").mockResolvedValue(catalog);

    render(
      <AgentCanvasStyleSelector
        workflowId="workflow-1"
        activeStyle={activeStyle}
        onWorkflowRefresh={vi.fn()}
      />,
    );

    expect(agentCanvasApi.listVideoSkills).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Skill" }));

    const dialog = await screen.findByRole("dialog", { name: "Choose video Style" });
    expect(agentCanvasApi.listVideoSkills).toHaveBeenCalledWith({ limit: 100 });
    const filters = within(dialog).getByRole("group", { name: "Style categories" });
    expect(within(filters).getAllByRole("button").map(button => button.textContent)).toEqual([
      "All",
      "Commercial Craft",
      "Cinematic Narrative",
    ]);
    expect(within(dialog).getByRole("button", { name: /Platform Default/ }).getAttribute(
      "aria-pressed",
    )).toBe("true");
    expect(within(dialog).getByRole("img", { name: "No preview available" })).toBeTruthy();
    expect(within(dialog).queryByText("general advertising")).toBeNull();
    expect(within(dialog).queryByText("commercial")).toBeNull();
    expect(within(dialog).getByText("Choose visual language")).toBeTruthy();
    expect(within(dialog).queryByText("Using · Platform Default")).toBeNull();
  });

  it("renders the Skill picker in a viewport-level modal like Agent Documents", async () => {
    vi.spyOn(agentCanvasApi, "listVideoSkills").mockResolvedValue(catalog);

    render(
      <AgentCanvasStyleSelector
        workflowId="workflow-1"
        activeStyle={activeStyle}
        onWorkflowRefresh={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Skill" }));
    const dialog = await screen.findByRole("dialog", { name: "Choose video Style" });
    const overlay = document.body.querySelector(".agent-chat__style-overlay");

    expect(overlay?.contains(dialog)).toBe(true);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.parentElement).toBe(overlay);
    expect(dialog.matches(".brand-skill-picker")).toBe(true);
    expect(overlay?.matches(".brand-skill-picker-overlay")).toBe(true);
  });

  it("shows the current style in Selected Skills even when another category is open", async () => {
    vi.spyOn(agentCanvasApi, "listVideoSkills").mockResolvedValue(catalog);
    const activate = vi.spyOn(agentCanvasApi, "createAgentCanvasVideoSkillRun");
    render(<AgentCanvasStyleSelector workflowId="workflow-1" activeStyle={activeStyle} onWorkflowRefresh={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Skill" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cinematic Narrative" }));
    fireEvent.click(screen.getByRole("tab", { name: /Selected Skills.*1/ }));
    const panel = screen.getByRole("tabpanel");
    expect(within(panel).getByRole("button", { name: "Platform Default" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(panel).queryByText("Cinematic Poetic Realism")).toBeNull();
    expect(activate).not.toHaveBeenCalled();
  });

  it("keeps an active retired version visible in Selected Skills until a replacement is chosen", async () => {
    vi.spyOn(agentCanvasApi, "listVideoSkills").mockResolvedValue(catalog);
    const previousVersion = { ...activeStyle, skill_version: "0.9.0" };
    render(<AgentCanvasStyleSelector workflowId="workflow-1" activeStyle={previousVersion} onWorkflowRefresh={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Skill" }));
    const selectedTab = await screen.findByRole("tab", { name: /Selected Skills.*1/ });
    expect(screen.getByRole("button", { name: "Platform Default" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(selectedTab);
    const retiredStyle = screen.getByRole("button", { name: "Platform Default" });
    expect(retiredStyle.matches(":disabled")).toBe(true);
    expect(within(retiredStyle).getByText("Unavailable")).toBeTruthy();
  });

  it("shows loading feedback while the catalog is pending", async () => {
    let resolveCatalog!: (value: VideoSkillCatalogResponseV2) => void;
    const pendingCatalog = new Promise<VideoSkillCatalogResponseV2>((resolve) => {
      resolveCatalog = resolve;
    });
    vi.spyOn(agentCanvasApi, "listVideoSkills").mockReturnValue(pendingCatalog);

    render(
      <AgentCanvasStyleSelector
        workflowId="workflow-1"
        activeStyle={activeStyle}
        onWorkflowRefresh={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Skill" }));
    const dialog = await screen.findByRole("dialog", { name: "Choose video Style" });
    expect(within(dialog).getByRole("status").textContent).toBe("Loading Styles…");

    resolveCatalog(catalog);
    await waitFor(() => expect(within(dialog).getByRole("button", { name: /Platform Default/ })).toBeTruthy());
  });

  it("projects each Style as a visual card without internal catalog metadata", async () => {
    vi.spyOn(agentCanvasApi, "listVideoSkills").mockResolvedValue(catalog);

    render(
      <AgentCanvasStyleSelector
        workflowId="workflow-1"
        activeStyle={activeStyle}
        onWorkflowRefresh={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Skill" }));
    const dialog = await screen.findByRole("dialog", { name: "Choose video Style" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cinematic Narrative" }));

    const option = within(dialog).getByRole("button", { name: /Cinematic Poetic Realism/ });
    expect(option.className).toContain("brand-skill-gallery__card");
    expect(option.querySelector("img")?.getAttribute("src")).toBe("/styles/cinematic.jpg");
    expect(option.getAttribute("title")).toBe("A restrained cinematic treatment.");
    expect(within(option).queryByText("Internal preview description.")).toBeNull();
    expect(within(option).queryByText("cinematic")).toBeNull();
    expect(within(option).queryByText("brand film")).toBeNull();
    expect(within(option).queryByText("1.0.0")).toBeNull();
  });

  it("uses a film placeholder when a Style has no public preview", async () => {
    vi.spyOn(agentCanvasApi, "listVideoSkills").mockResolvedValue(catalog);

    render(
      <AgentCanvasStyleSelector
        workflowId="workflow-1"
        activeStyle={activeStyle}
        onWorkflowRefresh={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Skill" }));
    const dialog = await screen.findByRole("dialog", { name: "Choose video Style" });
    const card = within(dialog).getByRole("button", { name: "Platform Default" });
    expect(within(card).getByRole("img", { name: "No preview available" })).toBeTruthy();
  });

  it("never renders a Skill search box, even for a large catalog", async () => {
    const largeCatalog: VideoSkillCatalogResponseV2 = {
      ...catalog,
      items: Array.from({ length: 9 }, (_, index) => ({
        ...catalog.items[0],
        skill_id: `cinematic-${index}`,
        title: `Cinematic ${index}`,
        display_order: index,
      })),
    };
    vi.spyOn(agentCanvasApi, "listVideoSkills").mockResolvedValue(largeCatalog);

    render(
      <AgentCanvasStyleSelector
        workflowId="workflow-1"
        activeStyle={activeStyle}
        onWorkflowRefresh={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Skill" }));
    const dialog = await screen.findByRole("dialog", { name: "Choose video Style" });
    expect(within(dialog).queryByRole("searchbox")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cinematic Narrative" }));
    expect(within(dialog).getAllByText(/^Cinematic \d+$/)).toHaveLength(9);
  });

  it("loads all catalog pages and deduplicates stable Skill versions", async () => {
    const listVideoSkills = vi.spyOn(agentCanvasApi, "listVideoSkills")
      .mockResolvedValueOnce({
        ...catalog,
        items: [catalog.items[1]!],
        next_cursor: "page-2",
      })
      .mockResolvedValueOnce({
        ...catalog,
        items: [catalog.items[1]!, catalog.items[0]!],
        next_cursor: null,
      });

    render(
      <AgentCanvasStyleSelector
        workflowId="workflow-1"
        activeStyle={activeStyle}
        onWorkflowRefresh={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Skill" }));
    const dialog = await screen.findByRole("dialog", { name: "Choose video Style" });

    expect(listVideoSkills).toHaveBeenNthCalledWith(1, { limit: 100 });
    expect(listVideoSkills).toHaveBeenNthCalledWith(2, { limit: 100, cursor: "page-2" });
    expect(within(dialog).getAllByRole("button", { name: /Platform Default/ })).toHaveLength(1);

    fireEvent.click(within(dialog).getByRole("button", { name: "Cinematic Narrative" }));
    expect(within(dialog).getByRole("button", { name: /Cinematic Poetic Realism/ })).toBeTruthy();
  });

  it("activates one Style with the current run and refreshes the Workflow", async () => {
    vi.spyOn(agentCanvasApi, "listVideoSkills").mockResolvedValue(catalog);
    const activate = vi.spyOn(agentCanvasApi, "createAgentCanvasVideoSkillRun").mockResolvedValue({
      skill_run_id: "style-run-2",
      workflow_id: "workflow-1",
      skill_id: "cinematic-poetic-realism",
      skill_version: "1.0.0",
      source_skill_run_id: "style-run-1",
      status: "active",
      active_creative_direction_snapshot_id: "direction-2",
      public_skill: catalog.items[0]!,
      created_at: "2026-08-05T01:00:00Z",
      updated_at: null,
    });
    const refreshWorkflow = vi.fn().mockResolvedValue(undefined);

    render(
      <AgentCanvasStyleSelector
        workflowId="workflow-1"
        activeStyle={activeStyle}
        onWorkflowRefresh={refreshWorkflow}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Skill" }));
    const dialog = await screen.findByRole("dialog", { name: "Choose video Style" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cinematic Narrative" }));
    fireEvent.click(within(dialog).getByRole("button", { name: /Cinematic Poetic Realism/ }));

    await waitFor(() => expect(activate).toHaveBeenCalledOnce());
    expect(activate).toHaveBeenCalledWith(
      "workflow-1",
      {
        skill_id: "cinematic-poetic-realism",
        skill_version: "1.0.0",
        source_skill_run_id: "style-run-1",
      },
      expect.stringMatching(/^style-/),
    );
    await waitFor(() => expect(refreshWorkflow).toHaveBeenCalledOnce());
  });

  it("refreshes authoritative state and keeps the picker open on activation conflict", async () => {
    vi.spyOn(agentCanvasApi, "listVideoSkills").mockResolvedValue(catalog);
    vi.spyOn(agentCanvasApi, "createAgentCanvasVideoSkillRun").mockRejectedValue(new V2ApiError({
      status: 409,
      code: "style_skill_activation_conflict",
      message: "The active Style changed in another session.",
      details: {},
      violations: [],
      suggestedActions: [],
      payload: null,
    }));
    const refreshWorkflow = vi.fn().mockResolvedValue(undefined);

    render(
      <AgentCanvasStyleSelector
        workflowId="workflow-1"
        activeStyle={activeStyle}
        onWorkflowRefresh={refreshWorkflow}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Skill" }));
    const dialog = await screen.findByRole("dialog", { name: "Choose video Style" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cinematic Narrative" }));
    fireEvent.click(within(dialog).getByRole("button", { name: /Cinematic Poetic Realism/ }));

    await waitFor(() => expect(refreshWorkflow).toHaveBeenCalledOnce());
    expect(screen.getByRole("dialog", { name: "Choose video Style" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/changed in another session/i);
  });

  it("keeps a bounded conflict message when authoritative refresh also fails", async () => {
    vi.spyOn(agentCanvasApi, "listVideoSkills").mockResolvedValue(catalog);
    vi.spyOn(agentCanvasApi, "createAgentCanvasVideoSkillRun").mockRejectedValue(new V2ApiError({
      status: 409,
      code: "style_skill_activation_conflict",
      message: "The active Style changed in another session.",
      details: {},
      violations: [],
      suggestedActions: [],
      payload: null,
    }));
    const refreshWorkflow = vi.fn().mockRejectedValue(new Error("Workflow refresh failed."));

    render(
      <AgentCanvasStyleSelector
        workflowId="workflow-1"
        activeStyle={activeStyle}
        onWorkflowRefresh={refreshWorkflow}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Skill" }));
    const dialog = await screen.findByRole("dialog", { name: "Choose video Style" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cinematic Narrative" }));
    fireEvent.click(within(dialog).getByRole("button", { name: /Cinematic Poetic Realism/ }));

    await waitFor(() => expect(refreshWorkflow).toHaveBeenCalledOnce());
    expect((await screen.findByRole("alert")).textContent).toContain(
      "The active Style changed in another session.",
    );
    expect(screen.getByRole("dialog", { name: "Choose video Style" })).toBeTruthy();
  });
});
