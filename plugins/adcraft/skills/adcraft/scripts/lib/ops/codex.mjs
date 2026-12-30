import { AdcraftError } from "../errors.mjs";
import { assertAllowedOrigin } from "../http.mjs";
import { failure } from "../context.mjs";
import { checkedSession, register, sessionId } from "../codex-session.mjs";
import {
  currentClaim, locked, prepare, projectFolder, recover, saveClaim, sha, taskPath,
} from "../codex-folder.mjs";
import { returnResult } from "../codex-submit.mjs";
import { changeProjectExecutor, projectState, updateRequired } from "./executor.mjs";
import { projectForStatus, remember, resolveProject, showCanvas } from "./projects.mjs";

async function open(ctx, projectId, { select = true } = {}) {
  const api = await ctx.getApi();
  assertAllowedOrigin(api.origin);
  const project = select ? await resolveProject(ctx, projectId) : await projectForStatus(ctx, projectId);
  if (!project) throw new AdcraftError("no_project", "Choose a project_id with adcraft_projects, or create a new project.");
  const path = "/api/v2/workflows/" + encodeURIComponent(project.workflow_id) + "/codex";
  const root = projectFolder(ctx.config.dir, api.origin, project.workflow_id);
  return { api, project, path, root, signal: ctx.signal, mcp: ctx.mcp };
}

async function get(work, suffix, query) {
  try {
    return (await work.api.get(work.path + suffix, { query, signal: work.signal })).data;
  } catch (error) {
    if (["http_404", "http_405"].includes(error.code)) throw updateRequired();
    throw error;
  }
}

function compact({ task_id, node_id, kind, title, shot_number, status, stage, stage_note, error, claim, input_version, result }) {
  return {
    task_id, node_id, kind, title, shot_number, status, stage, stage_note, error, claim, input_version,
    version_id: result?.version_id ?? result?.text_version_id,
  };
}

function next(project, tool, why, args = {}) {
  return [{ tool, arguments: { project_id: project.id, ...args }, why }];
}

function continueWork(project, tasks, recovery, brief) {
  const recovered = recovery.find(entry => !entry.other_session && (entry.files.length || entry.pending));
  if (recovered) {
    return next(project, recovered.reclaim ? "adcraft_claim" : "adcraft_submit",
      "Review the recovered output and verify its input version. Do not generate it again.",
      recovered.reclaim ? { task_ids: [recovered.task_id], ...recovered.agent }
        : { task_id: recovered.task_id, ...recovered.pending?.execution, file: recovered.pending?.file,
          file_sha256: recovered.pending?.file_sha256 });
  }
  const ready = tasks.find(task => task.status === "waiting" || (task.status === "claimed" &&
    (task.claim?.expired || recovery.some(entry => entry.task_id === task.task_id && entry.reclaim))));
  if (ready) {
    const role = ready.kind === "text" ? "planning" : ready.kind;
    return next(project, "adcraft_claim", "Use the actual agent label and model.", { task_ids: [ready.task_id], role, label: role });
  }
  if (tasks.some(task => task.status === "claimed" || task.status === "publishing")) {
    return next(project, "adcraft_tasks", "Check current assignments and review returned files.");
  }
  if (!brief) return [];
  if (!brief.plan.exists) return next(project, "adcraft_plan", "Use the settled facts and pinned material versions.");
  const drafts = brief.nodes.filter(node => node.executor === "codex" && !node.has_result &&
    node.node_type !== "editing" && node.status === "draft").map(node => node.node_id);
  if (drafts.length) return next(project, "adcraft_run", "Start the intended draft nodes.", { node_ids: drafts.slice(0, 32) });
  return next(project, "adcraft_film", "Check shot coverage, sound and length.");
}

function capability(abilities, kind, references) {
  const required = [kind];
  if (references) required.push("reference_input");
  if (kind !== "text") required.push("file_return");
  const unmet = required.filter(key => abilities[key].state !== "available");
  const state = unmet.some(key => abilities[key].state === "unavailable") ? "unavailable" : unmet.length ? "unknown" : "available";
  return { state, required, reasons: unmet.map(key => abilities[key].reason || key + " unchecked") };
}

