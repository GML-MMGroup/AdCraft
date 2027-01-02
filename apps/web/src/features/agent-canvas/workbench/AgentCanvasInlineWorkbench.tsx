import { useEffect, useRef } from "react";
import { useTranslation } from "../../../i18n/useTranslation.ts";

import { EditingWorkbench } from "./EditingWorkbench.tsx";
import { MediaPromptWorkbench } from "./MediaPromptWorkbench.tsx";
import { NodeReferenceStrip } from "./NodeReferenceStrip.tsx";
import { NodePromptPreparationState } from "./NodePromptPreparationState.tsx";
import { NodeWorkbenchShell } from "./NodeWorkbenchShell.tsx";
import { ScriptWorkbench } from "./ScriptWorkbench.tsx";
import { TextWorkbench } from "./TextWorkbench.tsx";
import { useNodeWorkbenchDraft } from "./useNodeWorkbenchDraft.ts";
import { useRejectedReference } from "./useRejectedReference.ts";
import type { AgentCanvasInlineWorkbenchProps } from "./workbenchTypes.ts";
import { promptPreparationForNode } from "../model/promptPreparation.ts";
import { useCodexCanvas, useCodexNode } from "../codex/context.ts";
import { CodexNodeDetails } from "../codex/CodexNodeDetails.tsx";
import { ExecutorReadNotice } from "../codex/CodexStatusStrip.tsx";
import { ProviderBillingDialog } from "../settings/ProviderBillingDialog.tsx";
import { CodexWorkbench } from "./CodexWorkbench.tsx";
import "./agent-canvas-inline-workbench.css";

export function AgentCanvasInlineWorkbench(props: AgentCanvasInlineWorkbenchProps) {
  return <VisibleAgentCanvasInlineWorkbench {...props} />;
}

