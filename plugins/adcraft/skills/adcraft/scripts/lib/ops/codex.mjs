import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { AdcraftError } from "../errors.mjs";
import { assertAllowedOrigin, newIdempotencyKey } from "../http.mjs";
import { sanitizeTitle, taskTitle, taskTitles, workerName } from "../title.mjs";
import { failure } from "../context.mjs";
import { oneEdit } from "../workflow.mjs";
import { checkedSession, register, sameModel, sessionIdFor, workerChoice } from "../codex-session.mjs";
import {
  checkAgent, credit, currentClaim, localEditor, locked, prepare, projectWork, readReport, recover, saveClaim, taskPath,
} from "../codex-folder.mjs";
import { restartQuestion } from "./canvas.mjs";
import { capability, guidance, isOpen, stopped } from "./codex-work.mjs";
import { returnResult } from "../codex-submit.mjs";
import { changeNodeExecutor, changeProjectExecutor, projectState, updateRequired, workflowPath } from "./executor.mjs";
import { projectForStatus, remember, resolveProject, showCanvas } from "./projects.mjs";

async function open(ctx, projectId, { select = true } = {}) {
  const api = await ctx.getApi();
  assertAllowedOrigin(api.origin);
  const project = select ? await resolveProject(ctx, projectId) : await projectForStatus(ctx, projectId);
  if (!project) throw new AdcraftError("no_project", "Choose a project_id with adcraft_projects, or create a new project.");
  return projectWork(ctx, api, project);
}

async function get(work, suffix, query) {
  try {
    return (await work.api.get(work.path + suffix, { query, signal: work.signal })).data;
  } catch (error) {
    if (["http_404", "http_405"].includes(error.code)) throw updateRequired();
    throw error;
  }
}

function compact({ task_id, node_id, attempt_no, kind, title, shot_number, status, stage, stage_note, error, claim, input_version, result }) {
  return {
    task_id, node_id, attempt_no, kind, title, shot_number, status, stage, stage_note, error, claim, input_version,
    version_id: result?.version_id ?? result?.text_version_id, version_no: result?.version_no,
  };
}

// /codex has one latest task per node. A queued retry supersedes it even before a new task exists.
function currentTasks(state, selected) {
  if (!state) throw updateRequired();
  const current = [], queued = [], idle = new Set();
  for (const { node_id, executor, task, queued: waiting, rewritten } of state.nodes) {
    if (waiting) {
      if (selected(waiting)) queued.push(waiting);
    } else if (task) {
      if (selected(task)) current.push(task);
    } else if (executor === "codex" && !rewritten) idle.add(node_id);
  }
  return { current, queued, idle };
}

/** The newest run of each node whose newest run stopped. */
async function stoppedRuns({ api, project, signal }) {
  const { data } = await api.get(workflowPath(project), { signal });
  return new Map(data.nodes.filter(node => stopped(node.latest_attempt?.status)).map(node => [node.node_id, node.latest_attempt]));
}

// A run can stop before it has a task. Only the canvas knows that.
function withoutTask(nodes, idle, runs) {
  return nodes.filter(({ node_id }) => idle.has(node_id) && runs.has(node_id)).map(({ node_id, title, shot_number }) => {
    const { status, error } = runs.get(node_id);
    return { node_id, title, shot_number, status, error };
  });
}

function next(project, tool, why, args = {}) {
  return [{ tool, arguments: { project_id: project.id, ...args }, why }];
}

const guide = fileURLToPath(new URL("../../../references/codex.md", import.meta.url)).replaceAll("\\", "/");

// Pictures the user gave that may show the product. Without them a worker invents one.
const mayShowProduct = ({ media_type, origin, creative_role: role }) => media_type === "image" &&
  ["user_upload", "library"].includes(origin) && (!role || ["product", "general_image"].includes(role));

