import type { ReactNode } from "react";
import { AgentMessageAvatar } from "./AgentMessageAvatar.tsx";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { guidedInteractionCopy } from "./guidedInteractionCopy.ts";

export function GuidedQuestionBubble({ label, children }: { label?: string; children?: ReactNode }) {
  const t = useTranslation();
  return (
    <article
      className="agent-chat__message agent-chat__message--agent agent-chat__guided-question-bubble"
      aria-label={t("Agent question")}
    >
      <AgentMessageAvatar />
      <div className="agent-chat__message-body agent-chat__message-body--agent-bubble">
        {label && <p>{guidedInteractionCopy(label, t)}</p>}
        {children}
      </div>
    </article>
  );
}
