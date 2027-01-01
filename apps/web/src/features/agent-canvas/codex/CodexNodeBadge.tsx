import type { CanvasNodeV2, ProjectAssetSummaryV2 } from "../../../types-v2.ts";
import { structuredText } from "../model/nodeDefaults.ts";
import { useCodexCanvas, useCodexNode } from "./context.ts";
import { codexErrorMessage } from "./errors.ts";
import { nodeCopy, useNodeLanguage } from "./nodeCopy.ts";
import { assetOrigin } from "./nodeInputs.ts";
import { useNodeVersions } from "./useNodeVersions.ts";
import type { NodeVersionV1 } from "./wire.ts";
import "./codex-node.css";

interface BadgeProps {
  node: CanvasNodeV2;
  asset?: ProjectAssetSummaryV2 | null;
  expanded?: boolean;
  currentVersion?: NodeVersionV1;
}

export function CodexNodeBadge({ node, asset, expanded = false, currentVersion }: BadgeProps) {
  const { state, nodeTitles } = useCodexCanvas();
  const { entry, usesCodex, active } = useCodexNode(node.node_id);
  const language = useNodeLanguage();
  const copy = nodeCopy[language];
  const queued = entry?.queued;
  const attempt = node.latest_attempt;
  const output = node.output_asset_version_id ?? asset?.version_id;
  const textNode = node.node_type === "text" || node.node_type === "script";
  const displayedText = textNode ? structuredText(node) : undefined;
  const hasText = Boolean(displayedText?.trim());
  const hasOutput = textNode ? hasText : Boolean(output || node.output_asset_id);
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
  // Text nodes have no output version ID. Only their saved version identifies
  // the author after a manual edit, a restore or a plan with no task.
  const result = !hasText && output && output === task?.result?.version_id ? task.result : null;
  const saved = useNodeVersions(node, task?.result?.submitted_at,
    !expanded && usesCodex && hasOutput && !active && !result);
  const current = expanded ? currentVersion : saved.current;
  const version = hasText
    ? current?.kind === "text" && current.text === displayedText ? current : null
    : current?.version_id === output ? current : null;
  const cleared = textNode && (!hasText || (current?.kind === "text" && !current.text?.trim()));
  if (!status || (status === "succeeded" && cleared)) return null;
  const redo = hasOutput && (status === "blocked" || status === "failed");
  const label = redo
    ? status === "blocked" ? copy.blockedRedo : copy.failedRedo
    : copy.status[status];
  const shot = task?.shot_number ?? queued?.shot_number;
  const execution = result?.execution ?? version?.execution;
  const method = execution?.method;
  // Whoever hands in the user's own file did not make it.
  const ownFile = method === "user_file";
  const agent = ownFile ? null : execution?.agent ?? (active || (!hasOutput && status !== "succeeded") ? task?.claim?.agent : null);
  const number = result?.version_no ?? version?.version_no;
  const versionLabel = number ? `v${number}` : null;
  const matchingAsset = !hasText && asset?.version_id === output ? asset : null;
  const maker = ownFile ? copy.origin.user_upload
    : execution?.tool || execution?.model || agent?.model || version?.model_id || matchingAsset?.model_id;
  const origin = version?.origin ?? (matchingAsset ? assetOrigin(matchingAsset) : null);
  const error = task?.error ?? (!task && !queued && status !== "succeeded" && (attempt?.error ?? node.error));
  const waitingOn = queued?.waiting_for_node_ids.map(id => nodeTitles.get(id)
    ?? state?.nodes.find(item => item.node_id === id)?.task?.title
  ).filter(Boolean).join(language === "zh" ? "、" : ", ");
  const showClaimFirst = !active && !hasOutput;
  const line = [
    shot && copy.shot(shot),
    showClaimFirst && agent?.label,
    queued && copy.waitingFor(waitingOn ?? ""),
    task?.status === "waiting" && copy.unclaimed,
    skipped && copy.skipped,
    error && error.code !== "skipped_dependency" && codexErrorMessage(error, language),
    task?.stage && copy.stage[task.stage],
    agent && copy.role[agent.role],
    method === "local_composition" && (node.node_type === "audio" ? copy.mix : copy.composed),
    maker,
    !showClaimFirst && agent?.label,
    task?.stage_note,
    task?.status === "claimed" && task.claim?.expired && copy.expired,
    redo && copy.keepResult,
    !active && !execution && origin && copy.origin[origin],
  ].filter(Boolean).join(" · ");
  const title = [label, versionLabel ?? output, line].filter(Boolean).join(" · ");
  return (
    <div className={`codex-node-badge${expanded ? " is-expanded" : ""}`}
      data-task-status={status} role="status" title={title}>
      <strong>{label}</strong>
      {versionLabel && <span className="codex-node-badge__version">{versionLabel}</span>}
      <span className="codex-node-badge__line">{line}</span>
    </div>
  );
}
