import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocaleProvider } from "../../../i18n/locale.tsx";
import { AgentCanvasContextMenu } from "./AgentCanvasContextMenu.tsx";

afterEach(() => cleanup());

describe("AgentCanvasContextMenu", () => {
  it("uses the translated node type in both the picker label and accessible name", () => {
    render(
      <LocaleProvider initialLocale="zh-CN">
        <AgentCanvasContextMenu menuPosition={{ x: 240, y: 180 }} canvasPosition={{ x: 84, y: 132 }}
          onCreateNode={vi.fn()} onClose={vi.fn()} />
      </LocaleProvider>,
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "添加节点" }));
    expect(screen.getByRole("menuitem", { name: "添加视频节点" }).textContent).toBe("视频");
  });

  it("shows one shared-style Delete node action for a node context menu", () => {
    const onDeleteNode = vi.fn();

    render(
      <AgentCanvasContextMenu
        menuPosition={{ x: 240, y: 180 }}
        onDeleteNode={onDeleteNode}
        onClose={vi.fn()}
      />,
    );

    const deleteAction = screen.getByRole("menuitem", { name: "Delete node" });
    expect(deleteAction.className).toBe("agent-canvas-context-menu__action");
    expect(screen.queryByRole("menuitem", { name: "Add node" })).toBeNull();

    fireEvent.click(deleteAction);
    expect(onDeleteNode).toHaveBeenCalledOnce();
  });

  it("opens the shared node picker from Add node and creates at the context position", () => {
    const onCreateNode = vi.fn();

    render(
      <AgentCanvasContextMenu
        menuPosition={{ x: 240, y: 180 }}
        canvasPosition={{ x: 84, y: 132 }}
        onCreateNode={onCreateNode}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole("menuitem", { name: "Add node" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Add Image node" })).toBeNull();

    fireEvent.click(screen.getByRole("menuitem", { name: "Add node" }));
    const editing = screen.getByRole("menuitem", { name: "Add Editing node" });
    expect(editing.querySelector(".agent-canvas-node-icon")?.getAttribute("data-icon-source")).toBe("/imgs/node-icons/scissors.svg");
    fireEvent.click(screen.getByRole("menuitem", { name: "Add Script node" }));

    expect(onCreateNode).toHaveBeenCalledWith("script", { x: 84, y: 132 });
  });

  it("offers local image or video upload at the context position", () => {
    const onUploadMedia = vi.fn();
    render(
      <AgentCanvasContextMenu
        menuPosition={{ x: 240, y: 180 }}
        canvasPosition={{ x: 84, y: 132 }}
        onCreateNode={vi.fn()}
        onUploadMedia={onUploadMedia}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("menuitem", { name: "Upload image or video" }));
    expect(onUploadMedia).toHaveBeenCalledExactlyOnceWith({ x: 84, y: 132 });
  });

  it("closes when Escape is pressed or the backdrop is clicked", () => {
    const onClose = vi.fn();

    render(
      <AgentCanvasContextMenu
        menuPosition={{ x: 240, y: 180 }}
        canvasPosition={{ x: 84, y: 132 }}
        onCreateNode={vi.fn()}
        onClose={onClose}
      />,
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Close canvas menu" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("moves the single menu to the latest right-click position and resets its picker", () => {
    const onRelocate = vi.fn();

    render(
      <AgentCanvasContextMenu
        menuPosition={{ x: 240, y: 180 }}
        canvasPosition={{ x: 84, y: 132 }}
        onCreateNode={vi.fn()}
        onClose={vi.fn()}
        onRelocate={onRelocate}
      />,
    );

    fireEvent.click(screen.getByRole("menuitem", { name: "Add node" }));
    expect(screen.getByRole("menuitem", { name: "Add Image node" })).toBeTruthy();

    fireEvent.contextMenu(screen.getByRole("button", { name: "Close canvas menu" }), {
      clientX: 520,
      clientY: 340,
    });

    expect(onRelocate).toHaveBeenCalledWith({ x: 520, y: 340 });
    expect(screen.getByRole("menuitem", { name: "Add node" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Add Image node" })).toBeNull();
  });

  it("keeps the expanded node picker inside the viewport", () => {
    render(
      <AgentCanvasContextMenu
        menuPosition={{ x: 9999, y: 9999 }}
        canvasPosition={{ x: 84, y: 132 }}
        onCreateNode={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const menu = screen.getByRole("menu", { name: "Canvas actions" });
    expect(menu.style.left).toBe("800px");
    expect(menu.style.top).toBe("698px");

    fireEvent.click(screen.getByRole("menuitem", { name: "Add node" }));
    expect(menu.style.top).toBe("504px");
  });
});
