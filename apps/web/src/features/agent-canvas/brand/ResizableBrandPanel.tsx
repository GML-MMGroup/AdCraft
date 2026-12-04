import { useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode, type PointerEvent } from "react";

import { brandPanelMaxWidth } from "./brandPanelResize";

const DEFAULT_WIDTH = 360;

/** Owns sizing only; decision content and production state stay independent. */
type BrandPanelProps = Pick<HTMLAttributes<HTMLDivElement>, "id" | "onPointerEnter" | "onPointerLeave" | "onFocus" | "onBlur"> & {
  children: ReactNode;
  hidden?: boolean;
};

export function ResizableBrandPanel({ children, hidden = false, ...panelProps }: BrandPanelProps) {
  const root = useRef<HTMLDivElement>(null);
  const session = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const widthRef = useRef(DEFAULT_WIDTH);
  const maxRef = useRef(520);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [maxWidth, setMaxWidth] = useState(520);
  const [dragging, setDragging] = useState(false);

  function apply(value: number) {
    const next = Math.round(Math.max(260, Math.min(maxRef.current, value)));
    widthRef.current = next;
    setWidth(next);
    root.current?.parentElement?.style.setProperty("--brand-panel-width", `${next}px`);
  }

  useLayoutEffect(() => {
    const host = root.current?.parentElement;
    if (!host) return;
    const measure = () => {
      const railWidth = host.querySelector(".workflow-rail")?.getBoundingClientRect().width ?? 0;
      maxRef.current = brandPanelMaxWidth(host.getBoundingClientRect().width - railWidth);
      setMaxWidth(maxRef.current);
      apply(widthRef.current);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    measure();
    return () => {
      observer.disconnect();
      host.style.removeProperty("--brand-panel-width");
    };
  }, []);

  function stop(event: PointerEvent<HTMLDivElement>) {
    if (session.current?.pointer !== event.pointerId) return;
    session.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  return <div ref={root} hidden={hidden} {...panelProps}
    className={`brand-panel-shell${dragging ? " is-resizing" : ""}`}>
    {children}
    {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex -- WAI-ARIA window splitter: focusable separator with arrow-key sizing. */}
    <div className="brand-panel-resize" role="separator" tabIndex={0}
      aria-label="Resize brand decision panel" aria-orientation="vertical"
      aria-valuemin={260} aria-valuemax={maxWidth} aria-valuenow={width}
      onPointerDown={event => {
        if (event.button !== 0 || session.current) return;
        session.current = { pointer: event.pointerId, x: event.clientX, width: widthRef.current };
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
        event.preventDefault();
      }}
      onPointerMove={event => {
        const start = session.current;
        if (start?.pointer !== event.pointerId) return;
        apply(start.width + event.clientX - start.x);
        event.preventDefault();
      }}
      onPointerUp={stop} onPointerCancel={stop} onLostPointerCapture={stop}
      onKeyDown={event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        apply(event.key === "Home" ? 260 : event.key === "End" ? maxRef.current : widthRef.current + (event.key === "ArrowRight" ? 24 : -24));
        event.preventDefault();
      }}
    />
  </div>;
}
