import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { failure } from "../context.mjs";
import { AdcraftError, toAdcraftError } from "../errors.mjs";
import { previewFor } from "../media.mjs";
import { DEFAULT_WAIT_SECONDS } from "../tools.mjs";
import { describeAttempts, openWork, stopReason, stopped } from "./codex-work.mjs";
import { readDirector } from "./director.mjs";
import { projectWork, readReport } from "../codex-folder.mjs";
import { taskTitle, taskTitles } from "../title.mjs";
import { checkFilm, executorFor, filmGuidance, projectState, updateRequired, usesCodex } from "./executor.mjs";
import { resolveProject } from "./projects.mjs";

const REFERENCE_ERROR = "AdCraft could not send this reference. Use an image reference or describe the clip in the prompt.";
const MODEL_ERROR = 'Check the provider key in AdCraft using adcraft_open with page "models".';
const running = (node) => node.status === "working" || node.status === "queued";
const pathFor = (project) => `/api/v2/workflows/${encodeURIComponent(project.workflow_id)}`;

function cleanMessage(value) {
  if (!value) return "";
  const { message } = failure(new AdcraftError("node_error", value)).error;
  return message.split(/[\r\n]|Traceback \(most recent call last\)/, 1)[0].trim();
}

function attemptError(node, live) {
  return node.latest_attempt?.error ?? live?.error ?? node.error;
}

function nodeError(error) {
  if (error?.code === "provider_reference_delivery_unavailable") return REFERENCE_ERROR;
  if (error?.code?.startsWith("provider_credentials_")) return MODEL_ERROR;
  const message = cleanMessage(error?.message);
  const action = error?.actionable_failure?.user_action;
  if (action === "revise") return `${message || "Generation failed."} Ask the user for a different prompt.`;
  if (action === "retry") return `${message || "Generation failed."} The provider may charge again for a retry.`;
  return message || "Generation failed. Check this node on the canvas.";
}

function checkCancelled(ctx) {
  if (ctx.signal?.aborted) throw new AdcraftError("cancelled", "The operation was cancelled.");
}

const isText = ({ node_type }) => node_type === "text" || node_type === "script";

// Text can be written by hand after a run that stopped. Only the record of that run stays failed.
// AdCraft reports this because the node's own time also changes with its title or prompt.
function rewritten({ node_id, latest_attempt: attempt }, state) {
  return ["failed", "blocked", "skipped_dependency", "cancelled"].includes(attempt?.status) &&
    Boolean(state?.nodes.find((node) => node.node_id === node_id)?.rewritten);
}

function nodeStatus(node, live, state) {
  const attempt = node.latest_attempt;
  if (rewritten(node, state)) return "ready";
  // The workflow is read after runtime. A newer terminal attempt supersedes its earlier phase.
  if (attempt?.execution_id && attempt.execution_id === live?.execution_id) {
    if (attempt.status === "succeeded" || attempt.status === "cancelled") return node.status;
    if (attempt.status === "failed") return "failed";
    if (["blocked", "skipped_dependency"].includes(attempt.status)) return "waiting";
  }
  if (live?.phase === "blocked_by_upstream" || live?.phase === "waiting_for_input") return "waiting";
  if (live?.phase === "queued") return "queued";
  if (live?.phase) return "working";
  switch (attempt?.status) {
    case "queued": return "queued";
    case "running": return "working";
    case "waiting":
    case "blocked":
    case "skipped_dependency": return "waiting";
    case "failed": return "failed";
    default: return live?.visible_status ?? node.status;
  }
}

function blocked(node, live) {
  return live?.blocked_by_node_ids?.length ||
    (node.latest_attempt?.execution_id === live?.execution_id &&
      ["blocked", "skipped_dependency"].includes(node.latest_attempt?.status));
}

