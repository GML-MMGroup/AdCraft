import { StableMediaPreview } from "../../../workflow/StableMediaPreview.tsx";
import { mediaAssetContentPath } from "../../../workflow/mediaPreview.ts";
import { useState, type ReactNode } from "react";

import { useTranslation } from "../../../i18n/useTranslation.ts";
import type { AgentCanvasWorkflowV2, ChatMediaReferenceV2, ChatMessageV2 } from "../../../types-v2.ts";
import {
  isLikelyMarkdown,
  renderMarkdownAwareText,
} from "../canvas/AgentCanvasMarkdown.tsx";
import type { NaturalMessagePresentation } from "./naturalMessagePresentation.ts";
import { AgentMessageAvatar } from "./AgentMessageAvatar.tsx";
import { compactVersion } from "./mediaMentions.ts";
import { useTypewriterText, type TypewriterPlayback } from "./useTypewriterText.ts";

export interface NaturalMessageProps {
  message: ChatMessageV2;
  workflow?: Pick<AgentCanvasWorkflowV2, "nodes" | "assets">;
  presentation: NaturalMessagePresentation;
  related?: ReactNode;
  skillTitle?: string | null;
  animate?: boolean;
  playback?: TypewriterPlayback;
}

function displayTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function HistoryReference({ reference, workflow, deleted }: {
  reference: ChatMediaReferenceV2;
  workflow: NaturalMessageProps["workflow"];
  deleted: boolean;
}) {
  const t = useTranslation();
  const [failed, setFailed] = useState(false);
  // A superseded version may still be readable even when absent from the current projection.
  const asset = workflow?.assets.find(item => item.asset_id === reference.asset_id && item.version_id === reference.version_id);
  const node = workflow?.nodes.find(item => item.node_id === reference.node_id);
  const unavailable = deleted || failed || asset?.status === "unavailable";
  const status = unavailable ? t("Unavailable")
    : workflow && reference.node_id && !node ? t("Source node removed")
    : node && (node.output_asset_id !== reference.asset_id
      || (node.output_asset_version_id && node.output_asset_version_id !== reference.version_id))
      ? t("No longer the current output") : null;
  const type = t(reference.media_type === "audio" ? "Audio" : reference.media_type === "video" ? "Video" : "Image");
  return (
    <span className="agent-chat__reference" data-node-id={reference.node_id}
      data-version-id={reference.version_id} title={[status, reference.version_id].filter(Boolean).join(" · ")}>
      {reference.media_type === "image" && !unavailable && (
        <StableMediaPreview src={mediaAssetContentPath(reference)} alt="" loading="lazy" onError={() => setFailed(true)} />
      )}
      <span>{reference.label}<small>{status ?? type} · {compactVersion(reference.version_id)}</small></span>
    </span>
  );
}

export function NaturalMessage({ message, workflow, presentation, related, skillTitle, animate = false, playback }: NaturalMessageProps) {
  const t = useTranslation();
  const isAgent = message.speaker === "adcraft_video_agent";
  const unavailableVersions = message.metadata?.unavailable_media_version_ids;
  const text = isAgent && message.text.trim() === "The Editing node is ready with the Ready Videos and BGM."
    ? t("The Editing node is ready with the Ready Videos and BGM. Click the Editing card to export the video or add the final video to the canvas.")
    : message.text;

  return (
    <article
      className={[
        "agent-chat__message",
        `agent-chat__message--${isAgent ? "agent" : "user"}`,
        presentation.startsSpeakerRun ? "starts-speaker-run" : "continues-speaker-run",
      ].join(" ")}
      aria-label={isAgent ? "Agent message" : "Your message"}
    >
      {isAgent && presentation.showAgentIdentity ? <AgentMessageAvatar /> : null}
      <div
        className={[
          "agent-chat__message-body",
          isAgent ? "agent-chat__message-body--agent-bubble" : "",
        ].filter(Boolean).join(" ")}
      >
        {!isAgent && skillTitle ? (
          <div className="agent-chat__message-skill" aria-label={`Skill: ${skillTitle}`}>
            <img src="/imgs/ui-icons/skill.svg" alt="" aria-hidden="true" />
            <span>{skillTitle}</span>
          </div>
        ) : null}
        {!isAgent && Boolean(message.metadata?.media_references?.length) && (
          <div className="agent-chat__references agent-chat__references--history">
            {message.metadata?.media_references?.map(ref => (
                <HistoryReference key={JSON.stringify([ref.asset_id, ref.version_id])} reference={ref} workflow={workflow}
                  deleted={Array.isArray(unavailableVersions) && unavailableVersions.includes(ref.version_id)} />
            ))}
          </div>
        )}
        <MessageText text={text} animate={isAgent && animate} playback={playback} />
      </div>
      {related}
      <footer className="agent-chat__message-meta">
        <time dateTime={message.created_at} aria-label={`Sent ${message.created_at}`}>
          {displayTime(message.created_at)}
        </time>
      </footer>
    </article>
  );
}

// Keep animation frames inside the text subtree, away from the canvas and chat history.
function MessageText({ text, animate, playback }: {
  text: string;
  animate: boolean;
  playback?: TypewriterPlayback;
}) {
  const shown = useTypewriterText(text, { animate, playback });
  return (
    <div className="agent-chat__message-text" aria-busy={shown !== text} data-typing={shown !== text}>
      {isLikelyMarkdown(text)
        ? <div className="agent-chat__markdown">{renderMarkdownAwareText(shown)}</div>
        : <p>{shown}</p>}
    </div>
  );
}
