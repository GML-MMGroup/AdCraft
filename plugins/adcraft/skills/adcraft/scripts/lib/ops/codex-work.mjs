import { AdcraftError } from "../errors.mjs";
import { projectWork, readReport, recover } from "../codex-folder.mjs";
import { taskTitle, taskTitles, workerName } from "../title.mjs";
import { projectState, updateRequired } from "./executor.mjs";

const number = n => ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
  "Ten", "Eleven", "Twelve"][n] ?? String(n);

export const stopped = status => ["blocked", "failed", "cancelled"].includes(status);

// A task that nobody has claimed shows as blocked while a text it needs is too long. It is still open.
export const isOpen = ({ status, finished_at }) =>
  ["waiting", "claimed", "publishing"].includes(status) || (status === "blocked" && !finished_at);

/** Why a run cannot go on. The server only says it in English. */
export function stopReason(error, nodes, zh) {
  const { node_id, limit } = error?.details ?? {};
  if (!zh || error?.code !== "codex_text_too_long" || !limit) return error?.message;
  return `${taskTitle({ title: nodes.find(node => node.node_id === node_id)?.title }, zh)}的文字超过 ${limit} 个字符，缩短后才能继续。`;
}

// A restored version need not be the result of the last successful task.
export async function describeAttempts(work, items, report, brief) {
  const ended = items.filter(item => item.executor !== "provider" && stopped(item.status));
  if (!brief && (!report || ended.length)) {
    brief = (await work.api.get(work.path + "/brief", { signal: work.signal })).data;
  }
  const zh = (brief?.language ?? report?.language) === "zh";
  const retained = new Map();
  for (const item of ended) {
    const node = brief.nodes.find(n => n.node_id === (item.node_id ?? item.id));
    if (!node?.has_result || node.executor !== "codex") continue;
    const version = brief.materials.find(m => m.version_id === node.version_id)?.version_no;
    const title = taskTitle(node, zh);
    const outcome = zh ? { blocked: "受阻", failed: "失败", cancelled: "已取消" }[item.status]
      : { blocked: "was blocked", failed: "failed", cancelled: "was cancelled" }[item.status];
    retained.set(item, zh ? `${title}重做${outcome}，仍显示${version ? "第 " + version + " 版" : "原版本"}。`
      : `The redo for ${title} ${outcome}. ${version ? "Version " + version : "The previous version"} is still visible.`);
  }
  const reasons = new Set(ended.filter(item => item.error?.code === "codex_text_too_long").map(item => stopReason(item.error, brief.nodes, zh)));
  return { zh, retained: [...retained.values()], ordinary: items.filter(item => !retained.has(item)), reasons };
}

export function capability(abilities, kind, references, ownFile = false) {
  const required = ownFile ? [] : [kind];
  if (!ownFile && references) required.push("reference_input");
  if (ownFile || kind !== "text") required.push("file_return");
  const unmet = required.filter(key => abilities[key].state !== "available");
  const state = unmet.some(key => abilities[key].state === "unavailable") ? "unavailable" : unmet.length ? "unknown" : "available";
  return { state, required, reasons: unmet.map(key => abilities[key].reason || key + " unchecked") };
}

async function knownBlockers(work, candidates, recovery, abilities) {
  const missing = new Map();
  if (!abilities || !candidates.length) return missing;
  const references = new Set();
  // Project state omits task briefs. Only fetch the pinned inputs when that distinction matters.
  if (abilities.reference_input.state === "unavailable") {
    const { data } = await work.api.get(work.path + "/tasks", { query: { status: "open", limit: 100 }, signal: work.signal });
    for (const task of data.tasks) {
      if (task.brief?.inputs.some(input => input.media_type !== "text")) references.add(task.task_id);
    }
  }
  for (const task of candidates) {
    const saved = recovery.find(entry => entry.task_id === task.task_id && entry.reclaim);
    const { required } = capability(abilities, task.kind, references.has(task.task_id), saved?.own_file);
    const key = required.find(key => abilities[key].state === "unavailable");
    if (key) missing.set(task, abilities[key].reason.trim());
  }
  return missing;
}