function statuses(nodes, runtime, state) {
  const result = new Map();
  const byId = new Map(nodes.map((node) => [node.node_id, node]));
  const waiting = new Map();
  for (const node of nodes) {
    const live = runtime?.node_runtime?.[node.node_id];
    let status = nodeStatus(node, live, state);
    if (status === "ready" && isText(node) && !hasResult(node)) status = "draft";
    result.set(node.node_id, status);
    if (status !== "waiting" || blocked(node, live) || !runtime?.active_execution_id ||
        live?.execution_id !== runtime.active_execution_id) continue;
    // A prompt preparation barrier has the same phase as a block, but no blocked member IDs.
    const sources = live.waiting_for_node_ids?.length
      ? live.waiting_for_node_ids : (live.missing_required_source_node_ids ?? []);
    if (sources.length || live.phase === "blocked_by_upstream") waiting.set(node.node_id, sources);
  }
  // Between scheduler waves even the "missing" list can still contain just-completed inputs.
  // Resolve chains from their sources, leaving cycles and unavailable inputs for the user.
  let changed;
  do {
    changed = false;
    for (const [id, sources] of waiting) {
      if (!sources.every((source) => {
        const sourceNode = byId.get(source);
        if (sourceNode?.status === "ready") return true;
        const sourceLive = runtime?.node_runtime?.[source];
        return sourceLive?.execution_id === runtime?.active_execution_id &&
          ["queued", "working"].includes(result.get(source));
      })) continue;
      result.set(id, "queued");
      waiting.delete(id);
      changed = true;
    }
  } while (changed && waiting.size);
  return result;
}

function waitReason(node, live, status) {
  const sources = [live?.blocked_by_node_ids, live?.waiting_for_node_ids, live?.missing_required_source_node_ids]
    .find((ids) => ids?.length) ?? [];
  const stopped = blocked(node, live);
  const missing = stopped ? sources : sources.filter((id) => status.get(id) !== "ready");
  const error = cleanMessage(attemptError(node, live)?.message);
  if (!missing.length) return error || "Check the inputs on the canvas and run this node again.";
  const message = stopped ? "Blocked by upstream input" : "Waiting for input";
  return `${message} from ${missing.join(", ")}. ${error || "Run or reconnect the listed inputs on the canvas."}`;
}

/** Something another node can use. The words of a text node count even if nobody ran it. */
export function hasResult(node) {
  const { output_asset_id, structured_content } = node;
  if (!isText(node)) return Boolean(output_asset_id);
  const texts = ["content", "script_text", "text"].map((key) => structured_content?.[key]);
  return Boolean(texts.find((text) => typeof text === "string")?.trim());
}

// No cost question stops Codex work, so only the user may start again what they cancelled.
export const wasCancelled = (node) => node.latest_attempt?.status === "cancelled" && !hasResult(node);

export function restartQuestion(nodes, zh) {
  const names = taskTitles(nodes.map(({ title }) => ({ title })), zh);
  if (zh) return `${names}已被取消，要重新开始吗？`;
  return nodes.length === 1 ? `${names} was cancelled. Should I start it again?` : `${names} were cancelled. Should I start them again?`;
}

/** The nodes that cannot start before the sources are done, following chains up to the next result. */
export function heldBack(workflow, nodes, sources) {
  const candidates = new Set(nodes);
  const byId = new Map(workflow.nodes.map((node) => [node.node_id, node]));
  const held = new Set(sources);
  for (const { node_id } of held) {
    for (const { target_node_id, source, enabled } of workflow.bindings ?? []) {
      if (enabled === false || source.source_node_id !== node_id) continue;
      const target = byId.get(target_node_id);
      if (candidates.has(target) || !hasResult(target)) held.add(target);
    }
  }
  return nodes.filter((node) => held.has(node));
}

// A run skips a Codex node when one of its inputs failed. That input can have arrived since.
function skippedNode(workflow, node, byId, zh) {
  const missing = [];
  for (const { target_node_id, source, enabled } of workflow.bindings ?? []) {
    if (target_node_id !== node.node_id || enabled === false) continue;
    const input = byId.get(source.source_node_id);
    if (input && !hasResult(input)) missing.push(input);
  }
  if (!missing.length) return { status: node.output_asset_id ? "ready" : "draft" };
  const names = taskTitles(missing.map(({ title }) => ({ title })), zh);
  return { status: "blocked", error: zh ? `先补齐${names}，再重新运行这个节点。` : `Finish ${names} first, then run this node again.` };
}

export function mediaUrl(endpoints, assetId, versionId) {
  const url = new URL(`/api/v2/assets/${encodeURIComponent(assetId)}/content`, endpoints.web || endpoints.api);
  if (versionId) url.searchParams.set("v", versionId);
  return url.href;
}

