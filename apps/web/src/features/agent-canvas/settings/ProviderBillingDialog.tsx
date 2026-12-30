import { useId } from "react";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { ExecutionDialog } from "./ExecutionDialog.tsx";

export function ProviderBillingDialog({ scope, open, disabled, onCancel, onConfirm }: {
  scope: "node" | "project" | "run";
  open: boolean;
  disabled?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslation();
  const descriptionId = useId();
  if (!open) return null;

  return (
    <ExecutionDialog
      title={t(scope === "run" ? "Run this node with a paid provider?"
        : scope === "node" ? "Use paid model services for this node?" : "Use paid model services for this project?")}
      onDismiss={onCancel} descriptionId={descriptionId}>
      <p id={descriptionId}>{t(scope === "run"
        ? "Your provider may charge for this run. Your approval applies to this attempt only."
        : scope === "node"
        ? "Your provider may charge for generation and retries on this node. Other nodes keep their settings."
        : "Your provider may charge for planning, text, images, video and audio. Nodes with their own settings keep them.")}</p>
      <footer>
        <button type="button" onClick={onCancel}>{t("Cancel")}</button>
        <button type="button" className="is-primary" disabled={disabled} onClick={onConfirm}>{t("Allow provider charges")}</button>
      </footer>
    </ExecutionDialog>
  );
}