// Some conversations plan without reading the guide. Say what they would otherwise get wrong.
function planFilm(project, { language, target_seconds: length, materials }) {
  const given = materials.some(mayShowProduct);
  return next(project, "adcraft_plan", language === "zh"
    ? "先读 guide 文件。做整支影片时一次排好每一镜" + (length ? `，各镜合计 ${length} 秒` : "") + "，每镜都有关键帧和视频，再加声音和成片。" +
      "排片不会开始生成，每个 prompt 都写真正的画面。" + (given ? "产品图用 inputs 接上用户的图片。" : "") +
      "交给子代理写的脚本填 prompt，text 只放成稿，在 writer 里写明是谁写的。"
    : "Read the guide file first. For a film, plan every shot at once" + (length ? `, adding up to ${length} seconds` : "") +
      ", each with a keyframe and a clip, plus sound and the film. Planning generates nothing, so describe the real picture in every prompt. " +
      (given ? "Connect the product picture to the user's pictures with inputs. " : "") +
      "Give a script for a worker a prompt. Use text only for finished writing and name its author in writer.");
}

const checkFilm = (project, zh) => next(project, "adcraft_film",
  zh ? "检查镜头是否齐全、声音是否完整、时长是否符合计划。" : "Check shot coverage, sound and length.");

// What the conversation can do by itself once it can claim no task. Nothing if every remaining node has stopped.
function nextProjectStep(project, brief, tasks, abilities, runs) {
  const zh = brief.language === "zh";
  if (!brief.plan.exists) return planFilm(project, brief);
  const unfinished = brief.nodes.filter(node => !node.has_result && node.node_type !== "editing");
  // Only too long a text leaves a task open here.
  const open = new Set(tasks.filter(isOpen).map(task => task.node_id));
  // Nothing that depends on a stopped node can start. The loop visits ids it adds itself.
  const held = new Set(unfinished.filter(({ node_id, status }) => status === "failed" || open.has(node_id) ||
    runs.get(node_id)?.status === "cancelled").map(node => node.node_id));
  for (const id of held) {
    for (const node of unfinished) if (node.input_node_ids.includes(id)) held.add(node.node_id);
  }
  const drafts = unfinished.filter(node => node.executor === "codex" && node.status === "draft" && !held.has(node.node_id));
  if (drafts.length) return next(project, "adcraft_run", zh ? "运行选定的草稿节点。" : "Start the intended draft nodes.",
    { node_ids: drafts.slice(0, 32).map(node => node.node_id) });
  const retry = tasks.filter(({ node_id, kind, status, error }) => held.has(node_id) && !open.has(node_id) && ["failed", "blocked"].includes(status) &&
    (error?.code === "codex_ability_missing" ? abilities && capability(abilities, kind, false).state === "available" : error?.retryable));
  if (retry.length) return next(project, "adcraft_run", zh ? "处理失败原因后重试，再运行依赖它的节点。"
    : "Deal with the reason and retry. Then run the nodes that depend on it.",
    { node_ids: retry.slice(0, 32).map(task => task.node_id), retry_failed: true });
  return held.size ? [] : checkFilm(project, zh);
}

