import { useCallback, useEffect, useRef, useState } from "react";

import { agentCanvasApi, isV2ApiError } from "../../../api/agentCanvasApi.ts";
import { useUiLocale } from "../../../i18n/locale.tsx";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import type {
  AgentExecutionSettingsPatchV2,
  AgentExecutionSettingsV2,
} from "../../../types-v2.ts";
import { codexErrorMessage } from "../codex/errors.ts";

type SettingsConflict = {
  patch: AgentExecutionSettingsPatchV2;
  message: string;
};

type SettingsRead = ReturnType<typeof agentCanvasApi.agentCanvasExecutionSettings>;

function newestSettings(value: AgentExecutionSettingsV2) {
  return (previous: AgentExecutionSettingsV2 | null) =>
    previous?.workflow_id === value.workflow_id && previous.revision > value.revision ? previous : value;
}

const executionSettingsReads = new Map<string, {
  promise: SettingsRead;
  expiresAt: number;
}>();

function readExecutionSettings(workflowId: string, force = false): SettingsRead {
  const existing = executionSettingsReads.get(workflowId);
  if (!force && existing && (existing.expiresAt === 0 || existing.expiresAt > Date.now())) {
    return existing.promise;
  }
  if (force) executionSettingsReads.delete(workflowId);
  const promise = agentCanvasApi.agentCanvasExecutionSettings(workflowId);
  executionSettingsReads.set(workflowId, { promise, expiresAt: 0 });
  void promise.then(() => {
    const current = executionSettingsReads.get(workflowId);
    if (current?.promise === promise) current.expiresAt = Date.now() + 1000;
  }).catch(() => {
    if (executionSettingsReads.get(workflowId)?.promise === promise) {
      executionSettingsReads.delete(workflowId);
    }
  });
  return promise;
}

export function __resetExecutionSettingsReadsForTests() {
  executionSettingsReads.clear();
}

export function useAgentCanvasExecutionSettings(
  workflowId: string,
  eventRevision: number,
) {
  const t = useTranslation();
  const language = useUiLocale() === "zh-CN" ? "zh" : "en";
  const [saved, setSaved] = useState<AgentExecutionSettingsV2 | null>(null);
  const [loadedWorkflowId, setLoadedWorkflowId] = useState<string | null>(null);
  const loading = loadedWorkflowId !== workflowId;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<SettingsConflict | null>(null);
  const activeWorkflowIdRef = useRef(workflowId);
  const readSequence = useRef(0);
  activeWorkflowIdRef.current = workflowId;
  const settings = saved?.workflow_id === workflowId ? saved : null;

  const load = useCallback(async (force = true) => {
    if (!workflowId) return;
    const sequence = ++readSequence.current;
    setLoadedWorkflowId(null);
    try {
      const { value } = await readExecutionSettings(workflowId, force);
      if (activeWorkflowIdRef.current !== workflowId || sequence !== readSequence.current) return;
      setSaved(newestSettings(value));
      setError(null);
    } catch {
      if (activeWorkflowIdRef.current === workflowId && sequence === readSequence.current) {
        setError(t("Execution settings could not be loaded. Try again."));
      }
    } finally {
      if (activeWorkflowIdRef.current === workflowId && sequence === readSequence.current) setLoadedWorkflowId(workflowId);
    }
  }, [t, workflowId]);

  useEffect(() => {
    setConflict(null);
    setError(null);
    setSaving(false);
    setSaved(null);
  }, [workflowId]);

  useEffect(() => {
    void load(eventRevision > 0);
  }, [eventRevision, load]);

  const reload = useCallback(() => load(), [load]);

  // Nothing can run before the settings are known, so keep asking for them.
  useEffect(() => {
    if (settings || !error) return;
    const timer = window.setInterval(() => void load(false), 10_000);
    return () => window.clearInterval(timer);
  }, [settings, error, load]);

  const update = async (patch: AgentExecutionSettingsPatchV2) => {
    if (!settings || loading || saving) return;
    setSaving(true);
    setError(null);
    setConflict(null);
    try {
      const { value } = await agentCanvasApi.patchAgentCanvasExecutionSettings(
        workflowId, patch, settings.revision,
      );
      executionSettingsReads.delete(workflowId);
      if (activeWorkflowIdRef.current !== workflowId) return;
      setSaved(newestSettings(value));
    } catch (cause) {
      if (activeWorkflowIdRef.current !== workflowId) return;
      if (isV2ApiError(cause) && [409, 412, 428].includes(cause.status)) {
        await load();
        if (activeWorkflowIdRef.current === workflowId) {
          const message = cause.status === 409 ? codexErrorMessage(cause, language)
            : t(cause.status === 428
              ? "Execution mode was reloaded because its revision was missing. Retry the change explicitly."
              : "Execution mode changed in another session. Review the current value, then retry.");
          setConflict({ patch, message });
        }
      } else if (isV2ApiError(cause) && (cause.code === "agent_execution_mode_invalid" || cause.code === "generation_executor_invalid")) {
        setError(t("The selected execution mode is not supported."));
      } else if (isV2ApiError(cause) && cause.code === "workflow_not_found") {
        setError(t("This workflow no longer exists."));
      } else if (isV2ApiError(cause) && cause.code === "workflow_not_agent_canvas") {
        setError(t("Execution mode is unavailable for this workflow."));
      } else {
        setError(codexErrorMessage(cause, language));
      }
    } finally {
      if (activeWorkflowIdRef.current === workflowId) setSaving(false);
    }
  };

  return {
    settings, loading, saving, error, conflict, update, reload,
    dismissConflict: () => setConflict(null),
  };
}
