import { useCallback, useEffect, useRef, useState } from "react";

import {
  V2_AUTHORING_DRAFT_DISCARDED_EVENT,
  type V2AuthoringConflictResolution,
} from "../../../api/v2AuthoringConflictEvents.ts";
import { isV2ApiError } from "../../../api/agentCanvasApi.ts";
import type {
  AgentCanvasImageLibraryCategoryV2,
  CanvasNodeV2,
} from "../../../types-v2.ts";
import { normalizeProviderParameters } from "../model/providerModels.ts";
import { nodeRunActivity } from "../model/nodeRunActivity.ts";
import { canvasAuthoringErrorMessage } from "../canvas/canvasErrorMessage.ts";
import type { AgentCanvasInlineWorkbenchProps } from "./workbenchTypes.ts";
import { useNodePromptAutosave } from "./useNodePromptAutosave.ts";
import { nodeDraftExpectedRevision } from "./nodeDraftRevision.ts";
import { useUiLocale } from "../../../i18n/locale.tsx";
import { useCodexCanvas, useCodexNode } from "../codex/context.ts";
import { codexErrorMessage } from "../codex/errors.ts";

function defaultLibraryCategory(node: CanvasNodeV2): AgentCanvasImageLibraryCategoryV2 {
  const role = node.creative_role.toLocaleLowerCase();
  if (role.includes("scene")) return "scene";
  if (role.includes("product") || role.includes("prop")) return "prop";
  return "character";
}

type WorkbenchErrorAction = "open_api_space" | "choose_model" | "sync_models" | null;

function errorState(error: unknown): { message: string; action: WorkbenchErrorAction } {
  if (!isV2ApiError(error)) {
    return {
      message: error instanceof Error ? error.message : "The node could not be updated.",
      action: null,
    };
  }
  const code = error.code ?? "";
  const action: WorkbenchErrorAction = ["provider_credentials_missing", "provider_credentials_invalid", "provider_gateway_unavailable", "model_not_configured", "model_default_not_configured", "agent_model_incompatible"].includes(code)
    ? "open_api_space"
    : ["model_not_found", "model_unavailable", "model_capability_mismatch", "model_adapter_unavailable", "model_conformance_required", "model_conformance_revoked", "model_parameter_incompatible", "binding_model_incompatible", "model_selection_invalid"].includes(code)
      ? "choose_model"
      : ["model_catalog_sync_failed", "provider_gateway_config_stale"].includes(code)
        ? "sync_models"
        : null;
  return { message: canvasAuthoringErrorMessage(error), action };
}

function structuredText(node: CanvasNodeV2): string {
  const preferred = node.structured_content.content;
  if (typeof preferred === "string") return preferred;
  const legacyScript = node.structured_content.script_text;
  if (typeof legacyScript === "string") return legacyScript;
  const fallback = node.structured_content.text;
  return typeof fallback === "string" ? fallback : "";
}