export function summarizeNodes(workflow, runtime, { nodeIds, includePrompts = false, endpoints, state, zh } = {}) {
  const byId = new Map(workflow.nodes.map((node) => [node.node_id, node]));
  const states = statuses(workflow.nodes, runtime, state);
  return [...new Set(nodeIds ?? byId.keys())].map((id) => {
    const node = byId.get(id);
    if (!node) return { id, status: "failed", error: "This node was not found on the canvas. Check adcraft_canvas." };
    const live = runtime?.node_runtime?.[id];
    const status = states.get(id);
    const result = { id, type: node.node_type, role: node.creative_role, title: node.title, status };
    if (state) result.executor = executorFor(state, id);
    if (status === "waiting") result.error = waitReason(node, live, states);
    if (status === "failed") result.error = nodeError(attemptError(node, live));
    if (result.executor === "codex") {
      const task = state.nodes.find((n) => n.node_id === id)?.task;
      if (task) {
        result.task_id = task.task_id;
        result.shot_number = task.shot_number;
        result.stage = task.stage;
      }
      // A run can also stop before it opens a task. An earlier task then does not explain the state.
      const attempt = node.latest_attempt;
      const ended = task?.execution_id === attempt?.execution_id ? task : attempt;
      if (stopped(ended?.status) && !rewritten(node, state)) result.status = ended.status;
      if (result.status === "failed" || result.status === "blocked") {
        result.error = cleanMessage(stopReason(ended?.error ?? attemptError(node, live), workflow.nodes, zh)) ||
          "Check adcraft_tasks and the current Codex abilities.";
      }
      if (node.latest_attempt?.status === "skipped_dependency" && !rewritten(node, state)) {
        delete result.error;
        Object.assign(result, skippedNode(workflow, node, byId, zh));
      }
    }
    if (node.latest_attempt?.status === "cancelled" && status === "draft" && !rewritten(node, state)) {
      result.error = "Generation was cancelled.";
    }
    if (status === "ready" && node.output_asset_id) {
      result.asset_id = node.output_asset_id;
      if (node.output_asset_version_id) result.asset_version_id = node.output_asset_version_id;
      if (endpoints) result.media_url = mediaUrl(endpoints, result.asset_id, result.asset_version_id);
    }
    if (includePrompts && node.generation_prompt) result.prompt = node.generation_prompt;
    return result;
  });
}

function connections(workflow, nodeIds) {
  const selected = nodeIds && new Set(nodeIds);
  const result = [];
  for (const { source, target_node_id: to, input_role: role, enabled } of workflow.bindings ?? []) {
    const from = source.source_node_id ?? source.source_asset_id;
    if (selected && !selected.has(to) && !selected.has(from)) continue;
    const connection = { from, to, role };
    if (source.source_asset_version_id) connection.asset_version_id = source.source_asset_version_id;
    if (enabled === false) connection.enabled = false;
    result.push(connection);
  }
  return result;
}

const statusesZh = {
  ready: "已就绪", draft: "仍为草稿", waiting: "等待输入", queued: "排队中",
  working: "生成中", failed: "生成失败", blocked: "受阻", cancelled: "已取消",
};

function counts(nodes, zh = false) {
  const totals = new Map();
  for (const { status } of nodes) totals.set(status, (totals.get(status) ?? 0) + 1);
  return [...totals].map(([status, count]) => zh ? `${count} 个节点${statusesZh[status]}` : `${count} ${status}`).join(zh ? "，" : ", ");
}

function generationSummary(nodes) {
  const total = nodes.length;
  const type = nodes.every((n) => n.type === nodes[0].type) ? nodes[0].type : null;
  const label = { image: "image", video: "video", audio: "audio clip", script: "script" }[type] ?? "result";
  const failed = nodes.filter((node) => node.status === "failed");
  const blocked = nodes.filter((node) => node.status === "blocked");
  const reason = (failed[0] ?? blocked[0])?.error?.trim();
  if (failed.length === total) {
    if (reason?.startsWith("Generation failed")) return reason;
    return `Generation failed: ${reason}${/[.!?。！？]$/.test(reason) ? "" : "."}`;
  }
  if (total === 1 && nodes[0].error) return nodes[0].error;
  const parts = [];
  function add(count, description) {
    if (!count) return;
    const subject = total === 1 ? `The ${label}` : parts.length ? count
      : `${count === total ? count : count + " of " + total} ${label}s`;
    parts.push(`${subject} ${count === 1 ? "is" : "are"} ${description}`);
  }
  add(nodes.filter((n) => n.status === "ready").length, "ready");
  add(nodes.filter(running).length, "still being generated");
  add(nodes.filter((n) => n.status === "waiting").length, "waiting for input");
  add(nodes.filter((n) => n.status === "draft").length, "still in draft");
  add(blocked.length, "blocked");
  add(nodes.filter((n) => n.status === "cancelled").length, "cancelled");
  if (failed.length) parts.push(`${failed.length} failed`);
  return parts.join(", ") + "." + (reason ? " " + reason : "");
}

