import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { LocaleProvider } from "../i18n/locale";
import { ProjectsPage } from "./ProjectsPage.tsx";

const fixture = vi.hoisted(() => ({
  listAgentCanvasProjectAssets: vi.fn(),
  openProject: vi.fn(),
  renameProject: vi.fn(),
}));

vi.mock("../api/agentCanvasApi.ts", () => ({
  agentCanvasApi: {
    listAgentCanvasProjectAssets: fixture.listAgentCanvasProjectAssets,
  },
}));

vi.mock("../AppContextValue", () => ({
  useApp: () => ({
    savedProjects: [
      {
        project_id: "project-1",
        workflow_id: "workflow-1",
        name: "Summer launch",
        is_favorite: false,
        updated_at: "2026-07-24T08:00:00Z",
        cover_asset_id: null,
      },
    ],
    startNewProject: vi.fn(),
    openProject: fixture.openProject,
    moveProjectToTrash: vi.fn(async () => true),
    renameProject: fixture.renameProject,
    toggleProjectFavorite: vi.fn(async () => true),
  }),
}));

function openRenameDialog() {
  const trigger = screen.getByRole("button", { name: "Rename Summer launch" });
  fireEvent.click(trigger);
  return trigger;
}

describe("ProjectsPage project rename", () => {
  beforeEach(() => {
    fixture.listAgentCanvasProjectAssets.mockResolvedValue({ assets: [] });
    fixture.openProject.mockResolvedValue(true);
    fixture.renameProject.mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("renders single-layer glass project controls without a toolbar create button", () => {
    render(<ProjectsPage navigate={vi.fn()} />);

    const toolbar = document.querySelector(".projects-toolbar");
    expect(toolbar).toBeTruthy();
    expect(document.querySelector(".page-toolbar")).toBeNull();
    expect(toolbar?.querySelectorAll(".clear-glass-control")).toHaveLength(4);
    expect(screen.getByRole("button", { name: "Select" })).toBeTruthy();
    expect(toolbar?.querySelector(".toolbar-new-project")).toBeNull();
    expect(screen.getByPlaceholderText("Search projects").classList.contains("is-active")).toBe(true);

    const createProjectCard = screen.getByRole("button", { name: "New Project" });
    expect(createProjectCard.classList.contains("create-card--new-project")).toBe(true);
    expect(createProjectCard.classList.contains("clear-glass-control")).toBe(true);
    expect(screen.getByText(new Date("2026-07-24T08:00:00Z").toLocaleDateString())).toBeTruthy();
    expect(screen.queryByText(/Last worked/i)).toBeNull();
    expect(screen.queryByText("Draft")).toBeNull();
    expect(screen.queryByText("Open")).toBeNull();
  });

  it("keeps progressive blur on the cover and stable on hover", () => {
    const styles = readFileSync(resolve(process.cwd(), "src/pages/projects.css"), "utf8");
    const hoverRule = styles.match(/\.project-card:is\(:hover, :has\(\.project-card-open:focus-visible\)\)\s*\{([\s\S]*?)\n\}/m)?.[1];
    const layers = [...styles.matchAll(/\.project-preview-image::(?:before|after)\s*\{([^}]+)\}/g)]
      .map((match) => match[1]);

    expect(layers).toHaveLength(2);
    for (const layer of layers) {
      expect(layer).toContain("linear-gradient(transparent");
    }
    const [upper, lower] = layers.map((layer) => Number(layer.match(/blur\((\d+)px\)/)?.[1]));
    expect(upper).toBeGreaterThan(0);
    expect(lower).toBeGreaterThan(upper);
    expect(styles).toContain("background: var(--project-cover, none)");
    expect(styles).toContain("mask-image: var(--cover-mask)");
    expect(hoverRule).not.toContain("backdrop-filter");
    expect(hoverRule).not.toContain("background:");

    const virtualCreateRule = styles.match(/\.project-list-virtual__item > \.create-card\s*\{([\s\S]*?)\n\}/m)?.[1];
    expect(virtualCreateRule).toContain("width: 100%");
  });

  it("navigates immediately without waiting for the complete workflow", () => {
    const navigate = vi.fn();
    fixture.openProject.mockReturnValueOnce(new Promise(() => {}));
    render(<ProjectsPage navigate={navigate} />);

    fireEvent.click(document.querySelector(".project-card-open") as HTMLElement);

    expect(navigate).toHaveBeenCalledWith("workflow", { projectId: "project-1" });
    expect(fixture.openProject).not.toHaveBeenCalled();
  });

  it("opens the rename dialog directly from the button after the project name", () => {
    const promptSpy = vi.spyOn(window, "prompt");
    const navigate = vi.fn();
    render(<ProjectsPage navigate={navigate} />);

    const trigger = screen.getByRole("button", { name: "Rename Summer launch" });
    expect(screen.getByRole("heading", { name: "Summer launch" }).nextElementSibling).toBe(trigger);
    expect(trigger.closest(".project-card-open")).toBeNull();
    expect(trigger.querySelector("svg")).toBeTruthy();
    expect(trigger.textContent?.trim()).toBe("");
    fireEvent.click(trigger);

    expect(navigate).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Rename project" })).toBeTruthy();
    const input = screen.getByRole("textbox", { name: "Project name" }) as HTMLInputElement;
    expect(input.value).toBe("Summer launch");
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);

    const cancel = screen.getByRole("button", { name: "Cancel" });
    const save = screen.getByRole("button", { name: "Save" });
    expect(cancel.textContent).toBe("Cancel");
    expect(save.textContent).toBe("Save");
    expect(save.hasAttribute("disabled")).toBe(true);

    fireEvent.click(cancel);
    expect(screen.queryByRole("dialog", { name: "Rename project" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("localizes the dialog and keeps the error associated with the field until the next edit", async () => {
    fixture.renameProject.mockResolvedValueOnce(false);
    render(
      <LocaleProvider initialLocale="zh-CN">
        <ProjectsPage navigate={vi.fn()} />
      </LocaleProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "重命名Summer launch" }));

    expect(screen.getByRole("dialog", { name: "重命名项目" })).toBeTruthy();
    const input = screen.getByRole("textbox", { name: "项目名称" });
    const save = screen.getByRole("button", { name: "保存" });
    expect(screen.getByRole("button", { name: "取消" })).toBeTruthy();
    fireEvent.change(input, { target: { value: "夏日新品" } });
    fireEvent.click(save);

    const error = await screen.findByRole("alert");
    expect(error.textContent).toBe("无法重命名项目，请重试。");
    expect(input.getAttribute("aria-describedby")).toBe(error.id);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(input, { target: { value: "  " } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input.hasAttribute("aria-describedby")).toBe(false);
    expect(input.getAttribute("aria-invalid")).toBe("false");
    expect(save.hasAttribute("disabled")).toBe(true);
  });

  it("trims and submits a changed name, then closes the dialog", async () => {
    render(<ProjectsPage navigate={vi.fn()} />);
    openRenameDialog();

    const input = screen.getByRole("textbox", { name: "Project name" });
    fireEvent.change(input, { target: { value: "  Autumn campaign  " } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await waitFor(() => {
      expect(fixture.renameProject).toHaveBeenCalledWith("project-1", "Autumn campaign");
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Rename project" })).toBeNull();
    });
  });

  it("supports Escape cancellation and restores focus to the rename button", async () => {
    render(<ProjectsPage navigate={vi.fn()} />);
    const trigger = openRenameDialog();

    fireEvent.keyDown(screen.getByRole("textbox", { name: "Project name" }), { key: "Escape" });

    expect(screen.queryByRole("dialog", { name: "Rename project" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(fixture.renameProject).not.toHaveBeenCalled();
  });

  it("keeps keyboard focus inside the dialog in both tab directions", () => {
    render(<ProjectsPage navigate={vi.fn()} />);
    openRenameDialog();

    const input = screen.getByRole("textbox", { name: "Project name" });
    fireEvent.change(input, { target: { value: "Autumn campaign" } });
    const confirm = screen.getByRole("button", { name: "Save" });

    confirm.focus();
    fireEvent.keyDown(confirm, { key: "Tab" });
    expect(document.activeElement).toBe(input);

    input.focus();
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(confirm);
  });

  it("keeps the input focused and read-only while a rename request is pending", async () => {
    let resolveRename: ((value: boolean) => void) | undefined;
    fixture.renameProject.mockReturnValueOnce(new Promise<boolean>((resolve) => {
      resolveRename = resolve;
    }));
    render(<ProjectsPage navigate={vi.fn()} />);
    openRenameDialog();

    const input = screen.getByRole("textbox", { name: "Project name" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Autumn campaign" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await waitFor(() => expect(input.readOnly).toBe(true));
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole("button", { name: "Renaming project" }).hasAttribute("disabled")).toBe(true);

    resolveRename?.(true);
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Rename project" })).toBeNull();
    });
  });

  it("closes from the backdrop and restores the page scroll state", () => {
    document.body.style.overflow = "auto";
    render(<ProjectsPage navigate={vi.fn()} />);
    openRenameDialog();

    const dialog = screen.getByRole("dialog", { name: "Rename project" });
    const backdrop = dialog.parentElement as HTMLDivElement;
    expect(backdrop.parentElement).toBe(document.body);
    expect(document.body.style.overflow).toBe("hidden");

    fireEvent.pointerDown(backdrop);

    expect(screen.queryByRole("dialog", { name: "Rename project" })).toBeNull();
    expect(document.body.style.overflow).toBe("auto");
  });

  it("keeps the draft open and reports an inline error when rename fails", async () => {
    fixture.renameProject.mockRejectedValueOnce(new Error("request failed"));
    render(<ProjectsPage navigate={vi.fn()} />);
    openRenameDialog();

    const input = screen.getByRole("textbox", { name: "Project name" });
    fireEvent.change(input, { target: { value: "Campaign retry" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Rename project" })).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe("Campaign retry");
  });
});