export async function takeover(ctx, input) {
  const work = await open(ctx, input.project_id, { select: false });
  const { project } = work;
  let brief = await get(work, "/brief");
  const find = () => brief.nodes.find(n => n.node_id === input.node_id);
  let node = input.node_id && find();
  if (input.node_id && !node) throw new AdcraftError("node_not_found", "Choose a node_id from adcraft_canvas.");
  const usesProvider = () => (node ? node.executor : brief.generation_executor) === "provider";
  const switching = usesProvider();
  if (switching && !input.use_codex) {
    const question = node
      ? (brief.language === "zh" ? "要让本次 Codex 会话接手这个节点吗？" : "Should this Codex conversation take over this node?")
      : (brief.language === "zh" ? "要把这个项目从模型服务切换到当前 Codex 会话吗？"
        : "Should this Codex conversation take over the project from the configured provider?");
    return {
      summary: question,
      data: {
        project, state: "needs_input", executor: "provider", pending: { question },
        nodes: (node ? [node] : brief.nodes).map(({ title }) => ({ title: sanitizeTitle(title) })),
        next: next(project, "adcraft_takeover", brief.language === "zh" ? "仅在用户在本次对话中要求使用 Codex 后接手。"
          : "Only after the user requests Codex in this conversation.", { ...input, project_id: project.id, use_codex: true }),
        warnings: [],
      },
    };
  }
  const earlier = await readReport(work);
  const { selection, change } = workerChoice(earlier?.agent_model, input.agent_model);
  if (change && !input.confirm_model_change) {
    const from = sanitizeTitle(change), to = sanitizeTitle(selection.used || selection.requested);
    const question = brief.language === "zh" ? `可以把子代理模型从 ${from} 改为 ${to} 吗？`
      : `May I change the worker model from ${from} to ${to}?`;
    return {
      summary: question,
      data: {
        state: "needs_confirmation", project, nodes: [], pending: { question }, warnings: [],
        next: next(project, "adcraft_takeover", brief.language === "zh" ? "用户明确同意后再加上 confirm_model_change。"
          : "Add confirm_model_change only after explicit approval.", input),
      },
    };
  }
  const keepApproval = earlier?.confirm_model_change && sameModel(earlier.agent_model.used, selection.used);
  const session = await register(work, { ...input, agent_model: selection, workflow_id: project.workflow_id, language: brief.language,
    confirm_model_change: input.confirm_model_change || keepApproval });
  if (switching) {
    await (node ? changeNodeExecutor(ctx, project, node.node_id, "codex") : changeProjectExecutor(ctx, project, "codex"));
    brief = await get(work, "/brief");
    node &&= find();
    if (usesProvider()) throw new AdcraftError("executor_changed", "Check the current executor.");
  }
  await remember(ctx, work.api, project);
  const { abilities, agent_model } = session;
  const { facts, open_question, plan } = brief;
  const scope = new Set(node ? [node.node_id] : []);
  if (node) {
    const byId = new Map(brief.nodes.map(n => [n.node_id, n]));
    for (const id of scope) {
      for (const source of byId.get(id)?.input_node_ids ?? []) scope.add(source);
    }
  }
  const nodes = node ? brief.nodes.filter(n => scope.has(n.node_id)) : brief.nodes;
  const materials = node ? brief.materials.filter(m => scope.has(m.node_id)) : brief.materials;
  const state = await projectState(ctx, project);
  const { current, queued, idle } = currentTasks(state, item => !node || item.node_id === node.node_id);
  const runs = await stoppedRuns(work);
  const newest = [...current, ...withoutTask(node ? [node] : brief.nodes, idle, runs)];
  const provider_node_ids = brief.generation_executor === "codex" ? [...new Set([...(state.provider_node_ids ?? []),
    ...state.nodes.filter(n => n.executor === "provider").map(n => n.node_id)])].filter(id => !node || scope.has(id)) : [];
  const recovery = await recover(work, current);
  const tasks = current.filter(isOpen).map(compact);
  const capabilities = {};
  for (const kind of ["text", "image", "video", "audio"]) {
    capabilities[kind] = { ...capability(abilities, kind, false), with_references: capability(abilities, kind, true) };
  }
  if (localEditor(abilities.video.tool)) capabilities.video.preview_only = true;
  const warnings = Object.entries(abilities).filter(([, a]) => a.state !== "available")
    .map(([kind, a]) => kind + " — " + (a.reason || a.state));
  if (agent_model.reason) warnings.push(agent_model.reason);
  if (provider_node_ids.length) {
    const titles = nodes.filter(n => provider_node_ids.includes(n.node_id)).map(n => sanitizeTitle(n.title)).join(", ");
    warnings.push(brief.language === "zh"
      ? `“${titles}”仍使用模型服务，单独运行前须确认费用。用户同意后，可逐个调用 adcraft_executor，设置为 inherit 以改用 Codex。`
      : `“${titles}” still use the provider. Confirm costs before each separate run. With consent, use adcraft_executor with inherit on each to switch to Codex.`);
  }
  if (input.open !== false) warnings.push(...await showCanvas(ctx, project));
  ctx.session.accepted++;
  const zh = brief.language === "zh";
  let { summary, ...action } = await guidance(work, newest, queued, recovery, session, brief);
  if (!action.next.length && !node) {
    action.next = nextProjectStep(project, brief, newest, abilities, runs);
    if (!action.next.length) action.next = checkFilm(project, zh);
  } else if (!action.next.length && newest.some(({ status }) => status === "cancelled")) {
    // The summary of a redo already names the version that is still visible.
    summary = node.has_result ? summary + (zh ? "要重新开始吗？" : " Should I start it again?") : restartQuestion([node], zh);
    Object.assign(action, { state: "needs_input", pending: { question: summary } });
    action.next = next(project, "adcraft_run", zh ? "仅在用户同意后重新开始。" : "Only after the user agrees to start it again.",
      { node_ids: [node.node_id], ...(node.has_result && { retry_failed: true }) });
  } else if (!action.next.length && node.status === "draft" && !node.has_result && node.node_type !== "editing") {
    action.next = next(project, "adcraft_run", zh ? "只运行这个 Codex 节点。" : "Start just this Codex node.", { node_ids: [node.node_id] });
  }
  const unknown = ["text", "image", "video", "audio"].filter(kind => abilities[kind].state === "unknown");
  if (unknown.length) action.next.unshift(...next(project, "adcraft_takeover", zh
    ? `先在工具列表中查明 ${unknown.join("、")}，再重新报告。` : `Look up ${unknown.join(", ")} in the tool list, then report again.`));
  const title = sanitizeTitle(project.name);
  return {
    summary: zh ? `已接手《${title}》。${summary}` : `Connected to “${title}”. ${summary}`,
    data: {
      ...action, guide, project, executor: brief.generation_executor, node_id: input.node_id,
      session_id: sessionIdFor(work), abilities, agent_model, capabilities,
      language: brief.language, workflow_revision: brief.workflow_revision, media_execution_mode: brief.media_execution_mode,
      target_seconds: brief.target_seconds, aspect_ratio: brief.aspect_ratio, facts,
      direction: facts.find(f => f.key === "world_setting")?.value, open_question,
      materials, nodes, plan, tasks, queued, recovery, warnings, provider_node_ids,
    },
  };
}

