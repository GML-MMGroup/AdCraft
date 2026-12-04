import { useEffect, useRef, type FocusEvent, type PointerEvent } from "react";

/** Share a short exit delay between a toolbar trigger and its panel across the rail gutter. */
export function useToolbarHover(onPreview: (open: boolean) => void) {
  const closeTimer = useRef<number | undefined>(undefined);
  const pointerInside = useRef(false);
  useEffect(() => {
    const close = () => onPreview(false);
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    document.addEventListener("keydown", escape);
    window.addEventListener("blur", close);
    return () => {
      window.clearTimeout(closeTimer.current);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("blur", close);
    };
  }, [onPreview]);

  function scheduleClose(region: HTMLElement) {
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      if (!pointerInside.current && !region.matches(":focus-visible") && !region.querySelector(":focus-visible")) onPreview(false);
    }, 180);
  }

  return {
    onPointerEnter(event: PointerEvent<HTMLElement>) {
      if (event.pointerType === "touch" || event.buttons !== 0) return;
      pointerInside.current = true;
      window.clearTimeout(closeTimer.current);
      onPreview(true);
    },
    onPointerLeave(event: PointerEvent<HTMLElement>) {
      if (event.pointerType === "touch") return;
      pointerInside.current = false;
      scheduleClose(event.currentTarget);
    },
    onFocus() { window.clearTimeout(closeTimer.current); },
    onBlur(event: FocusEvent<HTMLElement>) {
      if (!event.currentTarget.contains(event.relatedTarget)) scheduleClose(event.currentTarget);
    },
  };
}
