import { useEffect, useState } from "react";
import { Check, Copy, Info } from "lucide-react";

import { useTranslation } from "../../../i18n/useTranslation.ts";
import { ExecutionDialog } from "../settings/ExecutionDialog.tsx";
import { useCodexCanvas } from "./context.ts";
import type { CodexProjectStateV1 } from "./wire.ts";
import "./codex-status.css";

export function CodexInstruction({ compact = false }: { compact?: boolean }) {
  const { state, projectName, projectId } = useCodexCanvas();
  const t = useTranslation();
  const instruction = t("$adcraft Continue the AdCraft project “{name}” ({id})", {
    name: state?.project_name ?? projectName,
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

export function CodexStatusStrip() {
  const { state, isCodex } = useCodexCanvas();
  const t = useTranslation();
  const [open, setOpen] = useState(false);
  if (!isCodex || !state) return null;

  const { connection, counts, queued_count } = state;
  const unclaimed = counts.waiting ?? state.nodes.filter(node => node.task?.status === "waiting").length;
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
          {!!counts.failed && <span className="is-failed">{t("Failed {count}", { count: counts.failed })}</span>}
        </div>
      </div>
      <CodexInstruction compact />
      <button type="button" aria-haspopup="dialog" aria-label={t("Capabilities")} title={t("Capabilities")}
        onClick={() => setOpen(true)}>
        <Info size={15} aria-hidden="true" /><span>{t("Capabilities")}</span>
      </button>
      {open && <ExecutionDialog title={t("Codex session details")} onDismiss={() => setOpen(false)}>
        <SessionReport connection={connection} />
        <CodexInstruction />
      </ExecutionDialog>}
    </section>
  );
}