function writerOf({ abilities, agent_model: { used } }, agent, zh) {
  if (!agent || agent.role === "main") return { role: "main", label: workerName("main", zh), model: abilities.text.model };
  const writer = credit(agent, zh, { model: used });
  checkAgent({ agent: { role: agent.role, model: used } }, writer);
  return writer;
}

// Asked for one picture first, conversations wrote "planning only, do not generate" into the prompts of the other shots.
// That is a clause of its own. Within a sentence the same words can describe the picture.
const mark = "[\\n，。；、：！？（）【】,.;:!?()/\\[\\]—–-]";
const now = "(?:本镜|本轮|本次|当前|目前|暂时?|先)*";
const postponing = (en, zh) => new RegExp(`(?<=^|${mark}\\s*)(?:` + [
  now + "[仅只](?:做|写入?|登记|保留)?[^，。；、,.;]{0,8}(?:规划|草案|登记|排片)",
  now + `不(?:要)?生成(?:这[张个段条]|该|本)?(?:(?:${zh})[、和或及]?)*`,
  "(?:(?:this is|for|a|storyboard|shot|keyframe|clip) )*(?:plan|planned|planning|draft|placeholder) only",
  `(?:do not|don't|not) generated?(?: (?:this|the) (?:${en}))?(?: yet| now)?`,
].join("|") + `)(?=\\s*(?:${mark}|$))`, "iu");
const pictures = ["image|picture|photo|frame|keyframe|shot|clip|video", "关键帧|图片|图像|画面|视频"];
const postponedPicture = postponing(...pictures);
// "No music" postpones a track. In the prompt of a clip it describes the clip.
const postponedSound = postponing(pictures[0] + "|sound|audio|music|track|voice", pictures[1] + "|声音|音频|音乐|配音");

// A whole script that only says it is missing. Within a longer line the same words can be good copy.
const label = "(?:(?:the )?(?:script|text|copy|脚本|文案)(?: is|[:：])?\\s*)?";
const absent = "pending|tbd|todo|placeholder|not (?:written|finished|ready)(?: yet)?|to be (?:written|added|provided)" +
  "|[尚还]?(?:未|没有?)(?:完成|写[完好]?|撰写|生成)|待(?:写|定|补充?|完成|撰写|生成)|占位";
const expected = "(?:waiting for|to be written by|等待|待|将?由)[^\\n，。；、！？,;!?]{0,30}?" +
  "(?:script|text|copy|worker|writer|planner|subagent|脚本|文案|子代理)[^\\n，。；、！？,.;!?]{0,20}";
const unwritten = new RegExp(`^[\\s（(\\[【]*${label}(?:${absent}|${expected})[\\s。.）)\\]】]*$`, "iu");

