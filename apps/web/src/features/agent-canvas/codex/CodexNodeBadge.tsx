import type { CanvasNodeV2, ProjectAssetSummaryV2 } from "../../../types-v2.ts";
import { useCodexCanvas, useCodexNode } from "./context.ts";
import { codexErrorMessage } from "./errors.ts";
import { nodeCopy, useNodeLanguage } from "./nodeCopy.ts";
import { assetOrigin } from "./nodeInputs.ts";
import "./codex-node.css";

interface BadgeProps {
  node: CanvasNodeV2;
  asset?: ProjectAssetSummaryV2 | null;
  expanded?: boolean;
}

export function CodexNodeBadge({ node, asset, expanded = false }: BadgeProps) {
  const { state, nodeTitles } = useCodexCanvas();
  const { entry, usesCodex } = useCodexNode(node.node_id);
  const language = useNodeLanguage();
  const copy = nodeCopy[language];
  const queued = entry?.queued;
  const attempt = node.latest_attempt;
  const output = node.output_asset_version_id ?? asset?.version_id;
  const hasText = (node.node_type === "text" || node.node_type === "script")
    && ["content", "script_text", "text"].some(key => {
      const text = node.structured_content[key];
      return typeof text === "string" && text.trim();
    });
  const hasOutput = Boolean(output || node.output_asset_id || hasText);
  // Text that someone wrote after the last attempt no longer belongs to that attempt.
  const rewritten = hasText && node.status === "ready" && !queued
    && !(entry?.task && ["waiting", "claimed", "publishing"].includes(entry.task.status))
    && [entry?.task, attempt].some(Boolean)
    && [entry?.task, attempt].every(item => !item || Date.parse(node.updated_at) > Date.parse(item.updated_at));
  // A dependency skip ends the run member before Codex can receive a task.
  const skipped = !queued && !rewritten && attempt?.status === "skipped_dependency"
    && (!entry?.task || Date.parse(attempt.updated_at) > Date.parse(entry.task.updated_at));
  const task = queued || skipped || rewritten ? null : entry?.task;
  const fallback = rewritten ? "succeeded"
    : skipped || attempt?.status === "blocked" ? "blocked"
    : attempt?.status === "cancelled" ? "cancelled"
    : attempt?.status === "failed" || node.status === "failed" ? "failed"
    : hasOutput ? "succeeded" : null;
  const status = task?.status ?? (queued ? "waiting" : usesCodex ? fallback : null);
  if (!status) return null;
  const redo = hasOutput && (status === "blocked" || status === "failed");
  const label = redo
    ? status === "blocked" ? copy.blockedRedo : copy.failedRedo
    : copy.status[status];
  const shot = task?.shot_number ?? queued?.shot_number;
  const result = task?.result;
  const priorResult = result?.version_id && output && output !== result.version_id;
  const method = priorResult ? null : result?.execution.method;
  // Whoever hands in the user's own file did not make it.
  const ownFile = method === "user_file";
  const agent = priorResult || ownFile ? null : result?.execution.agent ?? task?.claim?.agent;
  const version = result?.version_no && !priorResult ? `v${result.version_no}` : null;
  const maker = priorResult ? asset?.model_id : ownFile ? copy.origin.user_upload
    : result?.execution.tool || result?.execution.model || agent?.model;
  const error = task?.error ?? (!task && !queued && status !== "succeeded" && (attempt?.error ?? node.error));
  const waitingOn = queued?.waiting_for_node_ids.map(id => nodeTitles.get(id)
    ?? state?.nodes.find(item => item.node_id === id)?.task?.title
  ).filter(Boolean).join(language === "zh" ? "、" : ", ");
  const line = [
    shot && copy.shot(shot),
    queued && copy.waitingFor(waitingOn ?? ""),
    task?.status === "waiting" && copy.unclaimed,
    skipped && copy.skipped,
    error && codexErrorMessage(error, language),
    task?.stage && copy.stage[task.stage],
    agent && copy.role[agent.role],
    method === "local_composition" && copy.composed,
    maker,
    agent?.label,
    task?.stage_note,
    task?.status === "claimed" && task.claim?.expired && copy.expired,
    redo && copy.keepResult,
    !queued && (!task || priorResult) && asset && copy.origin[assetOrigin(asset)],
  ].filter(Boolean).join(" · ");
  const title = [label, version ?? output, line].filter(Boolean).join(" · ");
  return (
    <div className={`codex-node-badge${expanded ? " is-expanded" : ""}`}
      data-task-status={status} role="status" title={title}>
      <strong>{label}</strong>
      {version && <span className="codex-node-badge__version">{version}</span>}
      <span className="codex-node-badge__line">{line}</span>
    </div>
  );
}
