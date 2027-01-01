import type { ReactNode } from "react";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { NodeAssetActions } from "./NodeAssetActions.tsx";
import { NodeWorkbenchError } from "./NodeWorkbenchError.tsx";
import { PromptEditor } from "./PromptEditor.tsx";
import type { NodeWorkbenchDraft } from "./useNodeWorkbenchDraft.ts";
import type { AgentCanvasInlineWorkbenchProps } from "./workbenchTypes.ts";

type Props = Pick<AgentCanvasInlineWorkbenchProps, "node" | "onOpenAssets" | "onUploadReferences"> & {
  draft: NodeWorkbenchDraft;
  details: ReactNode;
};

export function CodexWorkbench({ node, draft, details, onOpenAssets, onUploadReferences }: Props) {
  const t = useTranslation();
  const text = draft.editsTextContent;
  const media = ["video", "image", "audio"].includes(node.node_type);
  const busy = draft.pending || draft.acceptedRunActive;
  return (
    <div className="agent-node-workbench__body codex-workbench">
      <div className="codex-workbench__heading">
        {draft.canHandOver && <span>{t("Handled by Codex")}</span>}
        {details}
      </div>
      <label className="agent-node-workbench__composer">
        <PromptEditor
          ariaLabel={t(text ? node.node_type === "script" ? "Script content" : "Text content" : "Generation prompt")}
          value={text ? draft.textContent : draft.prompt}
          placeholder={text ? undefined : t("What should Codex make?")}
          disabled={draft.pending}
          onChange={event => (text ? draft.setTextContent : draft.setPrompt)(event.currentTarget.value)}
          onBlur={text ? undefined : () => void draft.flushPrompt()}
        />
      </label>
      <NodeWorkbenchError draft={draft} />
      <footer className="agent-node-workbench__footer codex-workbench__actions">
        {media && <NodeAssetActions disabled={draft.pending} onUpload={onUploadReferences} onOpenAssets={onOpenAssets} />}
        {text && <button type="button" disabled={draft.pending || !draft.dirty}
          onClick={() => void draft.save()}>{t("Save changes")}</button>}
        {draft.canHandOver && <button type="button" disabled={busy || !draft.prompt.trim()}
          onClick={() => void draft.run()}>{t("Hand to Codex")}</button>}
      </footer>
    </div>
  );
}
