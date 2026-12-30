import { AdcraftError } from "../errors.mjs";
import { projectState, updateRequired } from "./executor.mjs";

// A queued shot can be several steps downstream from the task the supervisor needs to claim.
export function openWork(project, state, nodeIds) {
  if (!state) return null;
  const byId = new Map(state.nodes.map((node) => [node.node_id, node]));
  const selected = new Set(nodeIds ?? byId.keys());
  const tasks = [];
  const queued = [];
  const nodes = [];
  for (const id of selected) {
    const { task, queued: waiting } = byId.get(id) ?? {};
    if (waiting) {
      for (const source of waiting.waiting_for_node_ids ?? []) selected.add(source);
      queued.push(waiting);
      nodes.push({ id, type: waiting.kind, executor: "codex", title: waiting.title, status: "queued", shot_number: waiting.shot_number });
    } else if (task && ["waiting", "claimed"].includes(task.status)) {
      const { task_id, kind, title, status, shot_number, stage, claim, error } = task;
      tasks.push({ task_id, node_id: id, kind, title, status, shot_number, stage, claim, error });
      nodes.push({ id, type: kind, executor: "codex", title, shot_number, status: status === "claimed" ? "working" : "waiting" });
    }
  }
  if (!tasks.length && !queued.length) return null;
  const project_id = project.id;
  const first = tasks.find((task) => task.status === "waiting" || task.claim?.expired);
  const role = first?.kind === "text" ? "planning" : first?.kind;
  const next = first ? {
    tool: "adcraft_claim",
    arguments: { project_id, task_ids: [first.task_id], role, label: role },
    why: first.claim?.expired ? "Reclaim the expired assignment and check for finished files before generating again."
      : "Claim the task for the chosen agent. Use the actual role, label and model.",
  } : {
    tool: "adcraft_tasks", arguments: { project_id },
    why: "Check current assignments and inputs. Review finished files and return them with adcraft_submit.",
  };
  return {
    summary: "Codex work is open. Continue in this conversation. 请在当前 Codex 会话中继续处理。",
    data: { state: "needs_input", project, executor: state.generation_executor, nodes, tasks, queued,
      pending: null, next: [next], warnings: [] },
  };
}

export async function supervisor(ctx, project) {
  if ((await projectState(ctx, project))?.generation_executor !== "codex") return null;
  return {
    summary: "The main Codex agent directs this project here. No director message was sent. 由当前会话的主代理统筹。",
    data: {
      state: "needs_input", project, executor: "codex", pending: null, nodes: [], warnings: [],
      next: [{ tool: "adcraft_takeover", arguments: { project_id: project.id },
        why: "Report the six checked abilities, keep settled facts and plan here." }],
    },
  };
}

export async function shotNode(ctx, project, input) {
  if (input.node_id) throw new AdcraftError("invalid_redraw", "Choose either node_id or shot_number.");
  if (!await projectState(ctx, project)) throw updateRequired();
  const api = await ctx.getApi();
  const { data } = await api.get(`/api/v2/workflows/${encodeURIComponent(project.workflow_id)}/codex/brief`, { signal: ctx.signal });
  let matches = data.nodes.filter((node) => node.shot_number === input.shot_number &&
    ["image", "video"].includes(node.node_type) && (!input.media || input.media === node.node_type));
  if (!input.media && matches.some((node) => node.node_type === "image")) {
    matches = matches.filter((node) => node.node_type === "image");
  }
  if (matches.length !== 1) {
    throw new AdcraftError("shot_not_found", `Could not identify one result for shot ${input.shot_number}. Choose its node_id.`);
  }
  return matches[0].node_id;
}