function addNext(data, step) {
  const steps = data.next ??= [];
  if (!steps.some((s) => s.tool === step.tool && isDeepStrictEqual(s.arguments, step.arguments))) steps.push(step);
}

function nodeSteps(data, ids, tool, args, why) {
  for (let offset = 0; offset < ids.length; offset += 32) {
    addNext(data, { tool, arguments: { project_id: data.project.id, node_ids: ids.slice(offset, offset + 32), ...args }, why });
  }
}

// Generation often ends in a later wait, which should save the way the drawing was asked to.
export function rememberSaveChoice(ctx, ids, { save, output_dir }) {
  const choices = ctx.session.saveChoices ??= new Map();
  for (const id of ids) choices.set(id, { save, output_dir });
}

function suggestSaves(ctx, data, zh, local) {
  const folders = new Map();
  for (const { id, asset_id, status, type } of data.nodes) {
    if (local && type === "editing") continue;
    const { save, output_dir } = ctx.session.saveChoices?.get(id) ?? {};
    if (!asset_id || status !== "ready" || save === false) continue;
    if (!folders.has(output_dir)) folders.set(output_dir, []);
    folders.get(output_dir).push(id);
  }
  for (const [output_dir, ids] of folders) {
    nodeSteps(data, ids, "adcraft_save", output_dir ? { output_dir } : {}, zh ? "将已完成的文件保存到本机。" : "Save the finished files to this computer.");
  }
}

function suggestRetries(data, workflow, runtime) {
  const failed = new Set(data.nodes.filter((n) => n.status === "failed" && n.executor !== "codex").map((n) => n.id));
  const ids = [];
  for (const node of workflow.nodes) {
    if (!failed.has(node.node_id)) continue;
    const error = attemptError(node, runtime?.node_runtime?.[node.node_id]);
    if (error?.actionable_failure?.user_action === "retry") ids.push(node.node_id);
  }
  nodeSteps(data, ids, "adcraft_run", { retry_failed: true }, "Retry the failed generation. The provider may charge again.");
}

function canRunDraft(node, shown) {
  // Only a skipped Codex node is shown as a draft again, once its inputs are there.
  const again = shown?.status === "draft" && node.latest_attempt?.status === "skipped_dependency";
  return node.status === "draft" && node.execution_mode !== "source_only" && node.node_type !== "editing" &&
    (!node.latest_attempt || again || !["queued", "waiting", "running", "blocked", "skipped_dependency"].includes(node.latest_attempt.status)) &&
    (!node.prompt_preparation || node.prompt_preparation.status === "ready") && node.generation_prompt?.trim();
}

function editingReady(workflow, node) {
  const { manifest, preview, active_export } = node.structured_content ?? {};
  if (!Number.isInteger(manifest?.manifest_revision) || manifest.manifest_revision < 1 ||
      ["queued", "exporting"].includes(active_export?.status)) return false;
  const clips = (manifest.video_entries ?? []).filter((entry) => entry.enabled !== false);
  if (!clips.length) return false;
  const inputs = manifest.bgm && manifest.bgm.enabled !== false ? [...clips, manifest.bgm] : clips;
  return inputs.every((entry) => {
    const audio = entry === manifest.bgm;
    const id = entry.binding_id || entry.asset_id;
    const clip = preview?.clips?.find((item) => item.reference_id === id);
    // The server's timeline preview also checks trim points and unplaced assets.
    const availability = audio ? preview?.bgm_availability : clip?.availability;
    if (availability) return availability === "available";
    if (clip?.warning) return false;
    const binding = workflow.bindings?.find((edge) => edge.binding_id === entry.binding_id);
    const source = workflow.nodes.find((n) => n.node_id === (clip?.node_id || binding?.source.source_node_id));
    if (entry.binding_id && !source?.output_asset_id) return false;
    const asset = workflow.assets?.find((a) => a.asset_id === (entry.asset_id || source?.output_asset_id));
    return asset ? asset.status === "ready" && asset.media_type === (audio ? "audio" : "video") : Boolean(source?.output_asset_id);
  });
}

