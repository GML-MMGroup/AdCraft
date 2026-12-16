import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "../../i18n/useTranslation";
import { EditIcon } from "../../icons.tsx";
import type { ProjectListItem } from "./ProjectList.tsx";

type ProjectRenameDialogProps = {
  project: ProjectListItem;
  onClose: () => void;
  onRename: (projectId: string, name: string) => Promise<boolean>;
};

export function ProjectRenameDialog({ project, onClose, onRename }: ProjectRenameDialogProps) {
  const t = useTranslation();
  const [draft, setDraft] = useState(project.name);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [hasError, setHasError] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const errorId = useId();
  const trimmedDraft = draft.trim();
  const canSubmit = Boolean(trimmedDraft) && trimmedDraft !== project.name && !isSubmitting;

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    inputRef.current?.focus();
    inputRef.current?.select();

    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  async function submitRename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    setIsSubmitting(true);
    setHasError(false);
    inputRef.current?.focus();

    try {
      const renamed = await onRename(project.projectId, trimmedDraft);
      if (!renamed) throw new Error("Rename was not accepted");
      onClose();
    } catch {
      setHasError(true);
      setIsSubmitting(false);
      inputRef.current?.focus();
    }
  }

  function closeDialog() {
    if (!isSubmitting) onClose();
  }

  function handleBackdropPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.target === event.currentTarget) closeDialog();
  }

  function handleDialogKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      closeDialog();
      return;
    }
    if (event.key !== "Tab") return;

    const focusable = Array.from(
      dialogRef.current?.querySelectorAll<HTMLElement>(
        "input:not(:disabled), button:not(:disabled)",
      ) ?? [],
    );
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first || !last) return;

    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return createPortal(
    <div className="project-rename-backdrop" onPointerDown={handleBackdropPointerDown}>
      <div
        className="project-rename-dialog"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={isSubmitting}
      >
        <h2 id={titleId}>
          <EditIcon />
          {t("Rename project")}
        </h2>
        <form className="project-rename-form" onSubmit={submitRename}>
          <input
            ref={inputRef}
            type="text"
            aria-label={t("Project name")}
            placeholder={t("Project name")}
            aria-invalid={hasError}
            aria-describedby={hasError ? errorId : undefined}
            value={draft}
            readOnly={isSubmitting}
            autoComplete="off"
            onKeyDown={handleDialogKeyDown}
            onChange={(event) => {
              setDraft(event.target.value);
              setHasError(false);
            }}
          />
          {hasError && (
            <p id={errorId} className="project-rename-error" role="alert">
              {t("Unable to rename this project. Try again.")}
            </p>
          )}
          <div className="project-rename-actions">
            <button
              className="project-rename-action project-rename-action--cancel"
              type="button"
              disabled={isSubmitting}
              onKeyDown={handleDialogKeyDown}
              onClick={closeDialog}
            >
              {t("Cancel")}
            </button>
            <button
              className="project-rename-action project-rename-action--confirm"
              type="submit"
              aria-label={isSubmitting ? t("Renaming project") : undefined}
              disabled={!canSubmit}
              onKeyDown={handleDialogKeyDown}
            >
              {isSubmitting ? <span className="project-rename-spinner" aria-hidden="true" /> : t("Save")}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
