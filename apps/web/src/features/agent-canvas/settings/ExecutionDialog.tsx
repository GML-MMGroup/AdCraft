import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import "./agent-canvas-settings.css";

export function ExecutionDialog({ title, onDismiss, children, descriptionId }: {
  title: string;
  onDismiss: () => void;
  children: ReactNode;
  descriptionId?: string;
}) {
  const t = useTranslation();
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current!;
    if (dialog.showModal) dialog.showModal();
    else dialog.open = true;

    // A billing prompt can sit above another canvas dialog.
    const stopShortcuts = (event: KeyboardEvent) => event.stopPropagation();
    dialog.addEventListener("keydown", stopShortcuts);
    return () => {
      dialog.removeEventListener("keydown", stopShortcuts);
      dialog.close?.();
    };
  }, []);

  return createPortal(
    <dialog ref={ref} className="agent-execution-dialog"
      aria-labelledby={titleId} aria-describedby={descriptionId} aria-modal="true"
      onCancel={event => { event.preventDefault(); event.stopPropagation(); onDismiss(); }}>
      <header>
        <h2 id={titleId}>{title}</h2>
        <button type="button" aria-label={t("Close")} onClick={onDismiss}><X size={16} aria-hidden="true" /></button>
      </header>
      {children}
    </dialog>,
    document.body,
  );
}