async function suggestActions(ctx, data, workflow, nodeIds, state, zh, summary) {
  const project_id = data.project.id;
  const shown = new Map(data.nodes.map((n) => [n.id, n]));
  const all = workflow.nodes.filter((n) => (!nodeIds || nodeIds.includes(n.node_id)) && canRunDraft(n, shown.get(n.node_id)));
  const cancelled = workflow.nodes.filter((n) => wasCancelled(n) && executorFor(state, n.node_id) === "codex");
  const held = heldBack(workflow, all, cancelled);
  const drafts = all.filter((n) => !held.includes(n));
  if (drafts.length) {
    const args = nodeIds || drafts.length < all.length ? { node_ids: drafts.slice(0, 32).map((n) => n.node_id) } : { all_drafts: true };
    addNext(data, { tool: "adcraft_run", arguments: { project_id, ...args },
      why: zh ? "运行已就绪的草稿。" : "Generate the drafts that are ready to run." });
  }
  for (const node of workflow.nodes) {
    if (node.node_type !== "editing") continue;
    if (usesCodex(state)) {
      if (nodeIds && !nodeIds.includes(node.node_id)) continue;
      const film = await checkFilm(ctx, data.project, node.node_id);
      const guide = filmGuidance(data.project, film, zh);
      if (film.hand_cut) {
        // An editing node's output links to the automatic render, even after the user edits the cut.
        const shown = data.nodes.find(n => n.id === node.node_id);
        if (shown) {
          delete shown.asset_id;
          delete shown.asset_version_id;
          delete shown.media_url;
          shown.hand_cut = film.hand_cut;
        }
      }
      summary.push(guide.summary);
      data.next ??= [];
      for (const step of guide.data.next) addNext(data, step);
      if (guide.data.pending) {
        data.pending = guide.data.pending;
        data.state = "needs_input";
      }
      continue;
    }
    if (!editingReady(workflow, node)) continue;
    addNext(data, { tool: "adcraft_export", arguments: { project_id, node_id: node.node_id },
      why: `Export “${node.title}” from the finished clips.` });
  }
}

export function outputAsset(workflow, node) {
  if (!node.output_asset_id) return;
  return workflow.assets?.find((asset) => asset.asset_id === node.output_asset_id &&
    (!node.output_asset_version_id || asset.version_id === node.output_asset_version_id));
}

function referenceIssue(node, live, output, byId, bindings) {
  const attempt = node.latest_attempt;
  const provenance = output?.generation_provenance;
  const current = !attempt || attempt.execution_id === live?.execution_id;
  const omissions = provenance?.omitted_optional_inputs ?? (current ? live?.omitted_optional_inputs : null);
  if (omissions?.length) {
    const missing = omissions.filter((item) => item.reason_code === "omitted_no_output");
    if (!missing.length) {
      return `“${node.title}” was generated without some inputs because the model accepts fewer references than requested.`;
    }
    const names = missing.map((item) => item.source_title ?? byId.get(item.source_node_id)?.title).filter(Boolean);
    const list = names.length ? new Intl.ListFormat("en").format(names.map((name) => `“${name}”`)) : "a reference";
    return `“${node.title}” was generated without ${list}.` +
      (omissions.length > missing.length ? " The model also accepts fewer references than requested." : "");
  }
  // The server can freeze an existing source version before regenerating it in the same run.
  if (!attempt?.execution_id || attempt.status !== "succeeded") return;
  const used = provenance?.source_asset_version_ids;
  if (!used?.length) return;
  for (const edge of bindings) {
    if (edge.target_node_id !== node.node_id || edge.enabled === false || edge.input_role === "text_context") continue;
    if (edge.created_at > attempt.updated_at) continue;
    const source = byId.get(edge.source.source_node_id);
    if (source?.latest_attempt?.execution_id === attempt.execution_id && source.latest_attempt.status === "succeeded" &&
        source.output_asset_version_id && !used.includes(source.output_asset_version_id)) {
      return `“${node.title}” was generated without the new version of “${source.title}”.`;
    }
  }
}