function VisibleAgentCanvasInlineWorkbench(props: AgentCanvasInlineWorkbenchProps) {
  const {
    workflow,
    node,
    runtime = null,
    deleteBinding,
    providerModels = [],
    providerDefaultModelRef = null,
    providerModelsLoading = false,
    providerModelsError = null,
    modelResolution = null,
    onClose,
    onWorkflowRefresh,
    onOpenAssets,
    onUploadReferences,
    onOpenEditing,
  } = props;
  const draft = useNodeWorkbenchDraft(props);
  const t = useTranslation();
  const canvas = useCodexCanvas();
  const { entry, active } = useCodexNode(node);
  const rejectedBindingId = useRejectedReference(workflow, node, runtime, props.inputManifest ?? null, draft.running);
  const promptEditorRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented
        && !(event.target instanceof Element && event.target.closest("dialog, [role=dialog]"))) onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  if (canvas.settingsPending) return null;
  if (canvas.executorStatus !== "ready" && node.node_type !== "editing" && !draft.isWorldSetting) {
    if (node.execution_mode === "source_only") return null;
    return (
      <NodeWorkbenchShell nodeType={node.node_type}>
        <div className="agent-node-workbench__body codex-workbench">
          <ExecutorReadNotice />
          {canvas.isCodex && draft.canHandOver && <footer className="agent-node-workbench__footer codex-workbench__actions">
            <button type="button" disabled>{t("Hand to Codex")}</button>
          </footer>}
        </div>
      </NodeWorkbenchShell>
    );
  }
  const showDetails = canvas.executorStatus === "ready" &&
    (canvas.isCodex || draft.usesCodex || active || entry?.executor_source === "node");
  const details = showDetails ? (
    <CodexNodeDetails node={node} workflow={workflow}
      onUpload={() => canvas.openClipPicker(node)}
      onRun={draft.usesCodex && draft.canHandOver && !draft.isWorldSetting && node.execution_mode !== "source_only"
        ? draft.run : undefined}
      disabled={draft.pending || draft.acceptedRunActive || !draft.prompt.trim()} />
  ) : null;
  if (node.execution_mode === "source_only") {
    return details;
  }

  const references = node.node_type === "editing" ? null : (
    <NodeReferenceStrip
      workflow={workflow}
      node={node}
      runtimeSnapshot={props.runtimeSnapshot}
      rejectedBindingId={rejectedBindingId}
      deleteBinding={deleteBinding}
      pending={draft.pending}
      perform={draft.perform}
    />
  );
  if (draft.usesCodex && !draft.isWorldSetting && node.node_type !== "editing") {
    return (
      <NodeWorkbenchShell nodeType={node.node_type}>
        {references}
        <CodexWorkbench node={node} draft={draft} details={details}
          onOpenAssets={onOpenAssets} onUploadReferences={onUploadReferences} />
      </NodeWorkbenchShell>
    );
  }
  const requiresPreparedPrompt = ["text", "script", "image", "video", "audio"].includes(node.node_type)
    && !(node.node_type === "text" && node.creative_role === "world_setting");
  const preparationStatus = promptPreparationForNode(node)?.status;
  const isManualBlankPromptNode = requiresPreparedPrompt
    && node.status === "draft"
    && !node.generation_prompt?.trim()
    && !node.summary_prompt?.trim()
    && (node.prompt_preparation === null || node.prompt_preparation?.status === "waiting_user");
  const promptPreparing = requiresPreparedPrompt
    && !isManualBlankPromptNode
    && preparationStatus !== undefined
    && preparationStatus !== "ready"
    && preparationStatus !== "not_applicable";
  const preparingGenerationPrompt = requiresPreparedPrompt
    && (preparationStatus === "queued" || preparationStatus === "working");

  return (
    <NodeWorkbenchShell
      nodeType={node.node_type}
    >
      {details}
      {references}
      <ProviderBillingDialog scope="run" open={draft.confirmingRun} disabled={draft.pending}
        onCancel={draft.cancelRunConfirmation} onConfirm={draft.confirmRun} />
      {requiresPreparedPrompt ? (
        <NodePromptPreparationState
          key={`${node.workflow_id}:${node.node_id}`}
          node={node}
          onWorkflowRefresh={onWorkflowRefresh}
          onRevise={() => promptEditorRef.current?.focus()}
          showStatus={promptPreparing && node.node_type !== "image" && node.node_type !== "text"}
          busy={draft.pending || draft.acceptedRunActive}
        />
      ) : null}
      {node.node_type === "text" ? (
        <TextWorkbench
          node={node}
          draft={draft}
          models={providerModels}
          defaultModelRef={providerDefaultModelRef}
          modelsLoading={providerModelsLoading}
          modelsError={providerModelsError}
          modelResolution={modelResolution}
          promptEditorRef={promptEditorRef}
          preparingPrompt={preparingGenerationPrompt}
        />
      ) : null}
      {node.node_type === "script" ? (
        <ScriptWorkbench
          defaultModelRef={providerDefaultModelRef}
          node={node}
          status={node.status}
          draft={draft}
          models={providerModels}
          modelsLoading={providerModelsLoading}
          modelsError={providerModelsError}
          modelResolution={modelResolution}
          promptEditorRef={promptEditorRef}
          preparingPrompt={preparingGenerationPrompt}
        />
      ) : null}
      {["image", "video", "audio"].includes(node.node_type) ? (
        <MediaPromptWorkbench
          node={node}
          runtime={runtime}
          draft={draft}
          models={providerModels}
          defaultModelRef={providerDefaultModelRef}
          modelsLoading={providerModelsLoading}
          modelsError={providerModelsError}
          modelResolution={modelResolution}
          onOpenAssets={onOpenAssets}
          onUploadReferences={onUploadReferences}
          promptEditorRef={promptEditorRef}
          preparingPrompt={preparingGenerationPrompt}
        />
      ) : null}
      {node.node_type === "editing" ? (
        <EditingWorkbench workflow={workflow} node={node} onOpenEditing={onOpenEditing} />
      ) : null}
    </NodeWorkbenchShell>
  );
}
