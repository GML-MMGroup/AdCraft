import { CircleAlert, CirclePause, Clock3, CircleCheck, CircleX, WandSparkles } from "lucide-react";
import { useCodexCanvas } from "./context.ts";
import { nodeCopy, useNodeLanguage } from "./nodeCopy.ts";
import { codexErrorMessage } from "./errors.ts";
import type { CodexNodeStateV1 } from "./wire.ts";

export function CodexTaskSummary({ entry }: { entry: CodexNodeStateV1 }) {
  const language = useNodeLanguage();
  const copy = nodeCopy[language];
  const { nodeTitles } = useCodexCanvas();
  const { queued } = entry;
  const task = queued ? null : entry.task;
  const status = task?.status ?? "waiting";
  const agent = task?.result?.execution.agent ?? task?.claim?.agent;
  const Icon = {
    waiting: Clock3, claimed: WandSparkles, publishing: WandSparkles, succeeded: CircleCheck,
    blocked: CirclePause, failed: CircleAlert, cancelled: CircleX, superseded: CircleX,
  }[status];
  const title = queued ? copy.waitingFor(queued.waiting_for_node_ids.map(id => nodeTitles.get(id))
    .filter(Boolean).join(language === "zh" ? "、" : ", "))
    : status === "waiting" ? copy.unclaimed
    : ["blocked", "failed", "cancelled", "superseded"].includes(status) ? copy.status[status]
    : agent?.label ?? copy.status[status];
  const detail = task?.error ? codexErrorMessage(task.error, language)
    : task?.stage_note || (task?.stage && copy.stage[task.stage]);
  return (
    <div className="codex-task-summary" data-state={status} aria-hidden="true">
      <Icon size={23} strokeWidth={1.6} />
      <strong>{title}</strong>
      {detail && <span>{detail}</span>}
    </div>
  );
}
