import { NodeWorkbenchFeedback } from "./NodeWorkbenchFeedback.tsx";
import { Link } from "react-router-dom";

import type { NodeWorkbenchDraft } from "./useNodeWorkbenchDraft.ts";
import type { CanvasNodeErrorV2 } from "../../../types-v2.ts";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { localizeCanvasError } from "../canvas/canvasErrorMessage.ts";
import { referencePrivacyRejection, REFERENCE_IMAGE_REJECTION_MESSAGE } from "./referenceImageRejection.ts";

function executionErrorMessage(message: string, t: ReturnType<typeof useTranslation>): string {
  const rejection = referencePrivacyRejection(message);
  if (rejection?.mediaType === "video") {
    return t("The provider flagged the reference video as possibly containing a real person. Choose a different reference video.");
  }
  if (rejection?.mediaType === "image") return REFERENCE_IMAGE_REJECTION_MESSAGE;
  const detail = message.split(/\r?\npayload=/, 1)[0] ?? "";
  if (/\bSetLimitExceeded\b/i.test(detail)) {
    return "The model's usage limit was reached (SetLimitExceeded). Check its usage limit and Safe Experience Mode in the Ark console before running again.";
  }
  const maxSeconds = /\bvideo duration(?: \(seconds\))?(?: specified in the request)? must be less than or equal to (\d{1,5}(?:\.\d{1,4})?)\b/i.exec(detail)?.[1];
  if (maxSeconds && /\bcontent\[\d+\]|\br2v\b|\breference video\b/i.test(detail)) {
    return t("Trim the reference video to {limit} seconds or less, or use segmented generation in Remake a video.", { limit: maxSeconds });
  }
  const minPixels = /video pixel count[^\n]{0,120}?greater than or equal to (\d{1,9})\b/i.exec(detail)?.[1];
  if (minPixels) {
    return t("The reference video is too small. Use at least {pixels} pixels per frame (width × height).", { pixels: minPixels });
  }
  const hint = detail.match(/^user_action=(.+)$/m)?.[1]?.trim();
  if (hint) return hint.length > 320 ? `${hint.slice(0, 319)}…` : hint;
  if (/media_api_failed:|\b(?:endpoint|response_body|payload)=/.test(message) || message.length > 500) {
    return "Generation failed. Check the provider settings before running this node again.";
  }
  return message.trim() || "Generation failed.";
}

export function NodeWorkbenchError({ draft, executionError }: {
  draft: NodeWorkbenchDraft;
  executionError?: CanvasNodeErrorV2 | null;
}) {
  const t = useTranslation("en-US");
  if (draft.promptSaveStatus === "conflict") {
    return (
      <NodeWorkbenchFeedback>
        <div className="agent-node-workbench__error" role="alert">
          <span>{t("This prompt was changed elsewhere. Review the latest workflow before continuing.")}</span>
          <button
            type="button"
            disabled={draft.pending}
            onClick={() => void draft.retryPromptSave()}
          >
            {t("Retry local prompt")}
          </button>
          <button
            type="button"
            disabled={draft.pending}
            onClick={() => {
              draft.discardPromptChanges();
              void draft.refreshWorkflow?.();
            }}
          >
            {t("Discard local prompt")}
          </button>
        </div>
      </NodeWorkbenchFeedback>
    );
  }
  const message = draft.error ?? (executionError ? executionErrorMessage(executionError.message, t) : null);
  if (!message) {
    return !draft.usesCodex && draft.promptSaveStatus === "saved" && draft.prompt.trim()
      ? <p className="agent-node-workbench__prompt-saved" role="status">{t("Prompt ready · direct-ready")}</p>
      : null;
  }
  const action = draft.error ? draft.errorAction : null;
  return (
    <NodeWorkbenchFeedback>
      <p className="agent-node-workbench__error" role="alert">
        <span>{localizeCanvasError(message, t)}</span>
        {action === "open_api_space" ? <Link to="/api-space">{t("Configure provider")}</Link> : null}
        {action === "sync_models" ? <Link to="/api-space">{t("Sync models")}</Link> : null}
        {action === "choose_model" ? <span> {t("Choose a compatible model below.")}</span> : null}
      </p>
    </NodeWorkbenchFeedback>
  );
}