export async function modelGuidance(ctx, data, workflow, runtime) {
  const providers = data.nodes.filter((node) => node.executor !== "codex");
  if (!providers.length) return;
  const ready = new Set(providers.filter((n) => n.status === "ready").map((n) => n.id));
  // A repeated run can show earlier results without polling for generation.
  if (!runtime && workflow.bindings.some((edge) => ready.has(edge.target_node_id) && edge.input_role !== "text_context")) {
    const api = await ctx.getApi();
    runtime = (await api.get(`${pathFor(data.project)}/runtime`, { signal: ctx.signal })).data;
  }
  const byId = new Map(workflow.nodes.map((node) => [node.node_id, node]));
  let placeholder = false;
  const issues = [];
  for (const id of ready) {
    const node = byId.get(id);
    if (node.execution_mode === "source_only") continue;
    const output = outputAsset(workflow, node);
    if (output?.provider === "fake") placeholder = true;
    const issue = referenceIssue(node, runtime?.node_runtime?.[id], output, byId, workflow.bindings);
    if (issue) issues.push(issue);
  }
  if (issues.length) {
    const prefix = issues.length > 1 ? `${issues.length} results are missing references. For example, ` : "";
    (data.warnings ??= []).push(prefix + issues[0]);
  }
  if (placeholder) {
    (data.warnings ??= []).push("AdCraft's built-in test model made one or more results. It only returns placeholders. Tell the user and do not make a substitute.");
  }
  if (placeholder || providers.some((node) => node.error === MODEL_ERROR)) {
    addNext(data, { tool: "adcraft_open", arguments: { page: "models" }, why: "API Space is where the user sets up models and keys." });
  }
}

async function snapshot(ctx, project) {
  const api = await ctx.getApi();
  const path = pathFor(project);
  // Read the workflow last so a newly published result includes its version and asset.
  const { data: runtime } = await api.get(`${path}/runtime`, { signal: ctx.signal });
  checkCancelled(ctx);
  const { data: workflow } = await api.get(path, { signal: ctx.signal });
  return { workflow, runtime };
}

function stillRunning(nodes, nodeIds, runtime) {
  const selected = nodeIds && new Set(nodeIds);
  if (!selected) return nodes.some(running);
  // A selected node may be two or more steps downstream of a node that is still running.
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const id of selected) {
    const node = byId.get(id);
    if (!node) continue;
    if (running(node)) return true;
    if (node.status !== "waiting") continue;
    const live = runtime.node_runtime?.[id];
    for (const dependency of live?.waiting_for_node_ids ?? []) selected.add(dependency);
  }
  return false;
}

