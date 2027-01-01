import { useId, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import type { AgentExecutionSettingsPatchV2 } from "../../../types-v2.ts";
import { ExecutionDialog } from "./ExecutionDialog.tsx";
import { ProviderBillingDialog } from "./ProviderBillingDialog.tsx";
import { useAgentCanvasExecutionSettings } from "./useAgentCanvasExecutionSettings.ts";

type ExecutionSettings = ReturnType<typeof useAgentCanvasExecutionSettings>;
type StandaloneProps = { workflowId: string; eventRevision: number };

export function AgentCanvasExecutionModeControl(props: StandaloneProps | { execution: ExecutionSettings }) {
  const t = useTranslation();
  const [open, setOpen] = useState(false);
  if (!("execution" in props)) return <StandaloneControl {...props} />;

  return <>
    <button type="button" aria-haspopup="dialog" aria-expanded={open} title={t("Execution")}
      aria-label={t("Execution")} onClick={() => setOpen(true)}>
      <SlidersHorizontal aria-hidden="true" />
      <span>{t("Execution")}</span>
    </button>
    {open && <ExecutionDialog title={t("Execution")} onDismiss={() => setOpen(false)}>
      <ExecutionFields key={props.execution.settings?.workflow_id} execution={props.execution} />
    </ExecutionDialog>}
  </>;
}

function StandaloneControl({ workflowId, eventRevision }: StandaloneProps) {
  const execution = useAgentCanvasExecutionSettings(workflowId, eventRevision);
  return <ExecutionFields key={workflowId} execution={execution} />;
}

function ExecutionFields({ execution }: { execution: ExecutionSettings }) {
  const t = useTranslation();
  const name = useId();
  const [billing, setBilling] = useState(false);
  const { settings, saving, loading, error, conflict } = execution;
  const disabled = loading || saving || !settings;
  const automatic = settings?.media_execution_mode === "automatic";
  const desiredMode = conflict?.patch.media_execution_mode;

  function request(patch: AgentExecutionSettingsPatchV2) {
    if (patch.generation_executor === "provider") setBilling(true);
    else void execution.update(patch);
  }

  return (
    <div className="agent-execution-mode" aria-busy={loading || saving}>
      <fieldset disabled={disabled}>
        <legend className="sr-only">{t("Execution")}</legend>
        {(["codex", "provider"] as const).map(executor => (
          <label key={executor}>
            <input type="radio" name={name} value={executor}
              aria-labelledby={`${name}-${executor}`} aria-describedby={`${name}-${executor}-hint`}
              checked={settings?.generation_executor === executor}
              onChange={() => request({ generation_executor: executor })} />
            <span>
              <strong id={`${name}-${executor}`}>{t(executor === "codex" ? "Use Codex" : "Use configured model services")}</strong>
              <small id={`${name}-${executor}-hint`}>{t(executor === "codex"
                ? "Give instructions in your Codex conversation and follow the results here."
                : "AdCraft sends new tasks to your configured providers, who may charge for them.")}</small>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="agent-execution-mode__control">
        <span>{t("Collaboration")}
          <small id={name}>{t("Allow future eligible media Drafts to run automatically")}</small>
        </span>
        <button type="button" role="switch" aria-label={t("Automatic media collaboration")}
          aria-checked={automatic} aria-describedby={name} disabled={disabled}
          onClick={() => request({ media_execution_mode: automatic ? "manual" : "automatic" })}>
          <i aria-hidden="true" />
        </button>
      </div>
      {conflict && (
        <div className="agent-execution-mode__conflict" role="alert">
          <span>{conflict.message}</span>
          <button type="button" disabled={disabled || Boolean(error)}
            aria-label={desiredMode ? t(desiredMode === "automatic" ? "Retry Automatic" : "Retry Manual") : t("Retry")}
            onClick={() => request(conflict.patch)}>
            {t("Retry")}
          </button>
          <button type="button" onClick={execution.dismissConflict}>{t("Keep current")}</button>
        </div>
      )}
      {error && (
        <div className="agent-execution-mode__conflict" role="alert">
          <span>{error}</span>
          <button type="button" disabled={loading} onClick={() => void execution.reload()}>{t("Retry")}</button>
        </div>
      )}
      <ProviderBillingDialog scope="project" open={billing} disabled={disabled} onCancel={() => setBilling(false)}
        onConfirm={() => {
          setBilling(false);
          void execution.update({ generation_executor: "provider", confirm_provider_billing: true });
        }} />
    </div>
  );
}
