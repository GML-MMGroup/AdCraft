import { useEffect, useRef, useState } from "react";

import type { AgentCanvasWorkflowV2, CanvasNodeV2 } from "../../../types-v2.ts";
import { mediaAssetContentPath, mediaAssetPreviewRenditionPath } from "../../../workflow/mediaPreview.ts";
import { getCodexTask, getNodeVersions, restoreNodeVersion } from "./api.ts";
import { useCodexCanvas, useCodexNode } from "./context.ts";
import { codexErrorMessage } from "./errors.ts";
import { nodeCopy, useNodeLanguage } from "./nodeCopy.ts";
import { connectedInputs, versionInputs, type DisplayInput } from "./nodeInputs.ts";
import type { CodexTaskV1, NodeVersionV1 } from "./wire.ts";

function Inputs({ heading, inputs }: { heading: string; inputs: DisplayInput[] }) {
  const copy = nodeCopy[useNodeLanguage()];
  if (!inputs.length) return null;
  return (
    <section className="codex-node-inputs">
      <h4>{heading}</h4>
      <ul>
        {inputs.map((input, index) => (
          <li key={index}>
            <span>{input.title}</span>
            <span title={input.version_id ?? undefined}>
              {[
                input.version_no ? `v${input.version_no}` : !input.version_id && copy.unavailable,
                copy.origin[input.origin],
              ].filter(Boolean).join(" · ")}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function VersionPreview({ version }: { version: NodeVersionV1 }) {
  const copy = nodeCopy[useNodeLanguage()];
  const label = `${copy.preview} · v${version.version_no}`;
  if (version.kind === "text") return <p className="codex-node-text">{version.text}</p>;
  const content = mediaAssetContentPath(version) || version.content_url;
  const preview = mediaAssetPreviewRenditionPath(version);
  if (version.kind === "image" && (preview || content)) {
    return <img alt={label} loading="lazy" src={preview || content || undefined} />;
  }
  if (!content) return null;
  return version.kind === "video"
    ? <video controls playsInline preload="none" aria-label={label} poster={preview || undefined} src={content} />
    : <audio controls preload="none" aria-label={label} src={content} />;
}

function VersionCard({ version, inputs, restoredFrom }: {
  version: NodeVersionV1;
  inputs: DisplayInput[];
  restoredFrom?: NodeVersionV1;
}) {
  const copy = nodeCopy[useNodeLanguage()];
  const { execution, review_note: review } = version;
  const agent = execution?.agent;
  const maker = new Set([
    copy.origin[version.origin],
    execution?.method === "local_composition" && copy.composed,
    // Whoever hands in the user's own file did not make it.
    ...execution?.method === "user_file" ? [] : [
      agent ? copy.role[agent.role] : version.provider === "codex" ? null : version.provider,
      agent?.label, execution?.tool, execution?.model, agent?.model, version.model_id,
    ],
  ].filter(Boolean));
  return (
    <div className="codex-node-version">
      <VersionPreview version={version} />
      <div>
        <strong title={version.version_id}>v{version.version_no}</strong>
        {restoredFrom && <span> · {copy.restoredFrom} v{restoredFrom.version_no}</span>}
        <p>{Array.from(maker).join(" · ")}</p>
        {review && <p><b>{copy.review}</b> · {review}</p>}
        <Inputs heading={copy.versionInputs} inputs={inputs} />
      </div>
    </div>
  );
}

export function CodexNodeHistory({ workflow, node, disabled, onSaving }: {
  workflow: AgentCanvasWorkflowV2;
  node: CanvasNodeV2;
  disabled: boolean;
  onSaving: (saving: boolean) => void;
}) {
  const language = useNodeLanguage();
  const copy = nodeCopy[language];
  const { refresh, reloadWorkflow } = useCodexCanvas();
  const { entry } = useCodexNode(node.node_id);
  const task = entry?.queued ? null : entry?.task;
  const taskId = task?.task_id;
  const { workflow_id: workflowId, node_id: nodeId } = node;
  const [details, setDetails] = useState<CodexTaskV1 | null>(null);
  const [versions, setVersions] = useState<NodeVersionV1[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [reload, setReload] = useState(0);
  const [restoring, setRestoring] = useState(false);
  const [notice, setNotice] = useState("");
  const [restoreError, setRestoreError] = useState<unknown>(null);
  const feedback = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (notice || restoreError != null) feedback.current?.scrollIntoView?.({ block: "nearest" });
  }, [notice, restoreError]);

  useEffect(() => {
    if (!taskId) return;
    const controller = new AbortController();
    getCodexTask(workflowId, taskId, controller.signal).then(
      value => { if (!controller.signal.aborted) setDetails(value); },
      () => { if (!controller.signal.aborted) setDetails(null); },
    );
    return () => controller.abort();
  }, [workflowId, taskId, task?.input_version, reload]);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    getNodeVersions(workflowId, nodeId, controller.signal).then(
      value => { if (!controller.signal.aborted) setVersions(value.versions); },
      error => { if (!controller.signal.aborted) setLoadError(error); },
    );
    return () => controller.abort();
  }, [workflowId, nodeId, node.revision, node.output_asset_version_id, task?.result?.submitted_at, reload]);

  const current = versions?.find(version => version.is_current);
  const earlier = versions?.filter(version => !version.is_current) ?? [];
  const brief = task?.brief ?? (details?.task_id === taskId && details?.input_version === task?.input_version
    ? details?.brief : null);
  const inputs = brief?.inputs ?? connectedInputs(workflow, nodeId);

  async function restore(version: NodeVersionV1) {
    if (!current || disabled || restoring) return;
    onSaving(true);
    setRestoring(true);
    setRestoreError(null);
    setNotice("");
    try {
      const result = await restoreNodeVersion(workflowId, nodeId, version.version_id, current.version_id);
      setVersions(result.versions.versions);
      setNotice(result.changed ? copy.restored : copy.unchanged);
      refresh();
      reloadWorkflow();
    } catch (error) {
      setRestoreError(error);
      if (error && typeof error === "object" && "code" in error && error.code === "node_version_changed") {
        setVersions(null);
        setReload(value => value + 1);
        reloadWorkflow();
        refresh();
      }
    } finally {
      onSaving(false);
      setRestoring(false);
    }
  }

  const card = (version: NodeVersionV1) => (
    <VersionCard
      version={version}
      inputs={versionInputs(version, workflow, brief?.inputs)}
      restoredFrom={versions?.find(item => item.version_id === version.restored_from_version_id)}
    />
  );

  return (
    <>
      <Inputs heading={brief ? copy.inputs : copy.bindings} inputs={inputs} />
      <section className="codex-node-history" aria-busy={restoring}>
        {notice && <p ref={feedback} role="status">{notice}</p>}
        {restoreError != null && <p ref={feedback} role="alert">{codexErrorMessage(restoreError, language)}</p>}
        {loadError != null ? (
          <div role="alert">
            <p>{codexErrorMessage(loadError, language)}</p>
            <button type="button" onClick={() => setReload(value => value + 1)}>{copy.retry}</button>
          </div>
        ) : !versions ? <p role="status">{copy.loading}</p> : !versions.length ? <p>{copy.noResults}</p> : (
          <>
            {current && <><h3>{copy.current}</h3>{card(current)}</>}
            {earlier.length > 0 && <h3>{copy.earlier}</h3>}
            {earlier.map(version => (
              <article key={version.version_id} aria-label={`v${version.version_no}`}>
                {card(version)}
                <button type="button" disabled={disabled || restoring || !current}
                  onClick={() => void restore(version)}>{copy.restore}</button>
              </article>
            ))}
          </>
        )}
      </section>
    </>
  );
}