export async function takeover(ctx, input) {
  const work = await open(ctx, input.project_id, { select: false });
  const { project } = work;
  let brief = await get(work, "/brief");
  if (brief.generation_executor === "provider" && !input.use_codex) {
    const question = input.node_id
      ? (brief.language === "zh" ? "要让本次 Codex 会话接手这个节点吗？" : "Should this Codex conversation take over this node?")
      : (brief.language === "zh" ? "要把这个项目从模型服务切换到当前 Codex 会话吗？"
        : "Should this Codex conversation take over the project from the configured provider?");
    return {
      summary: question,
      data: {
        project, state: "needs_input", executor: "provider", pending: { question }, nodes: brief.nodes,
        next: next(project, "adcraft_takeover", "Only after the user requests Codex in this conversation.",
          { node_id: input.node_id, use_codex: true }),
        warnings: [],
      },
    };
  }
  const node = input.node_id && brief.nodes.find(n => n.node_id === input.node_id);
  if (input.node_id && node?.executor !== "codex") {
    throw new AdcraftError("codex_required", "Choose an existing Codex node. Use adcraft_executor for an authorized change.");
  }
  const session = await register(work, input);
  if (!node && brief.generation_executor === "provider") {
    await changeProjectExecutor(ctx, project, "codex");
    brief = await get(work, "/brief");
  }
  if (!node && brief.generation_executor !== "codex") throw new AdcraftError("executor_changed", "Check the current project executor.");
  await remember(ctx, work.api, project);
  const { abilities, agent_model } = session;
  const { nodes, facts, open_question, materials, plan } = brief;
  const list = await get(work, "/tasks", { status: "all", node_id: input.node_id, limit: 100 });
  const attempts = list.tasks;
  const queued = list.queued.filter(item => !node || item.node_id === node.node_id);
  const active = attempts.filter(t => ["waiting", "claimed", "publishing"].includes(t.status));
  const recovery = await recover(work, attempts);
  const tasks = active.map(compact);
  const capabilities = {};
  for (const kind of ["text", "image", "video", "audio"]) {
    capabilities[kind] = { ...capability(abilities, kind, false), with_references: capability(abilities, kind, true) };
  }
  if (abilities.video.tool === "local_composition") capabilities.video.preview_only = true;
  const warnings = Object.entries(abilities).filter(([, a]) => a.state !== "available")
    .map(([kind, a]) => kind + " — " + (a.reason || a.state));
  if (agent_model.reason) warnings.push(agent_model.reason);
  if (input.open !== false) warnings.push(...await showCanvas(ctx, project));
  ctx.session.accepted++;
  return {
    summary: brief.language === "zh" ? `已接手《${project.name}》。当前有 ${tasks.length} 个待处理任务。`
      : `Connected to “${project.name}” with ${tasks.length} open tasks.`,
    data: {
      state: "ready", project, executor: brief.generation_executor, node_id: input.node_id, session_id: sessionId, abilities, agent_model, capabilities,
      language: brief.language, workflow_revision: brief.workflow_revision, media_execution_mode: brief.media_execution_mode,
      target_seconds: brief.target_seconds, aspect_ratio: brief.aspect_ratio, facts,
      direction: facts.find(f => f.key === "world_setting")?.value, open_question, pending: null,
      materials, nodes, plan, tasks, queued, recovery, warnings, next: continueWork(project, tasks, recovery, node ? null : brief),
    },
  };
}

export async function plan(ctx, { project_id, request_key, ...body }) {
  const work = await open(ctx, project_id);
  const { project, api, path, signal } = work;
  const state = await projectState(ctx, project);
  if (!state) throw updateRequired();
  if (state.generation_executor !== "codex") {
    throw new AdcraftError("codex_required", "Ask the user before switching this project with adcraft_takeover.");
  }
  const json = { request_key: request_key ?? "plan-" + sha(JSON.stringify(body)), ...body };
  const { data } = await api.post(path + "/plan", { json, signal });
  const nodes = data.items.map(item => ({ ...item, id: item.node_id }));
  const nextStep = next(project, "adcraft_canvas", "Choose the draft nodes to start with adcraft_run. Check executor overrides first.");
  return {
    summary: `Storyboard saved. ${data.shot_count} shots, ${data.planned_seconds}s. No generation started.`,
    data: { state: "ready", project, nodes, plan: data, pending: null, warnings: [], next: nextStep },
  };
}