// Each refusal answers a plan that a real conversation wrote.
function checkedItem({ prompt, text, ...item }) {
  const { item_key, purpose, title, shot } = item;
  const refuse = message => { throw new AdcraftError("invalid_arguments", `${item_key} ${message}`); };
  // Some hosts fill every field, the unused ones with an empty string.
  if (prompt?.trim()) item.prompt = prompt;
  if (text?.trim()) item.text = text;
  if (item.prompt && item.text) refuse("has a prompt and a text. Give only the prompt for a worker to write it, or only the finished text.");
  if (purpose === "script" && unwritten.test(item.text?.trim())) refuse("is not written yet. Give the prompt for a worker to write it.");
  if (["script", "note"].includes(purpose)) {
    if (shot) refuse(`is a ${purpose} with a shot number. Plan each shot as a keyframe and a clip. They stay drafts until adcraft_run starts them.`);
  } else if (purpose !== "film") {
    const postponed = ["music", "voice"].includes(purpose) ? postponedSound : postponedPicture;
    const [phrase] = title.match(postponed) ?? prompt?.match(postponed) ?? [];
    if (phrase) refuse(`says “${phrase}”. Planning generates nothing, and a worker will later see only this title, prompt and its inputs. ` +
      "Describe the finished picture, motion or sound in full.");
  }
  return item;
}

const productPicture = item => ["product_main", "product_view"].includes(item.purpose);

export const plan = oneEdit(async (ctx, { project_id, writer, ...body }) => {
  body.items = body.items.map(checkedItem);
  // Conversations also put a note or the worker's instruction here. Naming an author is a deliberate statement.
  const unsigned = !writer && body.items.find(item => item.purpose === "script" && item.text);
  if (unsigned) {
    throw new AdcraftError("invalid_arguments", `${unsigned.item_key} has a text but no writer. A text is saved as the finished script and ` +
      "no worker will write it. Name in writer who wrote it. If it is not written yet, give only the prompt for a worker.");
  }
  const work = await open(ctx, project_id);
  const { project, api, path, signal } = work;
  const state = await projectState(ctx, project);
  if (!state) throw updateRequired();
  if (state.generation_executor !== "codex") {
    throw new AdcraftError("codex_required", "Ask the user before switching this project with adcraft_takeover.");
  }
  const hasText = body.items.some(item => item.text);
  const report = hasText ? await checkedSession(work) : await readReport(work);
  const zh = report?.language === "zh";
  if (hasText) body.agent = writerOf(report, writer, zh);
  const json = { request_key: newIdempotencyKey("plan"), ...body };
  const { data } = await api.post(path + "/plan", { json, signal });
  const nodes = data.items.map(item => ({ ...item, id: item.node_id }));
  const { shot_count, planned_seconds } = data;
  const items = body.items.map((item, index) => ({ ...item, ...data.items[index], shot_number: item.shot?.number }));
  const saved = items.filter(item => ["created", "updated"].includes(item.action));
  const kept = items.filter(item => item.action === "kept_finished");
  let summary = !saved.length ? (zh ? "画布没有变化，" : "The canvas did not change. ")
    : shot_count ? (zh ? "已保存分镜，" : "Storyboard saved. ") : zh ? "已保存到画布，" : "Saved to the canvas. ";
  summary += !shot_count ? (zh ? "还没有排镜头。" : "No shots are planned yet. ")
    : zh ? `共 ${shot_count} 镜，${planned_seconds} 秒。` : `${shot_count} shot${shot_count === 1 ? "" : "s"}, ${planned_seconds}s. `;
  if (kept.length) summary += zh ? `${taskTitles(kept, zh)}已有结果，新内容没有写入。用户同意后用 replace_finished 替换。`
    : `${taskTitles(kept, zh)} already had a result, so the new content was not saved. Use replace_finished once the user agrees. `;
  const steps = next(project, "adcraft_canvas", zh ? "先核对各节点的执行方式，再用 adcraft_run 运行选定的草稿。"
    : "Choose the draft nodes to start with adcraft_run. Check executor overrides first.");
  const fixes = [];
  const brief = shot_count || saved.some(productPicture) ? await get(work, "/brief") : { nodes: [], materials: [] };
  const target = data.target_seconds ?? brief.target_seconds;
  const rest = shot_count && target && Math.round((target - planned_seconds) * 100) / 100;
  if (rest) {
    summary += zh ? `成片目标 ${target} 秒，${rest > 0 ? "还差" : "多出"} ${Math.abs(rest)} 秒。`
      : `The film should last ${target}s, so ${rest > 0 ? rest + "s are missing" : "this is " + -rest + "s too long"}. `;
    fixes.push(zh ? "补齐其余镜头，或调整各镜秒数。" : "Add the other shots or change the shot lengths.");
  }
  // Connections drawn on the canvas stay without being repeated in the plan.
  const connected = new Set(brief.nodes.filter(node => node.input_node_ids.length || node.input_asset_ids.length)
    .map(node => node.node_id));
  const bare = saved.filter(item => !item.inputs?.length && !connected.has(item.node_id));
  const given = brief.materials.filter(mayShowProduct);
  const invented = given.length ? bare.filter(productPicture) : [];
  if (invented.length) {
    const names = taskTitles(given.slice(0, 3), zh);
    summary += zh ? `${taskTitles(invented, zh)}没有接上用户的图片${names}，画出来不会是用户的产品。`
      : `${taskTitles(invented, zh)} is not connected to the user's ${names} and would show an invented product. `;
    fixes.push(zh ? "用 inputs 给产品图接上用户的图片。" : "Connect the product picture to the user's pictures with inputs.");
  }
  const loose = bare.filter(item => ["keyframe", "clip"].includes(item.purpose));
  if (loose.length) {
    summary += zh ? `${taskTitles(loose, zh)}没有参考图，产品外观可能前后不一致。`
      : `No reference for ${taskTitles(loose, zh)}, so the product may look different there. `;
    fixes.push(zh ? "用 inputs 给关键帧连上产品图或上传的素材，给视频连上关键帧。"
      : "Connect keyframes to the product picture or upload and clips to their keyframe with inputs.");
  }
  if (fixes.length) steps.unshift(...next(project, "adcraft_plan", fixes.join(zh ? "" : " ")));
  const scripts = saved.filter(item => item.purpose === "script" && item.text);
  if (scripts.length) {
    // An update can concern the title alone. The text then keeps its author.
    const author = scripts.every(item => item.action === "created") && body.agent.label;
    summary += zh ? `${taskTitles(scripts, zh)}按成稿保存${author ? `（${author}执笔）` : ""}，不会再分派。`
      : `${taskTitles(scripts, zh)} was saved as finished text${author ? " by " + author : ""} and will not be delegated. `;
  }
  return {
    summary: summary + (zh ? "尚未开始生成。" : "No generation started."),
    data: { state: "ready", project, nodes, plan: data, pending: null, warnings: [], next: steps },
  };
}, ctx => ctx.codexIdentity?.sessionId);

