import { NodeToolbar, useStore } from "@xyflow/react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

// Keep the selected node's controls inside the board even when its card is
// close to an edge. Only the active toolbar subscribes to viewport movement.
export function CodexNodeToolbar({ id, children }: { id: string; children: ReactNode }) {
  const [x, y, zoom] = useStore(state => state.transform);
  const width = useStore(state => state.width);
  const height = useStore(state => state.height);
  const node = useStore(state => state.nodeLookup.get(id));
  const content = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = content.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      setSize({ width: element.offsetWidth, height: element.offsetHeight });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const position = node?.internals.positionAbsolute;
  const center = x + ((position?.x ?? 0) + (node?.measured.width ?? 0) / 2) * zoom;
  const top = y + (position?.y ?? 0) * zoom;
  const below = top + ((node?.measured.height ?? 0) + 30) * zoom + 10;
  const maxY = height - size.height - 54;
  const above = top - 32 * zoom - size.height - 10;
  const left = Math.max(8, Math.min(center - size.width / 2, width - size.width - 8));
  const preferred = below <= maxY || above < 8 ? below : above;

  return (
    <NodeToolbar nodeId={id} isVisible className="agent-canvas-node-workbench-toolbar is-codex nodrag nopan nowheel"
      style={{ transform: "none", left, top: Math.max(8, Math.min(preferred, maxY)) }}
      onDoubleClick={event => event.stopPropagation()}>
      <div ref={content}>{children}</div>
    </NodeToolbar>
  );
}
