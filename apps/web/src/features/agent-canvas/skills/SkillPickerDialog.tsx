import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CloseIcon } from "../../../icons.tsx";
import "../chat/agent-canvas-chat.css";
import "./skill-picker.css";

export function SkillPickerDialog({ label, title, closeLabel, dismissLabel, dismissDisabled = false, onClose, children }: {
  label: string;
  title: string;
  closeLabel: string;
  dismissLabel: string;
  dismissDisabled?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const returnFocus = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      if (returnFocus?.isConnected) returnFocus.focus();
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (!dialog || Array.from(document.querySelectorAll('[role="dialog"]')).at(-1) !== dialog) return;
      if (event.key === "Escape" && !dismissDisabled) onClose();
      if (event.key !== "Tab") return;
      const focusableRadio = dialog.querySelector('input[type="radio"]:checked:enabled')
        ?? dialog.querySelector('input[type="radio"]:enabled');
      const controls = Array.from(dialog.querySelectorAll<HTMLElement>(
        'button:enabled:not([tabindex="-1"]), input:enabled:not([tabindex="-1"]), [tabindex="0"]:not(:disabled)',
      )).filter(control => !(control instanceof HTMLInputElement && control.type === "radio")
        || control === focusableRadio);
      const first = controls[0];
      const last = controls.at(-1);
      if (!dialog.contains(document.activeElement) || !first) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dismissDisabled, onClose]);

  return createPortal(
    <div className="agent-chat__style-overlay brand-skill-picker-overlay">
      <button type="button" className="agent-chat__style-backdrop" aria-label={dismissLabel}
        tabIndex={-1} disabled={dismissDisabled} onClick={onClose} />
      <section ref={dialogRef} className="agent-chat__style-menu brand-skill-picker" role="dialog" aria-modal="true" aria-label={label}>
        <header className="agent-chat__style-menu-header">
          <h2>{title}</h2>
          <button type="button" ref={closeButtonRef} aria-label={closeLabel} disabled={dismissDisabled} onClick={onClose}><CloseIcon /></button>
        </header>
        {children}
      </section>
    </div>,
    document.body,
  );
}