export async function tasks(ctx, { project_id, shot_number, node_id, status = "all" }) {
  const work = await open(ctx, project_id);
  const { project } = work;
  const selected = item => (!shot_number || item.shot_number === shot_number) && (!node_id || node_id === item.node_id);
  const history = status === "open" ? [] : (await get(work, "/tasks", { node_id, status, limit: 100 })).tasks.filter(selected);
  const read = async request => currentTasks(await projectState(request, project), selected);
  let { current, queued, idle } = await read(ctx);
  // A server still admitting the run may briefly show a queue with no dependencies.
  const scheduling = q => !q.waiting_for_node_ids?.length;
  if (queued.some(scheduling)) {
    const timeout = AbortSignal.timeout(3000);
    const signal = AbortSignal.any([work.signal, timeout]);
    try {
      do {
        await delay(150, undefined, { signal });
        ({ current, queued, idle } = await read({ ...ctx, signal }));
      } while (queued.some(scheduling));
    } catch (error) {
      if (!timeout.aborted || work.signal.aborted) throw error;
    }
  }
  const runs = await stoppedRuns(work);
  // The brief knows the shot of a run without a task.
  let brief = [...idle].some(id => runs.has(id)) ? await get(work, "/brief") : undefined;
  const early = withoutTask(brief?.nodes.filter(selected) ?? [], idle, runs);
  // Ended work can stay out of the list, but the next step has to respect it.
  const shown = status === "open" ? current.filter(isOpen) : current;
  // History is capped. Keep older nodes' current assignments visible and actionable too.
  const listed = new Map([...history, ...shown].map(task => [task.task_id, task]));
  const tasks = [...listed.values()].map(compact);
  const report = await readReport(work);
  const recovery = report ? await recover(work, current) : [];
  const nodes = [...shown, ...(status === "open" ? [] : early), ...queued.map(t => ({ ...t, status: "queued" }))].map(t => ({
    id: t.node_id, title: t.title, shot_number: t.shot_number, status: t.status === "claimed" ? "working" : t.status,
  }));
  const { summary, ...action } = await guidance(work, [...current, ...early], queued, recovery, report, brief);
  if (!action.next.length && action.state === "ready" && !shot_number && !node_id) {
    brief ??= await get(work, "/brief");
    action.next = nextProjectStep(project, brief, [...current, ...early], report?.abilities, runs);
  }
  return { summary, data: { ...action, project, tasks, queued, recovery, nodes, warnings: [] } };
}

