import { useEffect, useRef, useState } from "react";
import { History } from "lucide-react";

import type { AgentCanvasWorkflowV2, CanvasNodeV2 } from "../../../types-v2.ts";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { canvasNodeTitle } from "../canvas/canvasNodeDisplayName.ts";
import { FilmExportLabel } from "../editing/FilmStatus.tsx";
import { ExecutionDialog } from "../settings/ExecutionDialog.tsx";
import { ProviderBillingDialog } from "../settings/ProviderBillingDialog.tsx";
import { cancelCodexTask, setNodeExecutor } from "./api.ts";
import { useCodexCanvas, useCodexNode } from "./context.ts";
import { codexErrorMessage } from "./errors.ts";
import { nodeCopy, useNodeLanguage } from "./nodeCopy.ts";
import { editingExportSource } from "./nodeInputs.ts";
import { useNodeVersions } from "./useNodeVersions.ts";
import type { NodeExecutorChoiceV1 } from "./wire.ts";
import { CodexNodeBadge } from "./CodexNodeBadge.tsx";
import { CodexNodeHistory } from "./CodexNodeHistory.tsx";
import { CodexInstruction, ExecutorReadNotice } from "./CodexStatusStrip.tsx";

interface DetailsProps {
  node: CanvasNodeV2;
  workflow: AgentCanvasWorkflowV2;
  onRun?: () => void | Promise<void>;
  onUpload?: () => void;
  disabled?: boolean;
}

export function CodexNodeDetails(props: DetailsProps) {
  const copy = nodeCopy[useNodeLanguage()];
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const selected = document.activeElement;
    if (selected instanceof HTMLElement && selected.matches(".react-flow__node:focus-visible")
      && selected.dataset.id === props.node.node_id) trigger.current?.focus();
  }, [props.node.node_id]);
  return (
    <>
      <button ref={trigger} type="button" className="codex-node-details-trigger" aria-haspopup="dialog"
        onClick={() => setOpen(true)}>
        <History size={14} aria-hidden="true" />{copy.details}
      </button>
      {open && <NodeDialog key={props.node.node_id} {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

function NodeDialog({ node, workflow, onRun, onUpload, disabled, onClose }: DetailsProps & { onClose: () => void }) {
  const language = useNodeLanguage();
  const t = useTranslation();
  const copy = nodeCopy[language];
  const { isCodex, onExecutorChanged, refresh, reloadWorkflow, settingsPending, executorStatus } = useCodexCanvas();
  const { entry, task, usesCodex, active } = useCodexNode(node);
  const choice = !entry || executorStatus !== "ready" ? null
    : entry.executor_source === "node" ? entry.executor : "inherit";
  const [confirm, setConfirm] = useState<NodeExecutorChoiceV1 | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const busy = saving || settingsPending;
  const canRun = choice && usesCodex && !active && onRun && node.execution_mode !== "source_only";
  const blockedVideo = task?.kind === "video" && task.status === "blocked";
  const asset = workflow.assets.find(item => item.asset_id === node.output_asset_id);
  const editingExport = editingExportSource(workflow.bindings, node.node_id)
    || node.metadata?.source_export_id || asset?.source_type === "editing_export";
  const history = useNodeVersions(node, task?.result?.submitted_at);
  const projectExecutor = isCodex ? "Codex" : copy.configured;

  async function updateExecutor(next: NodeExecutorChoiceV1, confirmed = false) {
    const toProvider = next === "provider" || (next === "inherit" && !isCodex);
    if (!confirmed && usesCodex && toProvider) {
      setConfirm(next);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await setNodeExecutor(node.workflow_id, node.node_id, next, confirmed);
      onExecutorChanged(result);
    } catch (cause) {
      if (!confirmed && cause && typeof cause === "object" && "code" in cause
        && cause.code === "provider_billing_confirmation_required") {
        setConfirm(next);
      } else {
        setError(cause);
      }
      refresh();
    } finally {
      setSaving(false);
    }
  }

  async function cancel() {
    if (!task || !active) return;
    setSaving(true);
    setError(null);
    try {
      await cancelCodexTask(node.workflow_id, task.task_id);
      reloadWorkflow();
    } catch (cause) {
      setError(cause);
    } finally {
      refresh();
      setSaving(false);
    }
  }

  return (
    <ExecutionDialog title={`${copy.details} · ${canvasNodeTitle(node, t)}`} onDismiss={onClose}>
      <div className="codex-node-details">
        {editingExport ? <p>{copy.origin.editing_export} <FilmExportLabel node={node} editingExport /></p>
          : <CodexNodeBadge node={node} asset={asset} currentVersion={history.current} expanded />}
        {task?.result?.notices.map((notice, index) => (
          <p key={index}>{codexErrorMessage(notice, language)}</p>
        ))}
        {choice ? <label>
          {copy.executor}
          <select value={choice} disabled={busy}
            onChange={event => void updateExecutor(event.target.value as NodeExecutorChoiceV1)}>
            <option value="inherit">{copy.inherit} · {projectExecutor}</option>
            <option value="codex">{copy.codex}</option>
            <option value="provider">{copy.provider}</option>
          </select>
        </label> : <ExecutorReadNotice />}
        {active && <p>{copy.appliesNext}</p>}
        {error != null && <p role="alert">{codexErrorMessage(error, language)}</p>}
        {blockedVideo && (
          <section className="codex-node-recovery">
            {onUpload && <p>{copy.uploadHint(task.shot_number)}</p>}
            <div className="codex-node-recovery__actions">
              {onUpload && <button type="button" disabled={busy} onClick={() => {
                onClose();
                onUpload();
              }}>{copy.upload}</button>}
              {choice && usesCodex && <button type="button" disabled={busy}
                onClick={() => void updateExecutor("provider")}>{copy.useProvider}</button>}
            </div>
            {usesCodex && <><p>{copy.continueLater}</p><CodexInstruction compact /></>}
          </section>
        )}
        {active && task && <button type="button" disabled={busy} onClick={() => void cancel()}>
          {copy.cancel}
        </button>}
        {canRun && <button className="is-primary" type="button" disabled={busy || disabled}
          onClick={() => { onClose(); void onRun(); }}>
          {task ? `${copy.run} · ${copy.rerun}` : copy.run}
        </button>}
        <CodexNodeHistory workflow={workflow} node={node} history={history} disabled={busy} onSaving={setSaving} />
      </div>
      <ProviderBillingDialog scope="node" open={confirm !== null} onCancel={() => setConfirm(null)}
        onConfirm={() => {
          setConfirm(null);
          if (confirm) void updateExecutor(confirm, true);
        }} />
    </ExecutionDialog>
  );
}