function counts({ ordinary: tasks, retained, reasons, zh }, queued, ready, missing) {
  const waiting = queued.filter(q => q.waiting_for_node_ids?.length).length;
  const results = [...retained];
  const add = (n, status, label, noun = "task") => {
    if (n) results.push(zh ? `${n} 项任务${status}。`
      : `${number(n)}${noun ? " " + noun + (n === 1 ? "" : "s") : ""} ${n === 1 ? "is" : "are"} ${label}.`);
  };
  add(ready.length, "可领取", "ready to claim");
  const blockers = new Map();
  for (const [task, reason] of missing) blockers.set(reason, [...blockers.get(reason) ?? [], task]);
  for (const [reason, blocked] of blockers) {
    const titles = taskTitles(blocked, zh);
    const end = /[.!?。！？]$/.test(reason) ? "" : zh ? "。" : ".";
    results.push(zh ? `${titles}只能登记为受阻，原因是${reason}${end}`
      : `${titles} can only be recorded as blocked. ${reason}${end}`);
  }
  add(waiting, "正在等待输入", "waiting for inputs", ready.length ? "" : "task");
  add(queued.length - waiting, "正在排队，请稍后再查看", "being scheduled. Check again shortly");
  add(tasks.filter(t => ["claimed", "publishing"].includes(t.status) && !ready.includes(t) && !missing.has(t)).length, "正在处理", "in progress");
  add(tasks.filter(t => t.status === "blocked").length, "受阻", "blocked");
  results.push(...reasons);
  add(tasks.filter(t => t.status === "failed").length, "失败", "unsuccessful");
  add(tasks.filter(t => t.status === "cancelled").length, "已取消", "cancelled");
  add(tasks.filter(t => t.status === "succeeded").length, "已完成", "complete");
  return results.join(zh ? "" : " ") || (zh ? "当前没有待处理的任务。" : "No tasks are pending.");
}

// Use one decision for the run, canvas, task list and takeover so no view waits on its own work.
export async function guidance(work, tasks, queued, recovery, report, brief) {
  const project_id = work.project.id;
  const display = await describeAttempts(work, tasks, report, brief);
  const { zh } = display;
  const step = (tool, args, why) => [{ tool, arguments: { project_id, ...args }, why }];
  const recovered = recovery.find(entry => !entry.other_session && (entry.files.length || entry.pending));
  const candidates = tasks.filter(t => t.status === "waiting" || (t.status === "claimed" &&
    (t.claim?.expired || recovery.some(entry => entry.task_id === t.task_id && entry.reclaim))));
  const missing = await knownBlockers(work, candidates, recovery, report?.abilities);
  const ready = candidates.filter(t => !missing.has(t));
  const result = { state: "ready", pending: null, next: [], summary: counts(display, queued, ready, missing) };
  if (recovered && !recovered.reclaim) {
    const { task_id, pending } = recovered;
    result.summary += zh ? "已有结果可供检查，请核对后提交。" : " A recovered result is ready for review and submission.";
    result.next = step("adcraft_submit", {
      task_id, ...pending?.execution, file: pending?.file, file_sha256: pending?.file_sha256,
      contains_version_ids: pending?.contains_version_ids?.length ? pending.contains_version_ids : undefined,
    }, zh ? "检查已有结果及输入版本，无需重新生成。" : "Review the recovered output and its input version before submitting.");
    return result;
  }
  const task = ready.find(t => t.task_id === recovered?.task_id) ?? ready[0] ?? candidates[0];
  if (task) {
    const saved = recovery.find(entry => entry.task_id === task.task_id && entry.reclaim);
    const placement = report?.abilities[task.kind]?.runs_in;
    const main = saved ? saved.agent.role === "main" : placement === "main" || (missing.has(task) && placement !== "subagent");
    const model = report?.agent_model;
    if (!saved && !main && model?.requested && !model.used) {
      const question = zh ? "指定的子代理模型不可用，可以改用哪个模型？"
        : "The requested worker model is unavailable. Which model may I use?";
      return { state: "needs_input", summary: result.summary + (zh ? "" : " ") + question, pending: { question },
        next: step("adcraft_takeover", {}, zh ? "领取前先报告用户同意的模型。" : "Report the approved model before claiming.") };
    }
    const role = main ? "main" : task.kind === "text" ? "planning" : task.kind;
    const label = workerName(role, zh);
    const why = main ? (zh ? "主代理必须亲自调用该工具。" : "The main agent must call this tool.")
      : (zh ? "用实际执行的子代理和模型领取任务。" : "Claim for the selected worker and model.");
    const check = zh ? "先检查已有文件，无需重新生成。" : " Check existing files before generating again.";
    result.next = step("adcraft_claim", {
      task_ids: [task.task_id], ...(saved?.agent ?? { role, label, model: main ? report?.abilities.text.model : model?.used }),
      own_file: saved?.own_file || undefined,
    }, missing.has(task) ? (zh ? "此调用只会登记任务受阻，不会开始生成。" : "This call only records the task as blocked.")
      : why + (saved || task.claim?.expired ? check : ""));
  } else if (queued.length || tasks.some(t => ["claimed", "publishing"].includes(t.status))) {
    result.state = "working";
    result.next = step("adcraft_tasks", {}, zh ? "稍后再查看任务和可用输入。" : "Check again for assignments and available inputs.");
  }
  return result;
}