export async function claim(ctx, { project_id, task_ids, take_over, own_file = false, role, label, model }) {
  const work = await open(ctx, project_id);
  const claims = [];
  const problems = [];
  for (const id of new Set(task_ids)) {
    work.signal.throwIfAborted();
    try {
      const claim = await locked(work, id, () => prepare(work, id, { role, label, model }, take_over, own_file));
      claims.push(claim);
    } catch (error) {
      if (task_ids.length === 1 || work.signal.aborted) throw error;
      problems.push({ task_id: id, ...failure(error).error });
    }
  }
  const zh = (await readReport(work))?.language === "zh";
  const count = claims.length;
  const delegate = role !== "main" && !own_file;
  const summary = zh ? `已准备 ${count} 项任务。请先检查已有文件${delegate ? "，再把任务自带的提示词原样交给子代理" : ""}。`
    : `${count} assignment${count === 1 ? "" : "s"} prepared. Check existing files first.${delegate ? " Give each worker its prompt unchanged." : ""}`;
  return {
    summary: count ? summary : zh ? "没有领取到任务。" : "No assignment was prepared.",
    data: {
      state: !problems.length ? "ready" : claims.length ? "partial" : "failed", project: work.project, claims, problems,
      nodes: claims.map(c => ({ id: c.node_id, shot_number: c.shot_number, status: "working" })),
      pending: null, warnings: problems.map(p => p.message),
      next: next(work.project, "adcraft_tasks", zh ? "提交前先检查已完成的文件。其他能独立进行的任务可以继续。"
        : "Review completed files before submitting. Continue independent work."),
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
    const json = stop ? { session_id: sessionIdFor(work), claim_id, outcome: stage, problem, message, retryable }
      : action === "release" ? { claim_id, note: remark } : { claim_id, stage, note: remark };
    const { data } = await api.post(taskPath(work, task_id) + "/" + action, { json, signal });
    if (record && action !== "progress") await saveClaim(work, { ...record, released: true, pending: null });
    const zh = (await readReport(work))?.language === "zh";
    const actionName = zh ? {
      preparing: "正在准备", designing: "正在设计", generating: "正在生成", checking: "正在检查",
      submitting: "正在提交", release: "已交回", blocked: "受阻", failed: "失败",
    }[stage] : stage === "release" ? "released" : stage;
    const title = taskTitle(data, zh);
    return {
      summary: (zh ? `${title}${actionName}。` : `${title} is ${actionName}. `) + (stop ? message : remark ?? ""),
      data: { state: "ready", project, task: compact(data), nodes: [{ id: data.node_id, status: data.status }],
        warnings: [], pending: null, next: next(project, "adcraft_tasks", zh ? "继续处理其他任务。" : "Continue the other assignments.") },
    };
  });
}

export async function submit(ctx, input) {
  const work = await open(ctx, input.project_id);
  const result = await locked(work, input.task_id, () => returnResult(ctx, work, input));
  const { released_node_ids = [] } = result.data.receipt;
  if (released_node_ids.length) {
    try {
      const { current } = currentTasks(await projectState(ctx, work.project), t => released_node_ids.includes(t.node_id));
      const ready = current.filter(t => t.status === "waiting").map(compact);
      result.data.ready_tasks = ready;
      if (ready.length) result.data.next = (await guidance(work, ready, [], [], await readReport(work))).next;
    } catch {
      result.data.warnings.push((await readReport(work))?.language === "zh" ? "结果已接收。用 adcraft_tasks 查看新任务。"
        : "Result accepted. Check adcraft_tasks for newly ready work.");
    }
  }
  return result;
}
