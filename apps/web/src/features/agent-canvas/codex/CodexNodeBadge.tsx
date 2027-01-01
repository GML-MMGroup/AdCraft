import type { CanvasNodeV2, ProjectAssetSummaryV2 } from "../../../types-v2.ts";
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
  const { entry, task, status, skipped, usesCodex, active, hasOutput, textNode, displayedText } = useCodexNode(node);
  const language = useNodeLanguage();
  const copy = nodeCopy[language];
  const queued = entry?.queued;
  const attempt = node.latest_attempt;
  const output = node.output_asset_version_id ?? asset?.version_id;
  // Text nodes have no output version ID. Only their saved version identifies
  // the author after a manual edit, a restore or a plan with no task.
  const result = !textNode && output && output === task?.result?.version_id ? task.result : null;
  const saved = useNodeVersions(node, task?.result?.submitted_at,
    !expanded && usesCodex && hasOutput && !active && !result);
  const current = expanded ? currentVersion : saved.current;
  const version = active ? null : textNode
    ? current?.kind === "text" && current.text === displayedText ? current : null
    : current?.version_id === output ? current : null;
  const cleared = textNode && (!hasOutput || (current?.kind === "text" && !current.text?.trim()));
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
  const matchingAsset = !active && !textNode && asset?.version_id === output ? asset : null;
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
  const title = [label, versionLabel, line].filter(Boolean).join(" · ");
  return (
    <div className={`codex-node-badge${expanded ? " is-expanded" : ""}`}
      data-task-status={status} role="status" title={title}>
      <strong>{label}</strong>
      {versionLabel && <span className="codex-node-badge__version">{versionLabel}</span>}
      <span className="codex-node-badge__line">{line}</span>
    </div>
  );
}