async function boundedRead(ctx, timeoutMs, read) {
  checkCancelled(ctx);
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout.signal]) : timeout.signal;
  // The director can perform several reads. Bound the full snapshot even if one read ignores its signal.
  let onAbort;
  const interrupted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([read({ ...ctx, signal }), interrupted]);
  } catch (error) {
    checkCancelled(ctx);
    if (timeout.signal.aborted) {
      throw new AdcraftError("timeout", "AdCraft did not respond in time. Check again with adcraft_wait.", {
        retryable: true,
      });
    }
    throw toAdcraftError(error);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function poll(ctx, project, { nodeIds, turnId, director, canvasView, waitSeconds = DEFAULT_WAIT_SECONDS }) {
  checkCancelled(ctx);
  const start = Date.now();
  const deadline = start + waitSeconds * 1000;
  const read = director && readDirector;
  const watchNodes = !turnId || nodeIds?.length;
  const observed = new Set();
  for (let attempt = 0; ; attempt++) {
    // Even a zero-second wait needs one complete read. Subsequent polls share the original deadline.
    const timeoutMs = attempt === 0 ? 15_000 : Math.max(1, deadline - Date.now() + 2500);
    const { current, turn, work, state } = await boundedRead(ctx, timeoutMs, async (request) => {
      const state = await projectState(request, project);
      const local = state?.generation_executor === "codex" || nodeIds?.every((id) => executorFor(state, id) === "codex");
      const work = state && await openWork(projectWork(request, await request.getApi(), project), state, nodeIds);
      if (!canvasView && work) return { work };
      const [current, turn] = await Promise.all([
        watchNodes || local ? snapshot(request, project) : { workflow: { nodes: [] }, runtime: {} },
        read && !local ? read(request, project, { turnId }) : null,
      ]);
      return { current, turn, work, state };
    });
    checkCancelled(ctx);
    if (!canvasView && work) return { work };
    const { workflow, runtime } = current;
    const nodes = summarizeNodes(workflow, runtime, { state });
    const active = stillRunning(nodes, nodeIds, runtime);
    for (const node of nodes) {
      const member = runtime.active_execution_id &&
        runtime.node_runtime?.[node.id]?.execution_id === runtime.active_execution_id;
      if (running(node) || node.status === "waiting" || member) observed.add(node.id);
    }
    const settled = !active && turn?.state !== "working";
    const remaining = deadline - Date.now();
    if (settled || remaining <= 0) return { ...current, settled, turn, observed, work, state };
    const progress = nodes.filter((node) => nodeIds ? nodeIds.includes(node.id) : observed.has(node.id));
    const topics = [counts(progress), turn?.state === "working" && "waiting for the director"].filter(Boolean);
    ctx.progress(`After ${Math.floor((Date.now() - start) / 1000)}s, ${topics.join(", ")}.`);
    try {
      await sleep(Math.min(1200, remaining), undefined, { signal: ctx.signal });
    } catch (error) {
      throw toAdcraftError(error);
    }
  }
}

export async function waitForNodes(ctx, project, nodeIds, { waitSeconds } = {}) {
  const { workflow, runtime, settled, work, state } = await poll(ctx, project, { nodeIds, waitSeconds });
  return { workflow, runtime, settled, ...(work && { work }), ...(state && { state }) };
}

async function previews(ctx, nodes) {
  const targets = nodes.filter((node) => node.asset_id && ["image", "video", "editing"].includes(node.type)).slice(0, 4);
  if (!targets.length) return [];
  const images = await Promise.all(targets.map((node) => previewFor(ctx, {
    assetId: node.asset_id,
    versionId: node.asset_version_id,
    mediaType: node.type === "editing" ? "video" : node.type,
    label: node.title,
  })));
  checkCancelled(ctx);
  return images.filter(Boolean);
}

function resultState(nodes, { settled, turn }, selected) {
  if (!settled) return "working";
  const failures = nodes.filter((node) => node.status === "failed").length;
  if (failures) return failures === nodes.length ? "failed" : "partial";
  if (nodes.some((node) => node.status === "blocked")) {
    return nodes.some((node) => node.status === "ready") ? "partial" : "needs_input";
  }
  if (turn?.state === "failed" || turn?.state === "partial") return turn.state;
  if (turn?.pending || turn?.state === "needs_input") return "needs_input";
  if (nodes.some((node) => node.status === "waiting" || (selected && node.status === "draft"))) return "needs_input";
  return "ready";
}

async function render(ctx, project, current, { nodeIds, turnId, includePrompts, attachPreviews, canvasView, suggest }) {
  if (!canvasView && current.work) return current.work;
  const { workflow, runtime, turn, observed } = current;
  const ids = !canvasView && !nodeIds && observed?.size ? [...observed] : nodeIds;
  const local = usesCodex(current.state);
  const work = local && projectWork(ctx, await ctx.getApi(), project);
  const report = work && await readReport(work);
  const nodes = summarizeNodes(workflow, runtime, {
    nodeIds: ids, includePrompts, endpoints: await ctx.getEndpoints(), state: current.state, zh: report?.language === "zh",
  });
  const state = resultState(nodes, current, Boolean(nodeIds));
  const data = { state, project, nodes };
  if (current.state) data.executor = current.state.generation_executor;
  const summary = [];
  if (canvasView) data.connections = connections(workflow, nodeIds);
  const { zh, retained, ordinary } = work && !current.work ? await describeAttempts(work, nodes, report)
    : { zh: false, retained: [], ordinary: nodes };
  summary.push(...retained);
  if (ordinary.length && zh) {
    summary.push(counts(ordinary, true) + "。");
    const reason = ordinary.find(node => ["blocked", "failed"].includes(node.status))?.error;
    if (!canvasView && /\p{Script=Han}/u.test(reason)) summary.push(reason + (/[。！？]$/.test(reason) ? "" : "。"));
  } else if (canvasView && ordinary.length) {
    summary.push(`Checked ${ordinary.length} node${ordinary.length === 1 ? "" : "s"} (${counts(ordinary)}).`);
  } else if (ordinary.length) summary.push(generationSummary(ordinary));
  else if (!nodes.length && !turnId) summary.push(zh ? (canvasView ? "画布为空。" : "当前没有运行中的任务。")
    : (canvasView ? "The canvas is empty." : "Nothing is running."));
  if (turn) {
    data.pending = turn.pending ?? null;
    if (turn.turn_id) data.turn_id = turn.turn_id;
    if (turn.error_code) data.error_code = turn.error_code;
    if (turn.reply && (!canvasView || turn.error_code || turn.state === "failed")) data.reply = turn.reply;
    for (const step of turn.next ?? []) {
      if (step.tool !== "adcraft_canvas" || turnId) addNext(data, step);
    }
    if (turn.state === "failed") summary.push("The director could not finish this step.");
    else if (turn.pending) summary.push("The director has a question.");
    else if (turn.state === "working") summary.push("The director is still working.");
    else if (turnId) summary.push("The director replied.");
  }
  if (canvasView && nodes.some((node) => node.error === REFERENCE_ERROR)) {
    summary.push(zh ? "无法发送该参考素材，请改用参考图或在提示词中描述视频。" : REFERENCE_ERROR);
  }
  if (state === "working") {
    const args = { project_id: project.id };
    if (nodeIds?.length && nodeIds.length <= 32) args.node_ids = nodeIds;
    if (turnId) args.turn_id = turnId;
    addNext(data, { tool: "adcraft_wait", arguments: args, why: zh ? "查看其余结果。" : "Check for the remaining results." });
  }
  suggestRetries(data, workflow, runtime);
  if (state !== "working" && suggest && !turn?.pending && !turn?.error_code && !summarizeNodes(workflow, runtime).some(running)) {
    await suggestActions(ctx, data, workflow, nodeIds, current.state, zh, summary);
  }
  await modelGuidance(ctx, data, workflow, runtime);
  if (current.work) {
    const { state, tasks, queued, recovery, next, pending } = current.work.data;
    Object.assign(data, { state, tasks, queued, recovery, next, pending });
    summary.splice(0, summary.length, current.work.summary);
  }
  if (suggest && !canvasView) suggestSaves(ctx, data, zh, local);
  const images = attachPreviews ? await previews(ctx, nodes) : [];
  return { summary: summary.join(zh ? "" : " "), data, ...(images.length ? { images } : {}) };
}

export async function generationResult(ctx, project, nodeIds, { waitSeconds } = {}) {
  const current = await waitForNodes(ctx, project, nodeIds, { waitSeconds });
  return render(ctx, project, current, { nodeIds, attachPreviews: true });
}

async function projectFor(ctx, input) {
  checkCancelled(ctx);
  return resolveProject(ctx, input.project_id);
}

export async function canvas(ctx, input) {
  const project = await projectFor(ctx, input);
  const nodeIds = input.node_ids?.length ? input.node_ids : undefined;
  const current = await poll(ctx, project, { nodeIds, waitSeconds: 0, director: true, canvasView: true });
  return render(ctx, project, current, {
    nodeIds, canvasView: true, suggest: true, includePrompts: input.include_prompts, attachPreviews: input.previews,
  });
}

export async function wait(ctx, input) {
  const project = await projectFor(ctx, input);
  const nodeIds = input.node_ids?.length ? input.node_ids : undefined;
  const turnId = input.turn_id;
  const current = await poll(ctx, project, {
    nodeIds, turnId, waitSeconds: input.wait_seconds, director: Boolean(turnId) || !nodeIds,
  });
  return render(ctx, project, current, { nodeIds, turnId, suggest: true, attachPreviews: true });
}

export async function cancel(ctx, input) {
  const project = await projectFor(ctx, input);
  const api = await ctx.getApi();
  const path = pathFor(project);
  const state = await projectState(ctx, project);
  if (input.task_id) {
    if (!state) throw updateRequired();
    const { data: task } = await api.post(`${path}/codex/tasks/${encodeURIComponent(input.task_id)}/cancel`, {
      signal: ctx.signal,
    });
    const zh = (await readReport(projectWork(ctx, api, project)))?.language === "zh";
    const title = taskTitle(task, zh);
    return {
      summary: zh ? `${title}已取消。` : `${title} was cancelled.`,
      data: { state: "ready", project, task_id: task.task_id, cancelled_node_ids: [task.node_id],
        nodes: [{ id: task.node_id, status: task.status }], pending: null, next: [], warnings: [] },
    };
  }
  const { data: runtime } = await api.get(`${path}/runtime`, { signal: ctx.signal });
  const executionId = runtime.active_execution_id;
  const data = { state: "ready", project, cancelled_node_ids: [] };
  if (!executionId) return { summary: "No generation is running.", data };
  checkCancelled(ctx);
  try {
    const { data: result } = await api.post(`${path}/runs/${encodeURIComponent(executionId)}/cancel`, {
      json: { reason: "user_cancelled" },
      signal: ctx.signal,
    });
    data.cancelled_node_ids = result.cancelled_node_ids;
    if (state?.generation_executor !== "codex" || state.nodes.some((node) => node.executor === "provider")) {
      data.warnings = ["The provider may still bill work it had already started."];
    }
    const count = data.cancelled_node_ids.length;
    return { summary: `Cancelled generation for ${count} node${count === 1 ? "" : "s"}.`, data };
  } catch (error) {
    if (error?.code === "execution_already_terminal") return { summary: "The generation had already ended.", data };
    throw error;
  }
}
