import { useEffect, useMemo, useState } from "react";

import { PlusIcon, TrashIcon, UploadIcon } from "../../../icons.tsx";
import type { CanvasPositionV2 } from "../../../types-v2.ts";
import type { AgentCanvasVisibleNodeTypeV2 } from "../model/nodeDefaults.ts";
import { AgentCanvasNodePicker } from "./AgentCanvasNodePicker.tsx";
import { useTranslation } from "../../../i18n/useTranslation.ts";

interface AgentCanvasContextMenuBaseProps {
  menuPosition: CanvasPositionV2;
  onClose: () => void;
  onUseCodex?: () => void;
  onRelocate?: (menuPosition: CanvasPositionV2) => void;
}

type AgentCanvasContextMenuProps = AgentCanvasContextMenuBaseProps & (
  | {
    canvasPosition: CanvasPositionV2;
    onCreateNode: (nodeType: AgentCanvasVisibleNodeTypeV2, position: CanvasPositionV2) => void;
    onUploadMedia?: (position: CanvasPositionV2) => void;
    uploading?: boolean;
    onDeleteNode?: never;
  }
  | {
    canvasPosition?: never;
    onCreateNode?: never;
    onUploadMedia?: never;
    uploading?: never;
    onDeleteNode: () => void;
  }
);

const MENU_WIDTH = 212;
const ACTION_MENU_HEIGHT = 58;
const NODE_PICKER_MENU_HEIGHT = 252;
const VIEWPORT_GUTTER = 12;

function boundedMenuPosition(position: CanvasPositionV2, menuHeight: number): CanvasPositionV2 {
  return {
    x: Math.max(VIEWPORT_GUTTER, Math.min(position.x, window.innerWidth - MENU_WIDTH - VIEWPORT_GUTTER)),
    y: Math.max(VIEWPORT_GUTTER, Math.min(position.y, window.innerHeight - menuHeight - VIEWPORT_GUTTER)),
  };
}

export function AgentCanvasContextMenu({
  menuPosition,
  canvasPosition,
  onCreateNode,
  onDeleteNode,
  onUseCodex,
  onUploadMedia,
  uploading = false,
  onClose,
  onRelocate,
}: AgentCanvasContextMenuProps) {
  const t = useTranslation("en-US");
  const [pickerOpen, setPickerOpen] = useState(false);
  const menuHeight = pickerOpen ? NODE_PICKER_MENU_HEIGHT : ACTION_MENU_HEIGHT + (onUploadMedia || onUseCodex ? 42 : 0);
  const boundedPosition = useMemo(
    () => boundedMenuPosition(menuPosition, menuHeight),
    [menuHeight, menuPosition],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <>
      <button
        type="button"
        className="agent-canvas-context-menu__backdrop"
        aria-label={t("Close canvas menu")}
        onClick={onClose}
        onContextMenu={(event) => {
          event.preventDefault();
          setPickerOpen(false);
          onRelocate?.({ x: event.clientX, y: event.clientY });
        }}
      />
      <div
        className="agent-canvas-context-menu"
        role="menu"
        aria-label={t("Canvas actions")}
        style={{ left: boundedPosition.x, top: boundedPosition.y }}
        onContextMenu={(event) => event.preventDefault()}
      >
        {onUseCodex && (
          <button type="button" role="menuitem" className="agent-canvas-context-menu__action" autoFocus onClick={onUseCodex}>
            <PlusIcon /><span>{t("Use Codex for this node")}</span>
          </button>
        )}
        {onDeleteNode ? (
          <button
            type="button"
            className="agent-canvas-context-menu__action"
            role="menuitem"
            autoFocus={!onUseCodex}
            onClick={onDeleteNode}
          >
            <TrashIcon />
            <span>{t("Delete node")}</span>
          </button>
        ) : pickerOpen && canvasPosition && onCreateNode ? (
          <AgentCanvasNodePicker
            className="agent-canvas-node-picker agent-canvas-context-menu__node-picker"
            menuLabel={t("Add node types")}
            onSelect={(nodeType) => onCreateNode(nodeType, canvasPosition)}
          />
        ) : (
          <>
          <button
            type="button"
            className="agent-canvas-context-menu__action"
            role="menuitem"
            autoFocus
            onClick={() => setPickerOpen(true)}
          >
            <PlusIcon />
            <span>{t("Add node")}</span>
          </button>
          {onUploadMedia && canvasPosition ? (
            <button
              type="button"
              className="agent-canvas-context-menu__action"
              role="menuitem"
              disabled={uploading}
              onClick={() => onUploadMedia(canvasPosition)}
            >
              <UploadIcon />
              <span>{uploading ? t("Uploading…") : t("Upload image or video")}</span>
            </button>
          ) : null}
          </>
        )}
      </div>
    </>
  );
}
