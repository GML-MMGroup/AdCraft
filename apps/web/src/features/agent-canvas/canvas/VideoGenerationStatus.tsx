import { useEffect, useState } from "react";

import { useTranslation } from "../../../i18n/useTranslation.ts";
import type { UiMessageKey } from "../../../i18n/uiMessages.ts";
import type { CanvasNodeV2 } from "../../../types-v2.ts";
import type { VideoSubmission } from "./AgentCanvasNode.tsx";

const labels = {
  submitting: "Submitting",
  queued: "Queued",
  waiting: "Waiting to generate",
  running: "Generating video",
  succeeded: "Video generation complete",
  failed: "Video generation failed",
  rejected: "Video submission failed",
  cancelled: "Video generation cancelled",
  blocked: "Video generation blocked",
} as const satisfies Record<string, UiMessageKey>;

type Phase = keyof typeof labels;

function formatDuration(seconds: number) {
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
  return parts.map(part => String(part).padStart(2, "0")).join(":");
}

// Tick only the badge. An attempt's total elapsed time includes its queue wait.
function ElapsedTime({ startedAt, endedAt }: { startedAt: number; endedAt?: number }) {
  const t = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (endedAt !== undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [endedAt]);
  const seconds = Math.max(0, Math.floor(((endedAt ?? now) - startedAt) / 1000));
  return <time dateTime={"PT" + seconds + "S"}>{t("Elapsed {time}", { time: formatDuration(seconds) })}</time>;
}

function StatusIcon({ phase }: { phase: Phase }) {
  const path = phase === "succeeded" ? "m5 12 4 4 10-10"
    : phase === "failed" || phase === "rejected" || phase === "blocked" ? "M12 7v6m0 4v.1"
    : phase === "cancelled" ? "m8 8 8 8M8 16l8-8"
    : phase === "running" || phase === "submitting" ? "M12 2a10 10 0 0 1 10 10"
    : "M12 6v6l4 2";
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10" opacity=".48" />
      <path d={path} />
    </svg>
  );
}

export function VideoGenerationStatus({
  node, activity, pending, submission, revealed,
}: {
  node: CanvasNodeV2;
  activity: "queued" | "waiting" | "running" | null;
  pending: boolean;
  submission?: VideoSubmission;
  revealed: boolean;
}) {
  const t = useTranslation();
  const attempt = node.latest_attempt;
  const local = !activity && (pending || submission?.phase === "rejected");
  const phase: Phase | null = activity ?? (
    local ? submission?.phase === "rejected" ? "rejected" : submission?.phase === "accepted" ? "queued" : "submitting"
    : attempt?.status === "failed" || node.status === "failed" ? "failed"
    : attempt?.status === "cancelled" ? "cancelled"
    : attempt?.status === "blocked" || attempt?.status === "skipped_dependency" ? "blocked"
    : node.status === "ready" && node.output_asset_id && (attempt?.status === "succeeded" || revealed) ? "succeeded"
    : null
  );
  if (!phase) return null;
  const startedAt = local ? submission?.startedAt : attempt && Date.parse(attempt.created_at);
  const endedAt = local ? submission?.endedAt : !activity && attempt ? Date.parse(attempt.updated_at) : undefined;
  const running = Boolean(activity || (local && phase !== "rejected"));
  return (
    <div className="agent-canvas-node__video-status" data-phase={phase}>
      <StatusIcon phase={phase} />
      <strong aria-live={running ? "off" : "polite"}>{t(labels[phase])}</strong>
      {startedAt != null && Number.isFinite(startedAt) && (running || Number.isFinite(endedAt)) && (
        <ElapsedTime key={startedAt} startedAt={startedAt} endedAt={endedAt} />
      )}
    </div>
  );
}
