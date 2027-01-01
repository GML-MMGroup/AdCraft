import { useEffect, useRef, useState } from "react";

import { agentCanvasApi, isV2ApiError } from "../../../api/agentCanvasApi.ts";
import type { UiMessageKey } from "../../../i18n/uiMessages.ts";
import { useTranslation } from "../../../i18n/useTranslation";
import type { CanvasNodeV2 } from "../../../types-v2.ts";
import { failureUserAction } from "../chat/actionableFailure.ts";
import { useCodexCanvas } from "../codex/context.ts";
import { promptInterruptionReason, promptPreparationForNode } from "../model/promptPreparation.ts";
import { useAgentCanvasPresentationStreams } from "../runtime/useAgentCanvasPresentationStreams.ts";
import { NodeWorkbenchFeedback } from "./NodeWorkbenchFeedback.tsx";

const PREPARATION_LABELS = {
  waiting_user: "Prompt input needed",
  failed: "Prompt preparation needs attention",
  superseded: "Prompt preparation was replaced",
} as const;

const RETRY_CONFLICTS: Record<string, UiMessageKey> = {
  prompt_preparation_revision_conflict: "This node changed. Check its latest prompt before continuing.",
  prompt_preparation_dispatch_stale: "A newer prompt request replaced this one. Check the node for updates.",
  codex_executor_active: "Codex is handling this node. You can run it without a prepared prompt.",
  node_already_working: "This node is already running. Wait for it to finish.",
};

export function NodePromptPreparationState({
  node,
  onWorkflowRefresh,
  onRevise,
  showStatus,
  busy,
}: {
  node: CanvasNodeV2;
  onWorkflowRefresh?: () => Promise<void> | void;
  onRevise?: () => void;
  showStatus: boolean;
  busy: boolean;
}) {
  const t = useTranslation();
  const { isCodex } = useCodexCanvas();
  const preparation = promptPreparationForNode(node);
  const [pending, setPending] = useState(false);
  const [queuedAttempt, setQueuedAttempt] = useState<{ id: string; attempt: number } | null>(null);
  const [notice, setNotice] = useState<{ message: UiMessageKey; retryable?: boolean } | null>(null);
  const presentationStreamId = showStatus && (preparation?.status === "queued" || preparation?.status === "working")
    ? preparation.presentation_stream_id
    : null;
  const presentationStreams = useAgentCanvasPresentationStreams(
    node.workflow_id,
    presentationStreamId ? [presentationStreamId] : [],
  );
  const handledTerminalEventRef = useRef<string | null>(null);

  useEffect(() => {
    if (!presentationStreamId || !onWorkflowRefresh) return;
    const event = presentationStreams[presentationStreamId]?.last_event;
    if (!event || !["committed", "failed", "superseded"].includes(event.event_type)) return;
    const eventKey = `${event.stream_id}:${event.sequence_no}`;
    if (handledTerminalEventRef.current === eventKey) return;
    handledTerminalEventRef.current = eventKey;
    void onWorkflowRefresh();
  }, [onWorkflowRefresh, presentationStreamId, presentationStreams]);

  const interruption = preparation?.status === "failed" && promptInterruptionReason(preparation.error?.code);
  const operationId = interruption && !isCodex ? preparation?.operation_id : null;
  const queued = operationId && queuedAttempt?.id === operationId && queuedAttempt.attempt === preparation?.attempt_no;

  async function resume() {
    if (!operationId || !preparation || pending || busy || queued) return;
    setPending(true);
    setNotice(null);
    try {
      await agentCanvasApi.retryPromptPreparation(node.workflow_id, node.node_id, operationId);
      setQueuedAttempt({ id: operationId, attempt: preparation.attempt_no });
    } catch (error) {
      if (!isV2ApiError(error) || error.status !== 409) {
        setNotice({ message: "Could not continue preparing the prompt. Try again.", retryable: true });
        setPending(false);
        return;
      }
      setNotice({ message: RETRY_CONFLICTS[error.code ?? ""] ?? "This node changed. Check its latest prompt before continuing." });
    }
    try {
      await onWorkflowRefresh?.();
    } catch {
      setNotice(current => current ?? { message: "Prompt preparation queued. Refresh the page to check progress." });
    } finally {
      setPending(false);
    }
  }

  // A conflict can replace the failed operation with a ready prompt during refresh.
  if (interruption || notice) {
    return (
      <section className="agent-node-workbench__prompt-preparation is-interrupted" role={notice ? "alert" : "status"}
        aria-label={t("Prompt preparation status")}>
        {notice ? <p>{t(notice.message)}</p> : interruption && <p>{t(queued ? "Preparing generation prompt" : interruption)}</p>}
        {isCodex && <p>{t("To continue preparing the prompt, switch the project back to model services.")}</p>}
        {notice && (!notice.retryable || !operationId) ? (
          <button type="button" disabled={pending} onClick={() => setNotice(null)}>{t("Dismiss notice")}</button>
        ) : operationId && !queued && (
          <button type="button" disabled={busy || pending} onClick={() => void resume()}>{t("Continue preparing")}</button>
        )}
      </section>
    );
  }

  if (!showStatus || !preparation) return null;
  const { status, error } = preparation;
  if (status === "queued" || status === "working" || status === "ready" || status === "not_applicable") return null;

  const summary = status === "waiting_user"
    ? t("Enter a prompt to continue.")
    : node.summary_prompt?.trim() || t("Preparing the detailed generation prompt.");
  const userAction = failureUserAction(error?.actionable_failure);

  return (
    <NodeWorkbenchFeedback>
      <section
        className={`agent-node-workbench__prompt-preparation is-${status}`}
        role={status === "failed" ? "alert" : "status"}
        aria-label={t("Prompt preparation status")}
      >
        <span>{t(PREPARATION_LABELS[status])}</span>
        <p>{summary}</p>
        {error && <small>{error.message}</small>}
        {status === "failed" && userAction === "revise" && onRevise && (
          <button type="button" onClick={onRevise}>{t("Revise generation prompt")}</button>
        )}
      </section>
    </NodeWorkbenchFeedback>
  );
}
