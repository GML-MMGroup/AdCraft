import { useEffect, useRef } from "react";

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
  const rejectedBindingId = useRejectedReference(workflow, node, runtime, props.inputManifest ?? null, draft.running);
  const promptEditorRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  if (node.execution_mode === "source_only") {
    return null;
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
      {references}
      {promptPreparing && node.node_type !== "image" && node.node_type !== "text" ? (
        <NodePromptPreparationState
          node={node}
          onWorkflowRefresh={onWorkflowRefresh}
          onRevise={() => promptEditorRef.current?.focus()}
          hideActiveStatus={preparingGenerationPrompt}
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
