import { useEffect, useState } from "react";
import { Check, Copy, Info } from "lucide-react";

import { useTranslation } from "../../../i18n/useTranslation.ts";
import { ExecutionDialog } from "../settings/ExecutionDialog.tsx";
import { setNodeExecutor } from "./api.ts";
import { useCodexCanvas } from "./context.ts";
import { codexErrorMessage } from "./errors.ts";
import { nodeCopy, useNodeLanguage } from "./nodeCopy.ts";
import type { CodexProjectStateV1 } from "./wire.ts";
import "./codex-status.css";

export function CodexInstruction({ compact = false }: { compact?: boolean }) {
  const { state, projectName, projectId } = useCodexCanvas();
  const t = useTranslation();
  const instruction = t("$adcraft Continue the AdCraft project “{name}” ({id})", {
    name: Array.from((state?.project_name ?? projectName)
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim()).slice(0, 80).join(""),
    id: state?.project_id ?? projectId,
  });
  const [copy, setCopy] = useState<"copied" | "manual" | null>(null);

  useEffect(() => {
    if (copy !== "copied") return;
    const timer = window.setTimeout(() => setCopy(null), 2200);
    return () => window.clearTimeout(timer);
  }, [copy]);

  const label = copy === "copied" ? t("Copied") : t("Copy instruction");
  return (
    <div className={compact ? "codex-instruction is-compact" : "codex-instruction"}>
      {!compact && <p>{t("AdCraft cannot start Codex. Send this instruction in your Codex conversation.")}</p>}
      <code title={instruction}>{instruction}</code>
      <button type="button" title={label} aria-label={label} onClick={async () => {
        try {
          await navigator.clipboard.writeText(instruction);
          setCopy("copied");
        } catch {
          setCopy("manual");
        }
      }}>
        {copy === "copied" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        <span>{label}</span>
      </button>
      <span className="sr-only" role="status">{copy === "copied" && t("Copied")}</span>
      {copy === "manual" && (
        <ExecutionDialog title={t("Copy this text manually.")} onDismiss={() => setCopy(null)}>
          <textarea readOnly aria-label={t("Copy instruction")} value={instruction}
            onFocus={event => event.target.select()} />
        </ExecutionDialog>
      )}
    </div>
  );
}

export function CodexChatNotice() {
  const t = useTranslation();
  return (
    <section className="codex-chat-notice">
      <h3>{t("Continue in Codex")}</h3>
      <CodexInstruction />
    </section>
  );
}

const abilities = {
  text: "Text",
  reference_input: "Reference input",
  image: "Image",
  video: "Video",
  audio: "Audio",
  file_return: "File return",
} as const;
const availability = { available: "Available", unavailable: "Unavailable", unknown: "Unchecked" } as const;
const agents = { main: "Main agent", subagent: "Subagent", both: "Main agent and subagents" } as const;

function SessionReport({ connection }: { connection: CodexProjectStateV1["connection"] }) {
  const t = useTranslation();
  const { session } = connection;
  if (!session) return <p>{t("No Codex session has reported its capabilities yet.")}</p>;
  const model = session.agent_model;
  return (
    <div className="codex-session-report">
      {session.label && <strong>{session.label}</strong>}
      {!connection.connected && <p>{t("This session is disconnected. These are its last reported capabilities.")}</p>}
      <dl>
        {(Object.keys(abilities) as (keyof typeof abilities)[]).map(name => {
          const { state, tool, model, reason, runs_in } = session.abilities[name];
          const details = [tool, model, runs_in && t(agents[runs_in])].filter(Boolean);
          return (
            <div key={name}>
              <dt>{t(abilities[name])}</dt>
              <dd>
                <span data-state={state}>{t(availability[state])}</span>
                {details.length > 0 && <small>{details.join(" · ")}</small>}
                {reason && <small>{reason}</small>}
              </dd>
            </div>
          );
        })}
      </dl>
      <strong>{t("Subagent model")}</strong>
      <dl>
        <div><dt>{t("Requested")}</dt><dd>{model.requested || t("Not reported")}</dd></div>
        <div><dt>{t("Used")}</dt><dd>{model.used || t("Not reported")}</dd></div>
        {model.reason && <div><dt>{t("Reason")}</dt><dd>{model.reason}</dd></div>}
      </dl>
    </div>
  );
}

export function ExecutorReadNotice({ id }: { id?: string }) {
  const { executorStatus, refresh } = useCodexCanvas();
  const t = useTranslation();
  return (
    <div className="codex-read-notice">
      <span id={id} role="status">{t(executorStatus === "checking"
        ? "Checking who will run each node." : "Could not verify who will run each node.")}</span>
      <button type="button" onClick={refresh}>{t("Retry")}</button>
    </div>
  );
}

function ProviderNodes({ state, ids }: { state: CodexProjectStateV1; ids: string[] }) {
  const { nodeTitles, onExecutorChanged, refresh } = useCodexCanvas();
  const t = useTranslation();
  const language = useNodeLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function inherit(id: string) {
    setBusy(true);
    setError(null);
    try {
      onExecutorChanged(await setNodeExecutor(state.workflow_id, id, "inherit"));
    } catch (cause) {
      setError(cause);
      refresh();
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="codex-provider-nodes">
      <strong>{t("Nodes using paid providers")}</strong>
      {ids.map(id => {
        const title = nodeTitles.get(id) || state.nodes.find(node => node.node_id === id)?.task?.title || id;
        return <div key={id}>
          <span>{title}</span>
          <button type="button" aria-label={t("Use project setting for {title}", { title })}
            disabled={busy} onClick={() => void inherit(id)}>{t("Use project setting")}</button>
        </div>;
      })}
      {error != null && <p role="alert">{codexErrorMessage(error, language)}</p>}
    </section>
  );
}

export function CodexStatusStrip() {
  const { state, isCodex, executorStatus } = useCodexCanvas();
  const { status } = nodeCopy[useNodeLanguage()];
  const t = useTranslation();
  const [open, setOpen] = useState(false);
  if (executorStatus !== "ready") return (
    <section className="codex-status-strip" aria-label={t(isCodex ? "Codex status" : "Execution")}>
      <ExecutorReadNotice id="codex-executor-status" />
      {isCodex && <CodexInstruction compact />}
    </section>
  );
  if (!isCodex || !state) return null;

  const { connection, counts, queued_count } = state;
  const providers = [...new Set([
    ...state.provider_node_ids ?? [],
    ...state.nodes.filter(node => node.executor_source === "node" && node.executor === "provider")
      .map(node => node.node_id),
  ])];
  const unclaimed = counts.waiting ?? state.nodes.filter(node => !node.queued && node.task?.status === "waiting").length;
  const waiting = !connection.connected || unclaimed > 0;
  return (
    <section className="codex-status-strip" aria-label={t("Codex status")}>
      <div role="status" className="codex-status-strip__summary">
        <strong data-waiting={waiting}>{t(waiting ? "Waiting for Codex to take over" : "Codex connected")}</strong>
        <div className="codex-status-strip__counts">
          <span>{t("Waiting {count}", { count: unclaimed + queued_count })}</span>
          <span>{t("Running {count}", { count: (counts.claimed ?? 0) + (counts.publishing ?? 0) })}</span>
          <span data-blocked={Boolean(counts.blocked)}>{t("Blocked {count}", { count: counts.blocked ?? 0 })}</span>
          <span>{t("Done {count}", { count: counts.succeeded ?? 0 })}</span>
          {!!counts.cancelled && <span>{status.cancelled} {counts.cancelled}</span>}
          {!!counts.superseded && <span>{status.superseded} {counts.superseded}</span>}
          {!!counts.failed && <span className="is-failed">{t("Failed {count}", { count: counts.failed })}</span>}
        </div>
      </div>
      {providers.length > 0 && <button type="button" className="codex-provider-count"
        aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {t("Paid provider · {count}", { count: providers.length })}
      </button>}
      <CodexInstruction compact />
      <button type="button" aria-haspopup="dialog" aria-label={t("Capabilities")} title={t("Capabilities")}
        onClick={() => setOpen(true)}>
        <Info size={15} aria-hidden="true" /><span>{t("Capabilities")}</span>
      </button>
      {open && <ExecutionDialog title={t("Codex session details")} onDismiss={() => setOpen(false)}>
        {providers.length > 0 && <ProviderNodes state={state} ids={providers} />}
        <SessionReport connection={connection} />
        <CodexInstruction />
      </ExecutionDialog>}
    </section>
  );
}