export async function tasks(ctx, { project_id, shot_number, node_id, status = "all" }) {
  const work = await open(ctx, project_id);
  const { project } = work;
  const list = await get(work, "/tasks", { node_id, status, limit: 100 });
  const selected = item => (!shot_number || item.shot_number === shot_number) && (!node_id || node_id === item.node_id);
  const tasks = list.tasks.filter(selected).map(compact);
  const queued = list.queued.filter(selected);
  const recovery = await recover(work, tasks);
  const nodes = [...tasks, ...queued.map(t => ({ ...t, status: "queued" }))].map(t => ({
    id: t.node_id, title: t.title, shot_number: t.shot_number, status: t.status === "claimed" ? "working" : t.status,
  }));
  return {
    summary: `${tasks.length} task attempts, ${queued.length} queued nodes. Check waiting_for_node_ids for missing inputs.`,
    data: { state: "ready", project, tasks, queued, recovery, nodes, pending: null, warnings: [],
      next: continueWork(project, tasks, recovery) },
  };
}

export async function claim(ctx, { project_id, task_ids, take_over, role, label, model }) {
  const work = await open(ctx, project_id);
  const claims = [];
  const problems = [];
  for (const id of new Set(task_ids)) {
    work.signal.throwIfAborted();
    try {
      const claim = await locked(work, id, () => prepare(work, id, { role, label, model }, take_over));
      claims.push(claim);
    } catch (error) {
      if (task_ids.length === 1 || work.signal.aborted) throw error;
      problems.push({ task_id: id, ...failure(error).error });
    }
  }
  return {
    summary: `${claims.length} assignments prepared. Check existing files before delegating.`,
    data: {
      state: !problems.length ? "ready" : claims.length ? "partial" : "failed", project: work.project, claims, problems,
      nodes: claims.map(c => ({ id: c.node_id, shot_number: c.shot_number, status: "working" })),
      pending: null, warnings: problems.map(p => p.message),
      next: next(work.project, "adcraft_tasks", "Review completed files before submitting. Continue independent work."),
    },
  };
}

export async function report(ctx, { project_id, task_id, stage, note, problem, message, retryable = false }) {
  const work = await open(ctx, project_id);
  const { project, api, signal } = work;
  return locked(work, task_id, async () => {
    const stop = stage === "blocked" || stage === "failed";
    if (stop && (!problem || !message?.trim())) throw new AdcraftError("invalid_arguments", "Give the problem and a short message.");
    const record = await currentClaim(work, task_id, { allowUnclaimed: stop });
    const claim_id = record?.claim_id;
    const remark = (note || message)?.trim().slice(0, 300) || undefined;
    const action = stop ? "fail" : stage === "release" ? "release" : "progress";
    if (stop && !claim_id) await checkedSession(work);
    const json = stop ? { session_id: sessionId, claim_id, outcome: stage, problem, message, retryable }
      : action === "release" ? { claim_id, note: remark } : { claim_id, stage, note: remark };
    const { data } = await api.post(taskPath(work, task_id) + "/" + action, { json, signal });
    if (record && action !== "progress") await saveClaim(work, { ...record, released: true, pending: null });
    return {
      summary: `${data.title} — ${stage}. ${stop ? message : remark ?? ""}`.trim(),
      data: { state: "ready", project, task: compact(data), nodes: [{ id: data.node_id, status: data.status }],
        warnings: [], pending: null, next: next(project, "adcraft_tasks", "Continue the other assignments.") },
    };
  });
}

export async function submit(ctx, input) {
  const work = await open(ctx, input.project_id);
  const { project } = work;
  const result = await locked(work, input.task_id, () => returnResult(ctx, work, input));
  const { released_node_ids = [] } = result.data.receipt;
  if (released_node_ids.length) {
    try {
      const list = await get(work, "/tasks", { status: "open", limit: 100 });
      const ready = list.tasks.filter(t => released_node_ids.includes(t.node_id) && t.status === "waiting").map(compact);
      result.data.ready_tasks = ready;
      if (ready.length) result.data.next = continueWork(project, ready, []);
    } catch {
      result.data.warnings.push("Result accepted. Check adcraft_tasks for newly ready work.");
    }
  }
  return result;
}
