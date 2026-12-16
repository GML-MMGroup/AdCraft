import { useCallback, useRef, useState, type PointerEvent, type ReactElement } from "react";
import type { CanvasPositionV2 } from "../../../types-v2";
import type { AgentAssetSourceNodeSelection } from "./assetSelection";

type Drag = {
  pointerId: number;
  origin: CanvasPositionV2;
  grabOffset: CanvasPositionV2;
  image: ReactElement;
  target: HTMLElement;
  selection: AgentAssetSourceNodeSelection;
  moving: boolean;
};

export function useLibraryAssetDrag(onDrop: (selection: AgentAssetSourceNodeSelection, screen: CanvasPositionV2) => void) {
  const session = useRef<Drag | null>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const [dragImage, setDragImage] = useState<ReactElement | null>(null);

  const cancel = useCallback(() => {
    const drag = session.current;
    session.current = null;
    if (drag?.target.hasPointerCapture(drag.pointerId)) drag.target.releasePointerCapture(drag.pointerId);
    setDragImage(null);
  }, []);

  const start = useCallback((event: PointerEvent<HTMLElement>, selection: AgentAssetSourceNodeSelection, image: ReactElement) => {
    if (!event.isPrimary || event.button !== 0 || session.current) return;
    const bounds = event.currentTarget.querySelector(".workflow-asset-cover")?.getBoundingClientRect();
    if (!bounds || !ghost.current) return;
    ghost.current.style.width = `${bounds.width}px`;
    ghost.current.style.height = `${bounds.height}px`;
    session.current = {
      pointerId: event.pointerId, target: event.currentTarget, selection, image,
      origin: { x: event.clientX, y: event.clientY }, moving: false,
      grabOffset: {
        x: Math.max(0, Math.min(bounds.width, event.clientX - bounds.left)),
        y: Math.max(0, Math.min(bounds.height, event.clientY - bounds.top)),
      },
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }, []);

  function move(event: PointerEvent<HTMLElement>) {
    const drag = session.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.moving) {
      const dx = event.clientX - drag.origin.x;
      const dy = event.clientY - drag.origin.y;
      if (Math.hypot(dx, dy) < 6) return;
      // A vertical touch gesture scrolls the library. A sideways pull lifts the card.
      if (event.pointerType === "touch" && Math.abs(dy) > Math.abs(dx)) return;
      drag.moving = true;
      setDragImage(drag.image);
    }
    if (ghost.current) ghost.current.style.transform = `translate3d(${event.clientX - drag.grabOffset.x}px, ${event.clientY - drag.grabOffset.y}px, 0)`;
  }

  function finish(event: PointerEvent<HTMLElement>) {
    const drag = session.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (event.type === "pointerup" && drag.moving) {
      onDrop(drag.selection, { x: event.clientX, y: event.clientY });
    }
    cancel();
  }

  return { start, cancel, session, ghost, dragImage,
    handlers: { onPointerMove: move, onPointerUp: finish, onPointerCancel: finish, onLostPointerCapture: finish } };
}