export function useNodeWorkbenchDraft({
  workflow,
  node,
  patchNode: persistNode,
  onRun,
  onRunStart,
  runPending = false,
  onSaveImageToLibrary,
  onWorkflowRefresh,
}: Pick<
  AgentCanvasInlineWorkbenchProps,
  | "workflow"
  | "node"
  | "patchNode"
  | "onRun"
  | "onRunStart"
  | "runPending"
  | "onSaveImageToLibrary"
  | "onWorkflowRefresh"
>) {
  const { usesCodex, active } = useCodexNode(node.node_id);
  const { isCodex, executorStatus, settingsPending } = useCodexCanvas();
  const [billingNodeId, setBillingNodeId] = useState<string | null>(null);
  const language = useUiLocale().startsWith("zh") ? "zh" : "en";
  const [title, setTitle] = useState(node.title);
  const savedPrompt = usesCodex && !node.generation_prompt?.trim()
    ? node.summary_prompt ?? "" : node.generation_prompt ?? "";
  const [prompt, setPrompt] = useState(savedPrompt);
  const [textContent, setTextContent] = useState(structuredText(node));
  const [modelSelectionMode, setModelSelectionMode] = useState(
    node.model_selection_mode ?? "default",
  );
  const [modelRef, setModelRef] = useState(
    node.model_ref,
  );
  const initialParameterState = normalizeProviderParameters(
    node.node_type,
    node.parameters,
  );
  const [parameters, setParameters] = useState<Record<string, unknown>>(
    initialParameterState.parameters,
  );
  const [parameterMigrationRequired, setParameterMigrationRequired] = useState(
    initialParameterState.migrated,
  );
  const [libraryCategory, setLibraryCategory] = useState<AgentCanvasImageLibraryCategoryV2>(
    defaultLibraryCategory(node),
  );
  const [libraryName, setLibraryName] = useState(node.title);
  const [librarySaved, setLibrarySaved] = useState(false);
  const [pending, setPending] = useState(false);
  const [running, setRunning] = useState(false);
  const acceptedRunActive = active || nodeRunActivity(node) !== null;
  const runInFlightRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [errorAction, setErrorAction] = useState<WorkbenchErrorAction>(null);
  const [dirty, setDirty] = useState(false);
  const draftNodeIdRef = useRef(node.node_id);
  const draftBaseRef = useRef(node);
  const currentNodeRef = useRef(node);
  useEffect(() => { currentNodeRef.current = node; }, [node]);
  const patchNode = useCallback<typeof persistNode>((nodeId, patch, options = {}) => (
    persistNode(nodeId, patch, {
      ...options,
      expectedNodeRevision: nodeDraftExpectedRevision(draftBaseRef.current, currentNodeRef.current),
      onSaved: (saved) => {
        if (draftBaseRef.current.node_id === saved.node_id) draftBaseRef.current = saved;
        options.onSaved?.(saved);
      },
    })
  ), [persistNode]);

  const isReadyMedia = ["image", "video", "audio"].includes(node.node_type) && node.status === "ready";
  const isWorldSetting = node.node_type === "text" && node.creative_role === "world_setting";
  const effectiveStatus = node.status;
  const isRunnableScript = node.node_type === "script"
    && (effectiveStatus === "draft" || effectiveStatus === "failed");
  const isRunnableText = node.node_type === "text"
    && !isWorldSetting
    && (effectiveStatus === "draft" || effectiveStatus === "failed");
  const editsTextContent = (node.node_type === "text" && isWorldSetting)
    || (node.node_type === "script" && !isRunnableScript)
    || (node.node_type === "text" && !isRunnableText);
  const editsGenerationPrompt = isRunnableScript
    || isRunnableText
    || ["image", "video", "audio"].includes(node.node_type);
  const canAutosavePrompt = editsGenerationPrompt
    && ["draft", "failed", "ready", "working"].includes(effectiveStatus);
  const usesProvider = !usesCodex && !isWorldSetting && ["text", "script", "image", "video", "audio"].includes(node.node_type);
  const actionErrorState = useCallback((error: unknown) => usesCodex
    ? { message: codexErrorMessage(error, language), action: null }
    : errorState(error), [usesCodex, language]);

  const handlePromptConflict = useCallback(async () => {
    setError("This prompt was changed elsewhere. Review the refreshed workflow, then retry or discard your local text.");
    await onWorkflowRefresh?.();
  }, [onWorkflowRefresh]);
  const handlePromptError = useCallback((promptError: unknown) => {
    const nextError = actionErrorState(promptError);
    setError(nextError.message);
    setErrorAction(nextError.action);
  }, [actionErrorState]);
  const promptAutosave = useNodePromptAutosave({
    nodeId: node.node_id,
    value: prompt,
    enabled: canAutosavePrompt,
    patchNode,
    onConflict: handlePromptConflict,
    onError: handlePromptError,
  });
  const acceptAuthoritativePrompt = promptAutosave.acceptAuthoritativeValue;

  const restoreFromNode = useCallback(() => {
    draftBaseRef.current = node;
    setTitle(node.title);
    setPrompt(savedPrompt);
    setTextContent(structuredText(node));
    setModelSelectionMode(node.model_selection_mode ?? "default");
    setModelRef(node.model_ref);
    const parameterState = normalizeProviderParameters(
      node.node_type,
      node.parameters,
    );
    setParameters(parameterState.parameters);
    setParameterMigrationRequired(parameterState.migrated);
    setLibraryCategory(defaultLibraryCategory(node));
    setLibraryName(node.title);
    setLibrarySaved(false);
    setError(null);
    setErrorAction(null);
  }, [node, savedPrompt]);

  useEffect(() => {
    const changedNode = draftNodeIdRef.current !== node.node_id;
    if (!changedNode && (
      dirty
      // Keep the saved revision and submitted draft until this Run finishes.
      || runInFlightRef.current
      || promptAutosave.status === "dirty"
      || promptAutosave.status === "saving"
      || promptAutosave.status === "conflict"
      || promptAutosave.hasLocalChanges
    )) return;
    if (!acceptAuthoritativePrompt(savedPrompt)) return;
    draftNodeIdRef.current = node.node_id;
    restoreFromNode();
    if (changedNode) setDirty(false);
  }, [acceptAuthoritativePrompt, dirty, node, promptAutosave.hasLocalChanges, promptAutosave.lastSavedValue, promptAutosave.status, restoreFromNode, savedPrompt]);

  useEffect(() => {
    const discardConflictDraft = (event: Event) => {
      const resolution = (event as CustomEvent<V2AuthoringConflictResolution>).detail;
      if (
        resolution?.action !== "discard"
        || resolution.target.resource !== "workflow"
        || resolution.target.id !== workflow.workflow_id
        || !(resolution.operationPath.split("?", 1)[0] ?? "").includes(
          `/nodes/${encodeURIComponent(node.node_id)}`,
        )
      ) return;
      restoreFromNode();
      setDirty(false);
    };
    window.addEventListener(V2_AUTHORING_DRAFT_DISCARDED_EVENT, discardConflictDraft as EventListener);
    return () => window.removeEventListener(
      V2_AUTHORING_DRAFT_DISCARDED_EVENT,
      discardConflictDraft as EventListener,
    );
  }, [node, restoreFromNode, workflow.workflow_id]);

  const perform = async (action: () => Promise<unknown>): Promise<boolean> => {
    setPending(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (actionError) {
      const nextError = actionErrorState(actionError);
      setError(nextError.message);
      setErrorAction(nextError.action);
      return false;
    } finally {
      setPending(false);
    }
  };

  const save = async (): Promise<boolean> => {
    if (isWorldSetting) {
      if (!textContent.trim()) {
        setError("World Setting content cannot be empty.");
        return false;
      }
      const saved = await perform(() => patchNode(node.node_id, {
        structured_content: {
          ...node.structured_content,
          content: textContent,
        },
      }));
      if (saved) setDirty(false);
      return saved;
    }

    if (canAutosavePrompt && !(await promptAutosave.flush())) return false;

    if (isRunnableScript && !prompt.trim()) {
      setError("Enter a prompt before running this node.");
      return false;
    }

    const saved = await perform(() => patchNode(node.node_id, {
      title: title.trim() || node.title,
      ...(usesProvider ? {
        model_selection_mode: modelSelectionMode,
        model_ref: modelSelectionMode === "explicit" ? modelRef : null,
        parameters,
      } : {}),
      ...(editsTextContent ? {
        structured_content: {
          ...node.structured_content,
          content: textContent,
        },
      } : {}),
    }));
    if (saved) {
      setDirty(false);
      setParameterMigrationRequired(false);
    }
    return saved;
  };

  const needsBilling = isCodex && usesProvider;
  const confirmingRun = needsBilling && billingNodeId === node.node_id;
  const run = async (confirmed = false) => {
    if (settingsPending || executorStatus !== "ready" || runInFlightRef.current || runPending || acceptedRunActive) return;
    if (needsBilling && !confirmed) {
      setBillingNodeId(node.node_id);
      return;
    }
    if (canAutosavePrompt && !prompt.trim()) {
      setError("Enter a prompt before running this node.");
      return;
    }
    const releasePreparation = onRunStart?.(node);
    if (onRunStart && !releasePreparation) return;
    runInFlightRef.current = true;
    setRunning(true);
    setError(null);
    setErrorAction(null);
    try {
      if (canAutosavePrompt && !(await promptAutosave.flush())) return;
      if (draftBaseRef.current.node_id !== node.node_id || draftBaseRef.current.workflow_id !== node.workflow_id) return;
      if ((dirty || (usesProvider && parameterMigrationRequired)) && !(await save())) return;
      if (draftBaseRef.current.node_id !== node.node_id || draftBaseRef.current.workflow_id !== node.workflow_id) return;
      const runNode = editsGenerationPrompt
        ? { ...draftBaseRef.current, generation_prompt: prompt.trim() || null }
        : draftBaseRef.current;
      await perform(() => needsBilling && confirmed
        ? onRun(runNode, "provider", true)
        : onRun(runNode, usesCodex ? "codex" : "provider"));
    } finally {
      releasePreparation?.();
      runInFlightRef.current = false;
      setRunning(false);
    }
  };

  const saveImageToLibrary = async () => {
    if (!node.output_asset_id) return;
    const displayName = libraryName.trim();
    if (!displayName) {
      setError("Enter a name before saving this image.");
      return;
    }
    const saved = await perform(() => onSaveImageToLibrary(node.output_asset_id!, {
      category: libraryCategory,
      display_name: displayName,
    }));
    if (saved) setLibrarySaved(true);
  };

  return {
    title,
    setTitle: (value: string) => { setTitle(value); setDirty(true); },
    prompt,
    setPrompt: (value: string) => {
      setPrompt(value);
      if (canAutosavePrompt) promptAutosave.schedule(value);
      else setDirty(true);
    },
    textContent,
    setTextContent: (value: string) => { setTextContent(value); setDirty(true); },
    modelSelectionMode,
    modelRef,
    setModelSelection: (mode: "default" | "explicit", ref: string | null) => {
      setModelSelectionMode(mode);
      setModelRef(mode === "explicit" ? ref : null);
      setDirty(true);
    },
    parameters,
    setParameters: (value: Record<string, unknown>) => {
      const parameterState = normalizeProviderParameters(node.node_type, value);
      setParameters(parameterState.parameters);
      setParameterMigrationRequired(parameterState.migrated);
      setDirty(true);
    },
    libraryCategory,
    setLibraryCategory: (value: AgentCanvasImageLibraryCategoryV2) => {
      setLibraryCategory(value);
      setLibrarySaved(false);
    },
    libraryName,
    setLibraryName: (value: string) => { setLibraryName(value); setLibrarySaved(false); },
    librarySaved,
    pending: pending || running || runPending,
    running: running || runPending,
    error,
    errorAction,
    dirty,
    promptSaveStatus: promptAutosave.status,
    promptSaveError: promptAutosave.status === "conflict" ? "Prompt conflict needs your decision." : null,
    flushPrompt: promptAutosave.flush,
    retryPromptSave: promptAutosave.retry,
    discardPromptChanges: () => {
      const discarded = promptAutosave.discard();
      restoreFromNode();
      setPrompt(discarded);
      setDirty(false);
      setError(null);
      return discarded;
    },
    refreshWorkflow: onWorkflowRefresh,
    isReadyMedia,
    isWorldSetting,
    editsTextContent,
    editsGenerationPrompt,
    usesProvider,
    usesCodex,
    acceptedRunActive,
    perform,
    save,
    run: () => run(),
    confirmingRun,
    cancelRunConfirmation: () => setBillingNodeId(null),
    confirmRun: () => {
      setBillingNodeId(null);
      if (confirmingRun) void run(true);
    },
    saveImageToLibrary,
  };
}

export type NodeWorkbenchDraft = ReturnType<typeof useNodeWorkbenchDraft>;