// A queued shot can be several steps downstream from the task the supervisor needs to claim.
export async function openWork(work, state, nodeIds) {
  if (!state) return null;
  const { project } = work;
  const byId = new Map(state.nodes.map((node) => [node.node_id, node]));
  const selected = new Set(nodeIds ?? byId.keys());
  const tasks = [];
  const finished = [];
  const queued = [];
  const nodes = [];
  for (const id of selected) {
    for (const source of byId.get(id)?.queued?.waiting_for_node_ids ?? []) selected.add(source);
  }
  for (const { node_id: id, task, queued: waiting, executor } of state.nodes) {
    if (!selected.has(id)) continue;
    if (waiting) {
      queued.push(waiting);
      nodes.push({ id, type: waiting.kind, executor: "codex", title: waiting.title, status: "queued", shot_number: waiting.shot_number });
    } else if (task && isOpen(task)) {
      const { task_id, kind, title, status, shot_number, stage, claim, error, input_version } = task;
      tasks.push({ task_id, node_id: id, kind, title, status, shot_number, stage, claim, error, input_version });
      nodes.push({ id, type: kind, executor: "codex", title, shot_number, status: ["waiting", "blocked"].includes(status) ? status : "working" });
    } else if (task && executor === "codex") {
      finished.push(task);
      nodes.push({ id, type: task.kind, executor, title: task.title, shot_number: task.shot_number,
        status: task.status === "succeeded" ? "ready" : task.status });
    }
  }
  if (tasks.every(task => task.status === "blocked") && !queued.length) return null;
  const report = await readReport(work);
  const recovery = report && work.root ? await recover(work, tasks) : [];
  const { summary, ...action } = await guidance(work, [...tasks, ...finished], queued, recovery, report);
  return {
    summary, data: { ...action, project, executor: state.generation_executor, nodes, tasks, queued, recovery, warnings: [] },
  };
}

export async function supervisor(ctx, project) {
  if ((await projectState(ctx, project))?.generation_executor !== "codex") return null;
  const report = await readReport(projectWork(ctx, await ctx.getApi(), project));
  return {
    summary: report?.language === "zh" ? "由当前 Codex 会话的主代理统筹，未发送给导演。"
      : "The main Codex agent directs this project here. No director message was sent.",
    data: {
      state: "ready", project, executor: "codex", pending: null, nodes: [], warnings: [],
      next: [report ? {
        tool: "adcraft_tasks", arguments: { project_id: project.id },
        why: report.language === "zh" ? "在这里决定，再按任务和分镜继续。" : "Decide it here. Then go on with the tasks and the storyboard.",
      } : {
        tool: "adcraft_takeover", arguments: { project_id: project.id },
        why: "Report the six checked abilities, keep settled facts and plan here.",
      }],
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
